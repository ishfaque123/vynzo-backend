import { prisma } from '../config/prisma';
import { sendPushToUser } from './pushService';
import { addDays, buildStatus, pkDay } from './strikeService';

// Strike reminder pushes (owner orders 2026-12-16).
//
// Tier 1 — streak running: a user who claimed yesterday and has not
// claimed today gets ONE push when the last claim is 22-30 hours old
// (roughly 2 hours before the 24-hour mark). The streak runs on the
// Asia/Karachi calendar day, so BOTH conditions must hold; a reminder
// can never fire after today's claim.
//
// Win-back tiers — everyone else (owner order: "sab ka pass jai",
// including users who have not claimed for a month or never claimed),
// at a spam-safe speed, sent in the 19:00 PKT hour only:
//   Tier 2: last claim 2-7 days ago   -> at most once every 3 days
//   Tier 3: last claim 8-30 days ago  -> at most once every 7 days
//   Tier 4: last claim 30+ days ago or never claimed
//           -> at most once every 30 days, max 3 sends total, then
//              silent until the user claims again (claiming resets
//              the counter in strikeService.claimStrike).
//
// Safety rails (all tiers):
// - At most one reminder per user per PKT day: the strikeReminderDay
//   marker is claimed with an atomic conditional update BEFORE the
//   push is sent, re-checking that today is still unclaimed and that
//   the tier frequency bound still holds, so restarts or a second
//   process cannot duplicate and a just-claimed user is never pushed.
// - AI accounts, suspended/deactivated accounts, users with no push
//   token and users who turned a 'strike' notification preference
//   off are skipped. Tier 1 also skips users inactive for 30+ days
//   (they belong to the win-back tiers instead).
// - Win-back sends are capped per PKT day (WINBACK_DAILY_CAP) so the
//   first day cannot blast every dormant account at once; the marker
//   ordering (oldest reminder first) drains the backlog over days.
// - Kill switch: STRIKE_REMINDER_ENABLED=false stops the cycle
//   without a deploy. Default is ON (owner ordered it live).
// - No in-app notification row is created (badge does not grow);
//   this is a phone push only, tapping it opens /strike. A deleted
//   app's dead token is cleaned by the push service on first try.

export const REMINDER_MIN_HOURS = 22;
export const REMINDER_MAX_HOURS = 30;
const ACTIVE_WITHIN_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PER_RUN = 500;
const SEND_CHUNK = 20;

export const WINBACK_HOUR_PK = 19;
export const WINBACK_DAILY_CAP = 1000;
export const WINBACK_MAX_SENDS = 3;
// Minimum days between two win-back reminders, per tier.
export const WINBACK_GAP_DAYS: Record<2 | 3 | 4, number> = { 2: 3, 3: 7, 4: 30 };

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

// Pure tier-1 eligibility check, exported for unit tests.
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

// Whole days from dayA to dayB ('YYYY-MM-DD' strings, dayB - dayA).
export function dayDiff(dayA: string, dayB: string): number {
  const a = Date.parse(`${dayA}T00:00:00.000Z`);
  const b = Date.parse(`${dayB}T00:00:00.000Z`);
  return Math.round((b - a) / 86400_000);
}

// Hour of day in Asia/Karachi (UTC+5, no DST).
export function pkHour(now: Date): number {
  return (now.getUTCHours() + 5) % 24;
}

export interface WinbackCandidate {
  today: string;
  lastClaimDay: string | null;
  reminderDay: string | null;
  winbackCount: number;
  accountStatus: string;
  isAi: boolean;
  hasToken: boolean;
  optedOut: boolean;
}

// Pure win-back eligibility: returns the tier (2, 3 or 4) when a
// reminder is due today, otherwise null. Exported for unit tests.
export function winbackTier(c: WinbackCandidate): 2 | 3 | 4 | null {
  if (c.accountStatus !== 'active') return null;
  if (c.isAi || !c.hasToken || c.optedOut) return null;
  if (c.lastClaimDay === c.today) return null;
  if (c.reminderDay === c.today) return null;

  const daysSinceClaim = c.lastClaimDay ? dayDiff(c.lastClaimDay, c.today) : null;
  let tier: 2 | 3 | 4;
  if (daysSinceClaim === null || daysSinceClaim > 30) tier = 4;
  else if (daysSinceClaim >= 8) tier = 3;
  else if (daysSinceClaim >= 2) tier = 2;
  else return null; // claimed yesterday: tier 1 owns this user

  if (tier === 4 && c.winbackCount >= WINBACK_MAX_SENDS) return null;
  if (c.reminderDay && dayDiff(c.reminderDay, c.today) < WINBACK_GAP_DAYS[tier]) return null;
  return tier;
}

