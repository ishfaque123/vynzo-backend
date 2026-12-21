import { prisma } from '../config/prisma';
import { createNotification } from './notificationService';

// Official @frienzo post notifications (owner order 2026-12-21).
//
// When ONLY the official @frienzo account publishes a public post,
// inactive users get one phone notification: "Frianzo posted
// something new". Tapping it opens the post. The point is win-back:
// users who stopped opening the app hear about the official post and
// can return. Active users are never notified here (they see the
// post in Feed), and no other author's post ever triggers this.
//
// Safety caps (all enforced below, server-side):
// - Author must be exactly username 'frienzo', post public, and not
//   a system announcement (profile-picture posts never notify).
// - Inactive = no activity for 7+ days. Activity is the newest of
//   lastActiveAt / lastLoginDate; both must be older than the cutoff
//   (or never set, with the account itself older than the cutoff, so
//   brand-new signups are never blasted).
// - At most ONE official-post notification per user per 7 days, even
//   if @frienzo posts daily (the daily post limit already allows at
//   most one composed post per day).
// - At most MAX_RECIPIENTS_PER_POST recipients per post, most
//   recently inactive first (7-30 days inactive users return far
//   more often than year-old accounts).
// - Only users with a registered push token: this is a phone
//   notification, and creating in-app rows for every dormant account
//   would bloat the notifications table for people who never open
//   the app. A dead token is cleaned by the push service.
// - AI agent accounts, suspended/deactivated accounts, users blocked
//   with the author, and users who turned the 'viral' notification
//   preference off are skipped.
// - One alert per post ever: if any official_post notification
//   already exists for the post, nothing is sent again (restart /
//   retry safe).
// - Runs in the background after the post is created; a failure here
//   can never fail or delay the post itself.
// - Kill switch: OFFICIAL_POST_NOTIFY_ENABLED=false stops it without
//   a deploy. Default is ON (owner ordered it live).

export const OFFICIAL_USERNAME = 'frienzo';
export const INACTIVE_DAYS = 7;
export const USER_CAP_DAYS = 7;
export const MAX_RECIPIENTS_PER_POST = 5000;
const SEND_CHUNK = 20;

export interface OfficialPostCandidate {
  authorUsername: string | null;
  visibility: string;
  systemAnnouncement: boolean;
}

// Pure gate for whether a post may trigger official notifications.
// Exported for unit tests.
export function shouldNotifyOfficialPost(c: OfficialPostCandidate): boolean {
  if (c.authorUsername !== OFFICIAL_USERNAME) return false;
  if (c.visibility !== 'public') return false;
  if (c.systemAnnouncement) return false;
  return true;
}

export interface InactiveCandidate {
  now: Date;
  createdAt: Date;
  lastActiveAt: Date | null;
  lastLoginDate: Date | null;
  accountStatus: string;
  isAi: boolean;
  hasToken: boolean;
  optedOut: boolean;
  blockedWithAuthor: boolean;
  lastOfficialNotificationAt: Date | null;
}

// Pure per-user eligibility check, exported for unit tests.
export function isEligibleInactiveRecipient(c: InactiveCandidate): boolean {
  if (c.accountStatus !== 'active') return false;
  if (c.isAi || !c.hasToken || c.optedOut || c.blockedWithAuthor) return false;
  const cutoff = c.now.getTime() - INACTIVE_DAYS * 24 * 60 * 60 * 1000;
  if (c.createdAt.getTime() >= cutoff) return false;
  const lastActivity = Math.max(
    c.lastActiveAt?.getTime() ?? 0,
    c.lastLoginDate?.getTime() ?? 0
  );
  if (lastActivity >= cutoff) return false;
  if (c.lastOfficialNotificationAt) {
    const capCutoff = c.now.getTime() - USER_CAP_DAYS * 24 * 60 * 60 * 1000;
    if (c.lastOfficialNotificationAt.getTime() >= capCutoff) return false;
  }
  return true;
}

