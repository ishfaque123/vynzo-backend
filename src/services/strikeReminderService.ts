import { prisma } from '../config/prisma';
import { sendPushToUser } from './pushService';
import { buildStatus, pkDay } from './strikeService';

// Daily Strike reminder (owner order 2026-12-16): a user who has not
// claimed today's Strike gets ONE phone push when their last claim is
// about a day old — 22 hours after it, i.e. roughly 2 hours before
// the 24-hour mark. The streak itself runs on the Asia/Karachi
// calendar day (see strikeService), so BOTH conditions must hold:
// last claim 22-30h ago AND no claim today. That way a reminder can
// never fire after today's claim, whatever time yesterday's claim was.
//
// Safety rails:
// - At most one reminder per user per PKT day: the strikeReminderDay
//   marker is claimed with an atomic conditional update BEFORE the
//   push is sent, so a restart or a second process cannot duplicate.
// - The claim state is re-checked inside that same atomic update
//   (strikeLastClaimDay must still not be today), so a user who just
//   claimed never gets the reminder.
// - AI accounts, suspended/deactivated accounts, users with no push
//   token, users inactive for 30+ days, and users who turned a
//   'strike' notification preference off are all skipped.
// - Kill switch: STRIKE_REMINDER_ENABLED=false stops the cycle
//   without a deploy. Default is ON (owner ordered it live).
// - No in-app notification row is created (badge does not grow);
//   this is a phone push only, tapping it opens /strike.

export const REMINDER_MIN_HOURS = 22;
export const REMINDER_MAX_HOURS = 30;
const ACTIVE_WITHIN_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PER_RUN = 500;
const SEND_CHUNK = 20;

export interface ReminderCandidate {
  now: Date;
  lastClaimAt: Date | null;
  todayClaimed: boolean;
  reminderDay: string | null;
  today: string;
  accountStatus: string;
  isAi: boolean;
  hasToken: boolean;
  lastActiveAt: Date | null;
  optedOut: boolean;
}

// Pure eligibility check, exported for unit tests.
export function shouldRemind(c: ReminderCandidate): boolean {
  if (c.todayClaimed) return false;
  if (c.reminderDay === c.today) return false;
  if (c.accountStatus !== 'active') return false;
  if (c.isAi || !c.hasToken || c.optedOut) return false;
  if (!c.lastClaimAt) return false;
  const ageMs = c.now.getTime() - c.lastClaimAt.getTime();
  if (ageMs < REMINDER_MIN_HOURS * 3600_000) return false;
  if (ageMs > REMINDER_MAX_HOURS * 3600_000) return false;
  if (!c.lastActiveAt) return false;
  if (c.now.getTime() - c.lastActiveAt.getTime() > ACTIVE_WITHIN_MS) return false;
  return true;
}

// Seconds until the next Asia/Karachi midnight, clamped so FCM never
// holds a stale reminder into the next day.
export function ttlUntilPkMidnight(now: Date): number {
  const today = pkDay(now);
  const [y, m, d] = today.split('-').map(Number);
  // PKT is UTC+5 with no DST: next PKT midnight = tomorrow 00:00 PKT
  // = today 19:00 UTC.
  const nextMidnightUtc = Date.UTC(y, m - 1, d, 19, 0, 0);
  const secs = Math.floor((nextMidnightUtc - now.getTime()) / 1000);
  return Math.min(Math.max(secs, 60), 6 * 3600);
}

let running = false;

export async function runStrikeReminderCycle(now = new Date()): Promise<{ sent: number; checked: number }> {
  if (process.env.STRIKE_REMINDER_ENABLED === 'false') return { sent: 0, checked: 0 };
  if (running) return { sent: 0, checked: 0 };
  running = true;
  try {
    const today = pkDay(now);
    const windowStart = new Date(now.getTime() - REMINDER_MAX_HOURS * 3600_000);
    const windowEnd = new Date(now.getTime() - REMINDER_MIN_HOURS * 3600_000);

    // Latest claim per user inside the 22-30h window. The claim
    // ledger timestamp is the exact claim time; no extra column.
    const claims = await prisma.coinTransaction.groupBy({
      by: ['userId'],
      where: { type: 'claim', createdAt: { gte: windowStart, lte: windowEnd } },
      _max: { createdAt: true },
      orderBy: { _max: { createdAt: 'asc' } },
      // Fetch well past the send cap: already-reminded users are
      // filtered out below, and a tight take here would keep
      // returning the same oldest users and starve the tail.
      take: MAX_PER_RUN * 10,
    });
    if (!claims.length) return { sent: 0, checked: 0 };
    const lastClaimByUser = new Map(claims.map((c) => [c.userId, c._max.createdAt]));
    const ids = [...lastClaimByUser.keys()];

    const [users, aiAgents, tokenRows, optOuts] = await Promise.all([
      prisma.user.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          accountStatus: true,
          lastActiveAt: true,
          strikeReminderDay: true,
          coinBalance: true,
          strikeStreak: true,
          strikeLastClaimDay: true,
          strikeBestStreak: true,
          strikeTotalClaims: true,
        },
      }),
      prisma.aIAgent.findMany({ where: { userId: { in: ids } }, select: { userId: true } }),
      prisma.pushToken.findMany({ where: { userId: { in: ids } }, select: { userId: true }, distinct: ['userId'] }),
      prisma.notificationPreference.findMany({
        where: { userId: { in: ids }, category: 'strike', enabled: false },
        select: { userId: true },
      }),
    ]);
    const aiIds = new Set(aiAgents.map((a) => a.userId));
    const tokenIds = new Set(tokenRows.map((t) => t.userId));
    const optOutIds = new Set(optOuts.map((o) => o.userId));

    const eligible = users
      .filter((u) =>
      shouldRemind({
        now,
        lastClaimAt: lastClaimByUser.get(u.id) ?? null,
        todayClaimed: u.strikeLastClaimDay === today,
        reminderDay: u.strikeReminderDay,
        today,
        accountStatus: u.accountStatus,
        isAi: aiIds.has(u.id),
        hasToken: tokenIds.has(u.id),
        lastActiveAt: u.lastActiveAt,
        optedOut: optOutIds.has(u.id),
        })
      )
      .slice(0, MAX_PER_RUN);

    let sent = 0;
    for (let i = 0; i < eligible.length; i += SEND_CHUNK) {
      const chunk = eligible.slice(i, i + SEND_CHUNK);
      await Promise.all(
        chunk.map(async (u) => {
          // Atomic marker claim + final claim re-check in one update:
          // only the process that flips strikeReminderDay to today
          // (while today is still unclaimed) may send the push.
          const claimed = await prisma.user.updateMany({
            where: {
              id: u.id,
              accountStatus: 'active',
              AND: [
                { OR: [{ strikeReminderDay: null }, { strikeReminderDay: { not: today } }] },
                { OR: [{ strikeLastClaimDay: null }, { strikeLastClaimDay: { not: today } }] },
              ],
            },
            data: { strikeReminderDay: today },
          });
          if (claimed.count !== 1) return;
          const coins = buildStatus(u, now).coinsForToday;
          await sendPushToUser(u.id, {
            title: 'Claim your today Strike',
            body: `Your Strike is waiting for you. Claim ${coins} Coins today.`,
            url: '/strike',
            tag: `strike-reminder-${today}`,
            type: 'strike_reminder',
            ttlSeconds: ttlUntilPkMidnight(now),
          });
          sent += 1;
        })
      );
    }
    if (sent) console.log(`[strike-reminder] sent ${sent} reminder(s) for ${today}`);
    return { sent, checked: users.length };
  } finally {
    running = false;
  }
}
