import { prisma } from '../config/prisma';
import { ApiError } from '../middleware/errorHandler';
import { WEEKLY_TASKS, STRIKE_TIMEZONE, type WeeklyTaskDef } from '../config/strike';
import { pkDay, addDays } from './strikeService';

// Weekly Challenge tasks (owner order 2026-12-14): WEEKLY challenge,
// not daily. Progress counts from Monday 00:00 to Sunday 24:00
// Asia/Karachi and resets every Monday. Each completed task can be
// claimed on ANY day of that week, exactly once per week:
//   follow 50 users = 20 Coins
//   like 500 posts/reels = 25 Coins
//   comment 25 posts/reels = 25 Coins
//   watch 10 different reels = 10 Coins
//   get 10 new followers = 30 Coins
//
// COUNTING (server-side only; client numbers are never trusted):
// progress is recomputed live from the source tables at read AND at
// claim time, so unlike/unfollow/delete removes progress and
// like-unlike-like or follow-unfollow loops gain nothing.
// ANTI-ABUSE: AI/bot accounts earn nothing and never count toward
// anyone's tasks (same AIAgent.userId set as the bot-ranking fix);
// own content never counts; comments must be top-level, at least 3
// characters, not emoji-only, and identical repeat text counts once;
// new followers from accounts created in the same week do not count
// (fake-account farming). Suspended accounts cannot reach these
// routes (authMiddleware blocks non-active accounts).
// RACE SAFETY: the claim inserts a WeeklyTaskClaim row whose unique
// (userId, weekStart, taskKey) key makes a second claim impossible,
// in the same transaction as the balance increment and the
// coin_transactions ledger row (type `task_<key>`).

export interface WeeklyTaskState {
  key: string;
  target: number;
  coins: number;
  progress: number;
  complete: boolean;
  claimed: boolean;
  canClaim: boolean;
}

export interface WeeklyTasksStatus {
  weekStart: string; // Monday 'YYYY-MM-DD' in Asia/Karachi
  weekEnd: string; // Sunday 'YYYY-MM-DD' in Asia/Karachi
  coinBalance: number;
  tasks: WeeklyTaskState[];
}

// Monday of the Asia/Karachi week containing `now`, as 'YYYY-MM-DD'.
// Pure — exported for unit tests.
export function pkWeekStart(now: Date): string {
  const today = pkDay(now);
  const dow = new Date(`${today}T00:00:00.000Z`).getUTCDay(); // 0=Sun..6=Sat
  const sinceMonday = (dow + 6) % 7;
  return addDays(today, -sinceMonday);
}

// UTC instant of 00:00 Asia/Karachi on a 'YYYY-MM-DD' day. Computed
// from the zone offset at that date (Asia/Karachi has no DST, but
// this stays correct if that ever changes). Pure — exported for tests.
export function pkDayStartUtc(dayStr: string): Date {
  const wallAsUtc = new Date(`${dayStr}T00:00:00.000Z`).getTime();
  const offset = pkOffsetMs(new Date(wallAsUtc));
  return new Date(wallAsUtc - offset);
}