export async function notifyInactiveUsersOfOfficialPost(params: {
  postId: string;
  authorId: string;
  visibility: string;
  systemAnnouncement?: boolean;
}): Promise<{ sent: number; checked: number }> {
  if (process.env.OFFICIAL_POST_NOTIFY_ENABLED === 'false') {
    return { sent: 0, checked: 0 };
  }
  const author = await prisma.user.findUnique({
    where: { id: params.authorId },
    select: { username: true },
  });
  if (
    !shouldNotifyOfficialPost({
      authorUsername: author?.username ?? null,
      visibility: params.visibility,
      systemAnnouncement: !!params.systemAnnouncement,
    })
  ) {
    return { sent: 0, checked: 0 };
  }

  // One alert per post ever.
  const alreadyAlerted = await prisma.notification.findFirst({
    where: { type: 'official_post' as any, postId: params.postId },
    select: { id: true },
  });
  if (alreadyAlerted) return { sent: 0, checked: 0 };

  const now = new Date();
  const cutoff = new Date(now.getTime() - INACTIVE_DAYS * 24 * 60 * 60 * 1000);

  // Inactive users, most recently inactive first. Fetch past the cap
  // because AI / no-token / opted-out / recently-notified users are
  // filtered out below.
  const users = await prisma.user.findMany({
    where: {
      id: { not: params.authorId },
      accountStatus: 'active',
      createdAt: { lt: cutoff },
      AND: [
        { OR: [{ lastActiveAt: null }, { lastActiveAt: { lt: cutoff } }] },
        { OR: [{ lastLoginDate: null }, { lastLoginDate: { lt: cutoff } }] },
      ],
    },
    select: {
      id: true,
      createdAt: true,
      lastActiveAt: true,
      lastLoginDate: true,
      accountStatus: true,
    },
    orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }],
    take: MAX_RECIPIENTS_PER_POST * 3,
  });
  if (!users.length) return { sent: 0, checked: 0 };
  const ids = users.map((u) => u.id);

  const capCutoff = new Date(now.getTime() - USER_CAP_DAYS * 24 * 60 * 60 * 1000);
  const [aiAgents, tokenRows, optOuts, blockRows, recentRows] = await Promise.all([
    prisma.aIAgent.findMany({ where: { userId: { in: ids } }, select: { userId: true } }),
    prisma.pushToken.findMany({
      where: { userId: { in: ids } },
      select: { userId: true },
      distinct: ['userId'],
    }),
    prisma.notificationPreference.findMany({
      where: { userId: { in: ids }, category: 'viral', enabled: false },
      select: { userId: true },
    }),
    prisma.block.findMany({
      where: { OR: [{ blockerId: params.authorId }, { blockedId: params.authorId }] },
      select: { blockerId: true, blockedId: true },
    }),
    prisma.notification.findMany({
      where: {
        userId: { in: ids },
        type: 'official_post' as any,
        createdAt: { gte: capCutoff },
      },
      select: { userId: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  const aiIds = new Set(aiAgents.map((a) => a.userId));
  const tokenIds = new Set(tokenRows.map((t) => t.userId));
  const optOutIds = new Set(optOuts.map((o) => o.userId));
  const blockedIds = new Set<string>();
  for (const b of blockRows) {
    blockedIds.add(b.blockerId === params.authorId ? b.blockedId : b.blockerId);
  }
  const lastNotifiedByUser = new Map<string, Date>();
  for (const r of recentRows) {
    if (!lastNotifiedByUser.has(r.userId)) lastNotifiedByUser.set(r.userId, r.createdAt);
  }

  const eligible = users
    .filter((u) =>
      isEligibleInactiveRecipient({
        now,
        createdAt: u.createdAt,
        lastActiveAt: u.lastActiveAt,
        lastLoginDate: u.lastLoginDate,
        accountStatus: u.accountStatus,
        isAi: aiIds.has(u.id),
        hasToken: tokenIds.has(u.id),
        optedOut: optOutIds.has(u.id),
        blockedWithAuthor: blockedIds.has(u.id),
        lastOfficialNotificationAt: lastNotifiedByUser.get(u.id) ?? null,
      })
    )
    .slice(0, MAX_RECIPIENTS_PER_POST);

  let sent = 0;
  for (let i = 0; i < eligible.length; i += SEND_CHUNK) {
    const chunk = eligible.slice(i, i + SEND_CHUNK);
    await Promise.all(
      chunk.map(async (u) => {
        try {
          const created = await createNotification({
            userId: u.id,
            actorId: params.authorId,
            type: 'official_post' as any,
            postId: params.postId,
            detail: 'Frianzo posted something new',
          } as any);
          if (created) sent++;
        } catch (err) {
          console.error('[official-post] notify failed for one user', err);
        }
      })
    );
  }

  console.log(
    `[official-post] post ${params.postId} checked=${users.length} sent=${sent}`
  );
  return { sent, checked: users.length };
}