const WINBACK_TEXT: Record<2 | 3 | 4, { title: string; body: string }> = {
  2: {
    title: 'Your Strike is waiting for you',
    body: 'Come back and claim your Coins today.',
  },
  3: {
    title: 'Your Strike is waiting for you',
    body: 'Come back and claim your Coins today.',
  },
  4: {
    title: 'We miss you on Frianzo',
    body: 'Your Strike Coins are waiting. Claim them today.',
  },
};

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

const userSelect = {
  id: true,
  accountStatus: true,
  lastActiveAt: true,
  strikeReminderDay: true,
  strikeWinbackCount: true,
  coinBalance: true,
  strikeStreak: true,
  strikeLastClaimDay: true,
  strikeBestStreak: true,
  strikeTotalClaims: true,
} as const;

type ReminderUser = {
  id: string;
  accountStatus: string;
  lastActiveAt: Date | null;
  strikeReminderDay: string | null;
  strikeWinbackCount: number;
  coinBalance: number;
  strikeStreak: number;
  strikeLastClaimDay: string | null;
  strikeBestStreak: number;
  strikeTotalClaims: number;
};

async function exclusionSets(ids: string[]) {
  const [aiAgents, tokenRows, optOuts] = await Promise.all([
    prisma.aIAgent.findMany({ where: { userId: { in: ids } }, select: { userId: true } }),
    prisma.pushToken.findMany({ where: { userId: { in: ids } }, select: { userId: true }, distinct: ['userId'] }),
    prisma.notificationPreference.findMany({
      where: { userId: { in: ids }, category: 'strike', enabled: false },
      select: { userId: true },
    }),
  ]);
  return {
    aiIds: new Set(aiAgents.map((a) => a.userId)),
    tokenIds: new Set(tokenRows.map((t) => t.userId)),
    optOutIds: new Set(optOuts.map((o) => o.userId)),
  };
}