function pkOffsetMs(at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: STRIKE_TIMEZONE,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

// A comment counts only if it has real words: at least 3 characters
// after trimming and at least one letter or digit (emoji-only bot
// comments never count). Pure — exported for unit tests.
export function isCountableComment(content: string): boolean {
  const text = content.trim();
  if (text.length < 3) return false;
  return /[\p{L}\p{N}]/u.test(text);
}

// Count distinct targets commented on, with identical repeat text
// counting only once (copy-paste farming). Pure — exported for tests.
export function countCommentProgress(rows: { targetId: string; content: string }[]): number {
  const targets = new Set<string>();
  const seenText = new Set<string>();
  for (const row of rows) {
    if (!isCountableComment(row.content)) continue;
    const normalized = row.content.trim().toLowerCase().replace(/\s+/g, ' ');
    if (seenText.has(normalized)) continue;
    seenText.add(normalized);
    targets.add(row.targetId);
  }
  return targets.size;
}

type Db = typeof prisma | Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function aiUserIds(db: Db): Promise<string[]> {
  const agents = await db.aIAgent.findMany({
    where: { userId: { not: null } },
    select: { userId: true },
  });
  return agents.map((a) => a.userId as string);
}

// Live progress for every task in the week [start, end).
async function computeProgress(
  db: Db,
  userId: string,
  start: Date,
  end: Date,
  aiIds: string[],
): Promise<Record<string, number>> {
  const excludedAuthors = [userId, ...aiIds];
  const range = { gte: start, lt: end };

  const [follow, postLikes, reelLikes, postComments, reelComments, reelViews, newFollowers] =
    await Promise.all([
      db.follow.count({
        where: { followerId: userId, createdAt: range, followingId: { notIn: excludedAuthors } },
      }),
      db.like.count({
        where: { userId, createdAt: range, post: { userId: { notIn: excludedAuthors } } },
      }),
      db.reelLike.count({
        where: { userId, createdAt: range, reel: { userId: { notIn: excludedAuthors } } },
      }),
      db.comment.findMany({
        where: {
          userId,
          createdAt: range,
          parentCommentId: null,
          post: { userId: { notIn: excludedAuthors } },
        },
        select: { postId: true, content: true },
      }),
      db.reelComment.findMany({
        where: {
          userId,
          createdAt: range,
          parentCommentId: null,
          reel: { userId: { notIn: excludedAuthors } },
        },
        select: { reelId: true, content: true },
      }),
      db.reelView.findMany({
        where: { viewerId: userId, lastViewedAt: range },
        select: { reelId: true },
        distinct: ['reelId'],
      }),
      db.follow.count({
        where: {
          followingId: userId,
          createdAt: range,
          followerId: { notIn: aiIds },
          // Accounts created in the same week do not count
          // (fake-account farming); the follow must also still exist.
          follower: { createdAt: { lt: start } },
        },
      }),
    ]);

  // Watch: distinct reels viewed this week, excluding own/AI reels.
  // ReelView has no relation to Reel, so resolve authors separately.
  let watch = 0;
  if (reelViews.length > 0) {
    watch = await db.reel.count({
      where: {
        id: { in: reelViews.map((v) => v.reelId) },
        userId: { notIn: excludedAuthors },
      },
    });
  }

  return {
    follow,
    like: postLikes + reelLikes,
    comment: countCommentProgress([
      ...postComments.map((c) => ({ targetId: `post:${c.postId}`, content: c.content })),
      ...reelComments.map((c) => ({ targetId: `reel:${c.reelId}`, content: c.content })),
    ]),
    watch,
    new_followers: newFollowers,
  };
}

function buildTasks(
  progress: Record<string, number>,
  claimedKeys: Set<string>,
): WeeklyTaskState[] {
  return WEEKLY_TASKS.map((def) => {
    const done = Math.min(progress[def.key] ?? 0, def.target);
    const complete = (progress[def.key] ?? 0) >= def.target;
    const claimed = claimedKeys.has(def.key);
    return {
      key: def.key,
      target: def.target,
      coins: def.coins,
      progress: done,
      complete,
      claimed,
      canClaim: complete && !claimed,
    };
  });
}

export async function getWeeklyTasks(userId: string): Promise<WeeklyTasksStatus> {
  const now = new Date();
  const weekStart = pkWeekStart(now);
  const start = pkDayStartUtc(weekStart);
  const end = pkDayStartUtc(addDays(weekStart, 7));

  const [user, aiIds, claims] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { coinBalance: true } }),
    aiUserIds(prisma),
    prisma.weeklyTaskClaim.findMany({
      where: { userId, weekStart },
      select: { taskKey: true },
    }),
  ]);
  if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');

  // AI/bot accounts earn nothing: show zero progress, nothing claimable.
  const progress = aiIds.includes(userId)
    ? {}
    : await computeProgress(prisma, userId, start, end, aiIds);

  return {
    weekStart,
    weekEnd: addDays(weekStart, 6),
    coinBalance: user.coinBalance,
    tasks: buildTasks(progress, new Set(claims.map((c) => c.taskKey))),
  };
}

export async function claimWeeklyTask(
  userId: string,
  taskKey: string,
): Promise<WeeklyTasksStatus & { coinsEarned: number }> {
  const def: WeeklyTaskDef | undefined = WEEKLY_TASKS.find((t) => t.key === taskKey);
  if (!def) throw new ApiError(404, 'TASK_NOT_FOUND', 'Task not found.');

  const now = new Date();
  const weekStart = pkWeekStart(now);
  const start = pkDayStartUtc(weekStart);
  const end = pkDayStartUtc(addDays(weekStart, 7));

  try {
    await prisma.$transaction(async (tx) => {
      const aiIds = await aiUserIds(tx);
      if (aiIds.includes(userId)) {
        throw new ApiError(403, 'TASK_NOT_ELIGIBLE', 'This account cannot earn task Coins.');
      }
      // Recompute inside the transaction so progress removed just
      // before the claim (unlike/unfollow/delete) cannot be paid.
      const progress = await computeProgress(tx, userId, start, end, aiIds);
      if ((progress[def.key] ?? 0) < def.target) {
        throw new ApiError(409, 'TASK_NOT_COMPLETE', 'Task is not complete yet.');
      }
      const claim = await tx.weeklyTaskClaim.create({
        data: { userId, weekStart, taskKey: def.key, coins: def.coins },
      });
      await tx.user.update({
        where: { id: userId },
        data: { coinBalance: { increment: def.coins } },
      });
      await tx.coinTransaction.create({
        data: { userId, amount: def.coins, type: `task_${def.key}`, refId: claim.id },
      });
    });
  } catch (err: any) {
    // Unique (userId, weekStart, taskKey) — already claimed this week.
    if (err?.code === 'P2002') {
      throw new ApiError(409, 'TASK_ALREADY_CLAIMED', 'You already claimed this task this week.');
    }
    throw err;
  }

  const status = await getWeeklyTasks(userId);
  return { ...status, coinsEarned: def.coins };
}