async function runTier1(now: Date, today: string): Promise<{ sent: number; checked: number }> {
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

  const [users, sets] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: ids } }, select: userSelect }),
    exclusionSets(ids),
  ]);

  const eligible = users
    .filter((u) =>
      shouldRemind({
        now,
        lastClaimAt: lastClaimByUser.get(u.id) ?? null,
        todayClaimed: u.strikeLastClaimDay === today,
        reminderDay: u.strikeReminderDay,
        today,
        accountStatus: u.accountStatus,
        isAi: sets.aiIds.has(u.id),
        hasToken: sets.tokenIds.has(u.id),
        lastActiveAt: u.lastActiveAt,
        optedOut: sets.optOutIds.has(u.id),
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
  if (sent) console.log(`[strike-reminder] sent ${sent} tier-1 reminder(s) for ${today}`);
  return { sent, checked: users.length };
}

async function runWinback(now: Date, today: string): Promise<{ sent: number; checked: number }> {
  // Win-back pushes go out in one evening hour only (19:00 PKT),
  // never at night; the 15-minute cycle hits it four times and the
  // per-day marker makes repeats harmless.
  if (pkHour(now) !== WINBACK_HOUR_PK) return { sent: 0, checked: 0 };

  const alreadyToday = await prisma.user.count({ where: { strikeReminderDay: today } });
  const remaining = WINBACK_DAILY_CAP - alreadyToday;
  if (remaining <= 0) return { sent: 0, checked: 0 };

  // One bounded query per tier. Date-string bounds mirror winbackTier
  // exactly; the pure check below re-verifies every candidate, and
  // the atomic marker update re-checks again before any send.
  const tierQueries = [
    {
      tier: 2 as const,
      where: {
        strikeLastClaimDay: { gte: addDays(today, -7), lte: addDays(today, -2) },
        OR: [{ strikeReminderDay: null }, { strikeReminderDay: { lte: addDays(today, -WINBACK_GAP_DAYS[2]) } }],
      },
    },
    {
      tier: 3 as const,
      where: {
        strikeLastClaimDay: { gte: addDays(today, -30), lte: addDays(today, -8) },
        OR: [{ strikeReminderDay: null }, { strikeReminderDay: { lte: addDays(today, -WINBACK_GAP_DAYS[3]) } }],
      },
    },
    {
      tier: 4 as const,
      where: {
        strikeWinbackCount: { lt: WINBACK_MAX_SENDS },
        AND: [
          { OR: [{ strikeLastClaimDay: null }, { strikeLastClaimDay: { lte: addDays(today, -31) } }] },
          { OR: [{ strikeReminderDay: null }, { strikeReminderDay: { lte: addDays(today, -WINBACK_GAP_DAYS[4]) } }] },
        ],
      },
    },
  ];

  // AI and opt-out users are excluded in the query itself, not just
  // filtered after: their reminder marker never flips, so leaving
  // them in the result would let them occupy the head of the
  // oldest-first ordering forever and starve the tail.
  const [aiAgents, optOuts] = await Promise.all([
    prisma.aIAgent.findMany({ where: { userId: { not: null } }, select: { userId: true } }),
    prisma.notificationPreference.findMany({
      where: { category: 'strike', enabled: false },
      select: { userId: true },
    }),
  ]);
  const excludedIds = [
    ...aiAgents.map((a) => a.userId).filter((id): id is string => Boolean(id)),
    ...optOuts.map((o) => o.userId),
  ];

  const candidates: { user: ReminderUser; tier: 2 | 3 | 4 }[] = [];
  let checked = 0;
  for (const q of tierQueries) {
    if (candidates.length >= remaining) break;
    const users = await prisma.user.findMany({
      where: {
        accountStatus: 'active',
        pushTokens: { some: {} },
        ...(excludedIds.length ? { id: { notIn: excludedIds } } : {}),
        ...q.where,
      },
      select: userSelect,
      // Oldest reminder first (nulls first in MySQL): the backlog
      // drains fairly instead of re-picking the same head each day.
      orderBy: [{ strikeReminderDay: 'asc' }, { createdAt: 'asc' }],
      take: MAX_PER_RUN * 2,
    });
    checked += users.length;
    if (!users.length) continue;
    const sets = await exclusionSets(users.map((u) => u.id));
    for (const u of users) {
      if (candidates.length >= remaining) break;
      const tier = winbackTier({
        today,
        lastClaimDay: u.strikeLastClaimDay,
        reminderDay: u.strikeReminderDay,
        winbackCount: u.strikeWinbackCount,
        accountStatus: u.accountStatus,
        isAi: sets.aiIds.has(u.id),
        hasToken: sets.tokenIds.has(u.id),
        optedOut: sets.optOutIds.has(u.id),
      });
      if (tier === q.tier) candidates.push({ user: u, tier });
    }
  }

  let sent = 0;
  for (let i = 0; i < candidates.length; i += SEND_CHUNK) {
    const chunk = candidates.slice(i, i + SEND_CHUNK);
    await Promise.all(
      chunk.map(async ({ user: u, tier }) => {
        const gapBound = addDays(today, -WINBACK_GAP_DAYS[tier]);
        // Atomic marker claim: frequency bound, unclaimed-today and
        // (tier 4) the max-sends counter are all re-checked in the
        // same update that flips the marker, so no race can send a
        // second win-back inside the gap or past the cap.
        const claimed = await prisma.user.updateMany({
          where: {
            id: u.id,
            accountStatus: 'active',
            ...(tier === 4 ? { strikeWinbackCount: { lt: WINBACK_MAX_SENDS } } : {}),
            AND: [
              { OR: [{ strikeReminderDay: null }, { strikeReminderDay: { lte: gapBound } }] },
              { OR: [{ strikeLastClaimDay: null }, { strikeLastClaimDay: { not: today } }] },
            ],
          },
          data: {
            strikeReminderDay: today,
            ...(tier === 4 ? { strikeWinbackCount: { increment: 1 } } : {}),
          },
        });
        if (claimed.count !== 1) return;
        const text = WINBACK_TEXT[tier];
        await sendPushToUser(u.id, {
          title: text.title,
          body: text.body,
          url: '/strike',
          tag: `strike-reminder-${today}`,
          type: 'strike_reminder',
          ttlSeconds: ttlUntilPkMidnight(now),
        });
        sent += 1;
      })
    );
  }
  if (sent) console.log(`[strike-reminder] sent ${sent} win-back reminder(s) for ${today}`);
  return { sent, checked };
}

let running = false;

export async function runStrikeReminderCycle(now = new Date()): Promise<{ sent: number; checked: number }> {
  if (process.env.STRIKE_REMINDER_ENABLED === 'false') return { sent: 0, checked: 0 };
  if (running) return { sent: 0, checked: 0 };
  running = true;
  try {
    const today = pkDay(now);
    const tier1 = await runTier1(now, today);
    const winback = await runWinback(now, today);
    return { sent: tier1.sent + winback.sent, checked: tier1.checked + winback.checked };
  } finally {
    running = false;
  }
}
