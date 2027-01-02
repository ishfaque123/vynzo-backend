import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import { ApiError } from '../middleware/errorHandler';
import { env } from '../config/env';
import { dailyLimitWindow, resolveDailyLimitTimezone } from '../utils/dailyLimitDay';
import { deleteFromR2 } from '../config/r2';
import { getFriendStatus } from './followService';
import { isEitherBlocked } from './blockService';
import { createNotification } from './notificationService';
import { awardAchievement } from './achievementService';
import { isSameCountry, normalizeCountry } from '../utils/country';
import { moderateReel, promotionDemotionFactor, followedPromotionFactor, isStrongSchemeContent } from './moderationService';
import { getShareEventCounts } from './shareService';
import { getActiveBoostReelIds, getActiveBoostReelInfo, boostButtonFor, getStaleViewedReelIds, getViewerBoostAffinities, orderBoostIdsForViewer } from './boostService';

const authorSelect = { id: true, username: true, displayName: true, profilePictureUrl: true, isVerified: true };

// REELS PERF (2026-12-14): guest /api/reels measured 10.2s live. The
// candidate pool loaded _count likes/comments (correlated counts over
// up to 1000 reels) plus per-viewer likes/favorites joins for every
// candidate, then ran view-count, bot-count, creator-view and seen
// queries one after another. Candidates now use this light select;
// like/comment counts come from two indexed groupBy queries, the
// viewer's liked/favorited flags are fetched only for the final page,
// and the independent count/seen queries run in parallel. Ranking
// inputs and DTO fields are unchanged.
const reelCandidateSelect = {
  id: true, userId: true, videoUrl: true, thumbnailUrl: true,
  caption: true, durationSec: true, category: true, createdAt: true,
  user: { select: { id: true, city: true, country: true, province: true, username: true, displayName: true, profilePictureUrl: true, isVerified: true, isPrivate: true, accountStatus: true } },
} as const;

let reelAiIdsCache: { at: number; ids: Set<string> } | null = null;
async function getReelAiUserIds(): Promise<Set<string>> {
  if (reelAiIdsCache && Date.now() - reelAiIdsCache.at < 60000) return reelAiIdsCache.ids;
  const ids = new Set(
    (await prisma.aIAgent.findMany({ select: { userId: true } }))
      .map((a) => a.userId)
      .filter(Boolean) as string[]
  );
  reelAiIdsCache = { at: Date.now(), ids };
  return ids;
}

// Same private-account rule as getReelById: a private author's reels are
// visible only to the author themselves and to viewers who follow them
// (following or mutual friends). Callers must check block first, so a
// blocked viewer gets BLOCKED, not PRIVATE_ACCOUNT.
async function assertReelAuthorVisibleTo(viewerId: string, authorId: string) {
  if (viewerId === authorId) return;
  const author = await prisma.user.findUnique({ where: { id: authorId }, select: { isPrivate: true } });
  if (!author?.isPrivate) return;
  const status = await getFriendStatus(viewerId, authorId);
  if (status !== 'following' && status !== 'friends') throw new ApiError(403, 'PRIVATE_ACCOUNT', 'This account is private.');
}

// Guest visibility predicate (Gemini review, 2026-11-29): the EXACT same
// gate on all three guest GET routes (feed, single reel, comments). A reel
// is visible to a logged-out viewer only when its author is a public,
// ACTIVE account. NOTE: the Reel model has NO visibility/status columns
// (prisma/schema.prisma Reel model — only Post has PostVisibility), so
// there is no reel-level draft/scheduled/archived state to check; the
// author gates are the whole predicate. If visibility/status columns are
// ever added to Reel, extend THIS helper — do not scatter new checks.
// Signed-in callers are NOT gated by this helper (G14 stays open
// deliberately — the signed-in branches keep their own rules).
function isReelVisibleToGuest(reel: { user?: { accountStatus?: string | null; isPrivate?: boolean | null } | null }): boolean {
  return reel.user?.accountStatus === 'active' && reel.user?.isPrivate === false;
}
export { isReelVisibleToGuest };

export async function addReelComment(userId: string, reelId: string, content: string, parentCommentId?: string) {
  const reel = await prisma.reel.findUnique({ where: { id: reelId } });
  if (!reel) throw new ApiError(404, 'REEL_NOT_FOUND', 'Reel not found.');
  if (await isEitherBlocked(userId, reel.userId)) throw new ApiError(403, 'BLOCKED', 'Cannot comment on this reel.');
  await assertReelAuthorVisibleTo(userId, reel.userId);
  const trimmed = content.trim();
  if (!trimmed) throw new ApiError(400, 'EMPTY_COMMENT', 'Comment cannot be empty.');
  if (parentCommentId) {
    const parent = await prisma.reelComment.findUnique({ where: { id: parentCommentId }, select: { id: true, reelId: true } });
    if (!parent || parent.reelId !== reelId) throw new ApiError(400, 'INVALID_PARENT', 'Reply target is invalid.');
  }
  const created = await prisma.reelComment.create({ data: { reelId, userId, parentCommentId, content: trimmed }, include: { user: { select: authorSelect } } });
  try {
    if (parentCommentId) {
      const parentAuthor = await prisma.reelComment.findUnique({ where: { id: parentCommentId }, select: { userId: true } });
      if (parentAuthor) await createNotification({ userId: parentAuthor.userId, actorId: userId, type: 'reel_reply', reelId, commentId: parentCommentId });
    } else {
      await createNotification({ userId: reel.userId, actorId: userId, type: 'reel_comment', reelId });
    }
  } catch (err) {
    console.error('[notify] reel comment notification failed', err);
  }
  return created;
}

const REEL_COMMENT_PAGE_SIZE = 20;

function encodeReelCommentCursor(createdAt: Date, id: string) {
  return Buffer.from(JSON.stringify({ createdAt: createdAt.toISOString(), id }), 'utf8').toString('base64url');
}

function decodeReelCommentCursor(cursor?: string) {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof parsed?.createdAt !== 'string' || typeof parsed?.id !== 'string') return null;
    const createdAt = new Date(parsed.createdAt);
    if (Number.isNaN(createdAt.getTime())) return null;
    return { createdAt, id: parsed.id };
  } catch {
    return null;
  }
}

export async function getReelComments(reelId: string, currentUserId: string | null, cursor?: string, limit = REEL_COMMENT_PAGE_SIZE) {
  // C2: previously this never looked up the reel, so a blocked viewer or a
  // stranger of a private account could read any reel's comments by id.
  const reel = await prisma.reel.findUnique({ where: { id: reelId }, select: { userId: true } });
  if (!reel) throw new ApiError(404, 'REEL_NOT_FOUND', 'Reel not found.');
  if (!currentUserId) {
    // Guests read comments only on reels visible to guests (shared
    // predicate: public, ACTIVE author). Anything else fails closed as
    // a missing reel, so existence is never leaked.
    const author = await prisma.user.findUnique({ where: { id: reel.userId }, select: { isPrivate: true, accountStatus: true } });
    if (!isReelVisibleToGuest({ user: author })) throw new ApiError(404, 'REEL_NOT_FOUND', 'Reel not found.');
  } else {
    if (await isEitherBlocked(currentUserId, reel.userId)) throw new ApiError(403, 'BLOCKED', 'Cannot view comments on this reel.');
    await assertReelAuthorVisibleTo(currentUserId, reel.userId);
  }
  const safeLimit = Math.min(Math.max(limit, 1), REEL_COMMENT_PAGE_SIZE);
  const decodedCursor = decodeReelCommentCursor(cursor);
  if (cursor && !decodedCursor) throw new ApiError(400, 'INVALID_CURSOR', 'Invalid comment pagination cursor.');

  const rootWhere: any = { reelId, parentCommentId: null };
  if (decodedCursor) {
    rootWhere.OR = [
      { createdAt: { lt: decodedCursor.createdAt } },
      { createdAt: decodedCursor.createdAt, id: { lt: decodedCursor.id } },
    ];
  }

  const roots = await prisma.reelComment.findMany({
    where: rootWhere,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: safeLimit + 1,
    include: {
      user: { select: authorSelect },
      reactions: { select: { type: true, userId: true } },
    },
  });

  const hasMore = roots.length > safeLimit;
  const pageRoots = hasMore ? roots.slice(0, safeLimit) : roots;
  const rootIds = pageRoots.map((row) => row.id);

  const replies = rootIds.length
    ? await prisma.reelComment.findMany({
        where: { reelId, parentCommentId: { in: rootIds } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: {
          user: { select: authorSelect },
          reactions: { select: { type: true, userId: true } },
        },
      })
    : [];

  const nodes = new Map<string, any>();
  for (const row of [...pageRoots, ...replies]) {
    nodes.set(row.id, {
      id: row.id,
      reelId: row.reelId,
      content: row.content,
      createdAt: row.createdAt,
      author: row.user,
      reactionCount: row.reactions.filter((r: any) => r.type !== 'dislike').length,
      likeCount: row.reactions.filter((r: any) => r.type !== 'dislike').length,
      dislikeCount: row.reactions.filter((r: any) => r.type === 'dislike').length,
      myReaction: row.reactions.find((r) => r.userId === currentUserId)?.type ?? null,
      replies: [],
    });
  }

  for (const row of replies) {
    const parent = nodes.get(row.parentCommentId!);
    if (parent) parent.replies.push(nodes.get(row.id));
  }

  const result = pageRoots.map((row) => nodes.get(row.id));
  const last = pageRoots[pageRoots.length - 1];

  return {
    comments: result,
    pagination: {
      hasMore,
      nextCursor: hasMore && last ? encodeReelCommentCursor(last.createdAt, last.id) : null,
    },
  };
}

export async function toggleReelCommentReaction(userId: string, commentId: string, type: string) {
  const allowed = new Set(['like', 'dislike', 'love', 'haha', 'wow', 'sad', 'angry']);
  if (!allowed.has(type)) throw new ApiError(400, 'INVALID_REACTION', 'Invalid reaction type.');
  const comment = await prisma.reelComment.findUnique({ where: { id: commentId }, include: { reel: true } });
  if (!comment) throw new ApiError(404, 'COMMENT_NOT_FOUND', 'Comment not found.');
  if (await isEitherBlocked(userId, comment.reel.userId)) throw new ApiError(403, 'BLOCKED', 'Cannot react to this comment.');
  // C2: previously only the reel owner was checked — a user blocked by the
  // comment author could still react to that author's comment.
  if (await isEitherBlocked(userId, comment.userId)) throw new ApiError(403, 'BLOCKED', 'Cannot react to this comment.');
  await assertReelAuthorVisibleTo(userId, comment.reel.userId);
  return prisma.$transaction(async (tx) => {
    const existing = await tx.reelCommentReaction.findUnique({ where: { userId_commentId: { userId, commentId } } });
    let reaction: string | null;
    if (existing && existing.type === type) {
      await tx.reelCommentReaction.delete({ where: { id: existing.id } });
      reaction = null;
    } else if (existing) {
      const updated = await tx.reelCommentReaction.update({ where: { id: existing.id }, data: { type: type as any } });
      reaction = updated.type;
    } else {
      const created = await tx.reelCommentReaction.create({ data: { userId, commentId, type: type as any } });
      reaction = created.type;
    }
    const likeCount = await tx.reelCommentReaction.count({ where: { commentId, type: { not: 'dislike' as any } } });
    const dislikeCount = await tx.reelCommentReaction.count({ where: { commentId, type: 'dislike' as any } });
    return { reaction, reactionCount: likeCount, likeCount, dislikeCount };
  }, { isolationLevel: 'Serializable' });
}

export async function deleteReelComment(userId: string, commentId: string) {
  const comment = await prisma.reelComment.findUnique({ where: { id: commentId }, include: { reel: true } });
  if (!comment) throw new ApiError(404, 'COMMENT_NOT_FOUND', 'Comment not found.');
  if (comment.userId !== userId && comment.reel.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'You cannot delete this comment.');
  await prisma.reelComment.delete({ where: { id: commentId } });
  return { deleted: true };
}

export async function getReelsConfig() { return { enabled: env.reelsEnabled, maxDurationSec: env.reelMaxDurationSec, dailyLimit: env.reelDailyLimit }; }

export async function createReel(userId: string, data: { clientTimezone?: string | null; videoUrl: string; caption?: string; durationSec: number; thumbnailUrl?: string; category?: string }) {
  if (!env.reelsEnabled) throw new ApiError(403, 'REELS_DISABLED', 'Reels are currently unavailable.');
  if (!Number.isInteger(data.durationSec) || data.durationSec <= 0 || data.durationSec > env.reelMaxDurationSec) throw new ApiError(400, 'INVALID_DURATION', `Reel duration must be between 1 and ${env.reelMaxDurationSec} seconds.`);
  // Daily limit (owner orders 2026-11-30, 2026-12-24): 1 reel per user per user-local calendar day, resetting at 00:00 user time (not rolling
  // 24 hours). Count + insert run in one Serializable transaction so two
  // simultaneous submits cannot both slip under the limit.
  // A Serializable transaction can still fail with P2034 when two
  // submits race (double-tap): the loser must not surface a 500. Retry
  // the whole transaction like the post path does (createPost); on the
  // retry the count sees the other submit's committed row and the limit
  // throws 429. If every retry still conflicts, re-check the count once
  // outside the transaction: at the limit the conflict was a lost race
  // against a successful reel, so the answer is 429 DAILY_LIMIT_REACHED,
  // never 500.
  let reel: Prisma.ReelGetPayload<{}> | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const limitUser = await prisma.user.findUnique({ where: { id: userId }, select: { country: true } });
    const limitTimezone = resolveDailyLimitTimezone(data.clientTimezone, limitUser?.country).timezone;
    try {
      reel = await prisma.$transaction(async (tx) => {
        const { start, end } = dailyLimitWindow(limitTimezone);
        const recentCount = await tx.reel.count({ where: { userId, createdAt: { gte: start, lt: end } } });
        if (recentCount >= env.reelDailyLimit) throw new ApiError(429, 'DAILY_LIMIT_REACHED', `You can only post ${env.reelDailyLimit} reel${env.reelDailyLimit === 1 ? '' : 's'} per day. Try again later.`);
        return tx.reel.create({ data: { userId, videoUrl: data.videoUrl, caption: data.caption, durationSec: data.durationSec, thumbnailUrl: data.thumbnailUrl, category: data.category || null } });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      break;
    } catch (err: any) {
      const retryable = err?.code === 'P2034' || err?.code === 'P2002';
      if (!retryable) throw err;
      if (attempt === 3) {
        const status = await getMyDailyReelStatus(userId);
        if (status.remaining <= 0) throw new ApiError(429, 'DAILY_LIMIT_REACHED', `You can only post ${env.reelDailyLimit} reel${env.reelDailyLimit === 1 ? '' : 's'} per day. Try again later.`);
        throw err;
      }
    }
  }
  if (!reel) throw new ApiError(500, 'REEL_FAILED', 'Could not create reel.');
  awardAchievement(userId, 'first_reel').catch(() => {});
  // Background caption moderation (after commit)
  if (data.caption?.trim()) {
    setImmediate(() => { moderateReel(reel.id).catch((err) => console.error('[moderation] background reel check failed', err)); });
  }
  return reel;
}

export async function getReelFeed(currentUserId: string | null, limit = 10, offset = 0, feed: 'foryou' | 'following' = 'foryou', excludeIds: string[] = [], viewerCountry?: string | null) {
  // Guests have no identity, so no blocks apply — and a null id would
  // throw inside the Prisma filter below. Signed-in callers are unchanged.
  const blockedRows = currentUserId
    ? await prisma.block.findMany({ where: { OR: [{ blockerId: currentUserId }, { blockedId: currentUserId }] } })
    : [];
  const blockedIds = new Set<string>();
  for (const b of blockedRows) blockedIds.add(b.blockerId === currentUserId ? b.blockedId : b.blockerId);
  const where = blockedIds.size ? { userId: { notIn: [...blockedIds] } } : {} as any;
  const safeLimit = Math.min(Math.max(limit, 1), 20);
  const safeOffset = Math.max(offset, 0);

  // --- Phase 2: Smart ranking data ---
  // Get user's interaction history for personalization
  // Guests have no identity: every personalization input below is empty
  // for them (and a null id would throw inside the Prisma filters), so the
  // queries are skipped entirely. The ranking below then runs on pure
  // popularity + freshness, exactly like a brand-new account.
  const [viewHistory, likeHistory, followRows, currentUser, userInterests, notInterestedList, contactRows] = await Promise.all([
    // Recent views with watch time (last 200)
    currentUserId
      ? prisma.$queryRawUnsafe<Array<{ reel_id: string; user_id: string; watch_sec: number; completed: number }>>(
          `SELECT reel_id, viewer_id AS user_id, watch_sec, completed FROM reel_views WHERE viewer_id = ? ORDER BY created_at DESC LIMIT 200`,
          currentUserId
        ).catch(() => [] as Array<{ reel_id: string; user_id: string; watch_sec: number; completed: number }>)
      : Promise.resolve([] as Array<{ reel_id: string; user_id: string; watch_sec: number; completed: number }>),
    // Recent likes (last 200)
    currentUserId
      ? prisma.reelLike.findMany({
          where: { userId: currentUserId },
          orderBy: { createdAt: 'desc' },
          take: 200,
          select: { reelId: true },
        }).catch(() => [])
      : Promise.resolve([] as Array<{ reelId: string }>),
    // Follows
    currentUserId
      ? prisma.follow.findMany({
          where: { followerId: currentUserId },
          select: { followingId: true },
        }).catch(() => [])
      : Promise.resolve([] as Array<{ followingId: string }>),
    // Current user location
    currentUserId
      ? prisma.user.findUnique({
          where: { id: currentUserId },
          select: { city: true, country: true, province: true },
        }).catch(() => null)
      : Promise.resolve(null),
    // User interests for personalization
    currentUserId
      ? prisma.user.findUnique({ where: { id: currentUserId }, select: { interests: true } }).then(u => new Set<string>(Array.isArray(u?.interests) ? (u.interests as string[]).map((x) => x.toLowerCase()) : [])).catch(() => new Set<string>())
      : Promise.resolve(new Set<string>()),
    // Not-interested feedback
    currentUserId
      ? prisma.user.findUnique({ where: { id: currentUserId }, select: { notInterested: true } }).then(u => Array.isArray(u?.notInterested) ? (u.notInterested as any[]) : []).catch(() => [] as any[])
      : Promise.resolve([] as any[]),
    // CONTACTS-FIRST FEED (owner order 2026-12-02): the viewer's own
    // phone contacts who are on Frianzo (user_contacts table). One
    // ID-only query, into a memory Set for O(1) checks. Guests have
    // no contacts.
    currentUserId
      ? prisma.userContact.findMany({ where: { ownerId: currentUserId }, select: { contactUserId: true } }).catch(() => [] as Array<{ contactUserId: string }>)
      : Promise.resolve([] as Array<{ contactUserId: string }>),
  ]);

  // Build not-interested sets
  const interestedCats = new Set<string>();
  const notInterestedCats = new Set<string>();
  const interestedCreators = new Set<string>();
  const notInterestedCreators = new Set<string>();
  for (const ni of notInterestedList) {
    if (!ni || typeof ni.value !== 'string') continue;
    // Latest answer wins when old opposite entries are still stored.
    if (ni.type === 'category') { notInterestedCats.add(ni.value.toLowerCase()); interestedCats.delete(ni.value.toLowerCase()); }
    else if (ni.type === 'interested_category') { interestedCats.add(ni.value.toLowerCase()); notInterestedCats.delete(ni.value.toLowerCase()); }
    else if (ni.type === 'creator') { notInterestedCreators.add(ni.value); interestedCreators.delete(ni.value); }
    else if (ni.type === 'interested_creator') { interestedCreators.add(ni.value); notInterestedCreators.delete(ni.value); }
  }

  // Build creator affinity map: creatorId -> score (0-1)
  const creatorStats = new Map<string, { watchTime: number; views: number; likes: number; completed: number }>();
  const likedReelIds = new Set(likeHistory.map((l) => l.reelId));
  const followingSet = new Set(followRows.map((f) => f.followingId));
  const contactIds = new Set((contactRows || []).map((c) => c.contactUserId));
  // CONTACTS-FIRST TIERS (owner order 2026-12-02): Tier 0 contacts,
  // Tier 1 same city, Tier 2 same state/province, Tier 3 same country,
  // Tier 4 foreign/unknown. A contact in another country is still
  // Tier 0. Missing location data is never a match (Tier 4). A city
  // match only counts when the country also matches.
  // Login country wins over the user-selected profile country
  // (owner order 2027-01-02), same rule as the posts feed. Guests
  // have no profile, so this is also their first nearby signal.
  const loginCountry = normalizeCountry(viewerCountry);
  const effectiveViewerCountry =
    loginCountry ?? normalizeCountry(currentUser?.country);
  // Profile city/province only count when the profile country agrees
  // with the login country (Claude review 2027-01-02, same rule as
  // the posts feed): a foreign profile city must not outrank real
  // login-country reels.
  const profileLocationAgrees =
    !loginCountry || isSameCountry(loginCountry, currentUser?.country);
  const viewerCity = profileLocationAgrees ? currentUser?.city ?? null : null;
  const viewerProvince = profileLocationAgrees ? currentUser?.province ?? null : null;
  const tierOf = (authorId: string, author: { city?: string | null; country?: string | null; province?: string | null } | null | undefined): number => {
    if (contactIds.has(authorId)) return 0;
    if (!author || !effectiveViewerCountry || !author.country || !isSameCountry(effectiveViewerCountry, author.country)) return 4;
    if (viewerCity && author.city && viewerCity.trim().toLowerCase() === author.city.trim().toLowerCase()) return 1;
    if (viewerProvince && author.province && viewerProvince.trim().toLowerCase() === author.province.trim().toLowerCase()) return 2;
    return 3;
  };

  // Following tab: only reels from followed creators, chronological order
  const isFollowingFeed = feed === 'following';
  if (isFollowingFeed) {
    if (!followingSet.size) return { reels: [], hasMore: false };
    (where as any).userId = { in: [...followingSet], ...(blockedIds.size ? { notIn: [...blockedIds] } : {}) };
  }

  // Get reel authors for view history to build affinity
  const viewedReelIds = [...new Set(viewHistory.map((v) => v.reel_id))];
  let viewedReels: Array<{ id: string; userId: string; category: string | null }> = [];
  if (viewedReelIds.length) {
    viewedReels = await prisma.reel.findMany({
      where: { id: { in: viewedReelIds } },
      select: { id: true, userId: true, category: true },
    }).catch(() => []);
  }
  const reelAuthorMap = new Map(viewedReels.map((r) => [r.id, r.userId]));

  // Build category affinity from watch history (like Facebook: watch comedy = more comedy)
  const categoryWatch = new Map<string, number>();
  if (viewedReels.length) {
    const catMap = new Map(viewedReels.map((r) => [r.id, r.category]));
    for (const v of viewHistory) {
      const cat = catMap.get(v.reel_id);
      if (!cat) continue;
      const w = (Number(v.watch_sec) || 0) + (Number(v.completed) ? 10 : 0);
      // WATCH-BASED RANKING (2026-11-10): skip rows with no reported watch
      // time — a 0-sec activation row would otherwise create a 0-value
      // entry that can still land in the top-3 watched categories and boost
      // a category the user never actually watched.
      if (w === 0) continue;
      const key = cat.toLowerCase();
      categoryWatch.set(key, (categoryWatch.get(key) || 0) + w);
    }
  }
  // Top 3 watched categories get boost
  const topCats = [...categoryWatch.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c]) => c);
  const topCatSet = new Set(topCats);

  for (const v of viewHistory) {
    const authorId = reelAuthorMap.get(v.reel_id);
    if (!authorId || authorId === currentUserId) continue;
    const s = creatorStats.get(authorId) || { watchTime: 0, views: 0, likes: 0, completed: 0 };
    const wsec = Number(v.watch_sec) || 0;
    s.watchTime += wsec;
    // WATCH-BASED RANKING (2026-11-10): a watch_sec of 0 is "no watch time
    // reported yet", not a watch (same principle as the skip detector) —
    // the activation row is created the moment a reel becomes active and
    // the real watch time is lost on refresh. Counting 0-sec rows as views
    // credited authors the user merely scrolled past.
    if (wsec >= 1) s.views += 1;
    if (Number(v.completed)) s.completed += 1;
    creatorStats.set(authorId, s);
  }
  // Add likes to affinity
  if (likedReelIds.size) {
    const likedReels = await prisma.reel.findMany({
      where: { id: { in: [...likedReelIds] } },
      select: { id: true, userId: true },
    }).catch(() => []);
    for (const r of likedReels) {
      if (r.userId === currentUserId) continue;
      const s = creatorStats.get(r.userId) || { watchTime: 0, views: 0, likes: 0, completed: 0 };
      s.likes += 1;
      creatorStats.set(r.userId, s);
    }
  }

  // Normalize affinity to 0-1
  let maxAffinity = 0;
  const affinityScores = new Map<string, number>();
  for (const [creatorId, s] of creatorStats) {
    // Weighted: likes count 3x, completed 2x, watch time matters
    const raw = s.likes * 30 + s.completed * 15 + Math.min(s.watchTime / 10, 50) + s.views * 2;
    affinityScores.set(creatorId, raw);
    if (raw > maxAffinity) maxAffinity = raw;
  }
  if (maxAffinity > 0) {
    for (const [k, v] of affinityScores) affinityScores.set(k, v / maxAffinity);
  }

  // Fetch candidate reels (more than needed for ranking)
  // Fixed pool for every page: the ranked list must be identical across
  // page requests, otherwise offset slices overlap and the client runs dry.
  const candidateLimit = 1000;
  let reels = await prisma.reel.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: candidateLimit,
    select: reelCandidateSelect,
  });
  // Strong scheme reels hidden from everyone, owner included (2026-12-15).
  reels = reels.filter((r: any) => !isStrongSchemeContent(r.caption));

  // C1: private authors' reels must not leak into For You for strangers.
  // Same rule as getReelById: the author's own reels stay, and a viewer
  // who follows the author (following or friends both imply following)
  // keeps seeing them. Following tab is unaffected in practice — it only
  // contains followed creators — but the same filter is safe there.
  // isPrivate is only used here for filtering; the author object sent to
  // the client below is built explicitly and never includes it.
  reels = reels.filter((r) => r.userId === currentUserId || !r.user?.isPrivate || followingSet.has(r.userId));

  // COUNTRY DEEP POOL (owner-ordered 2026-11-18, For You only): the
  // candidate pool above is the newest 1000 reels overall, in which
  // same-country reels are a minority (last 7 days measured 2026-11-18:
  // BD 458, PK 195, IN 176, NULL 101). A heavy viewer burns through the
  // unseen same-country reels inside that window (the NO-REPEAT rule
  // removes each one after it shows) and then gets walls of foreign
  // reels, even though more same-country reels exist just outside the
  // window. Fix: when the viewer's country is known, top the pool up
  // from a SEPARATE DEEP same-country pool -- reels from the last 30
  // days under the same blocked-author filter, scanned newest-first in
  // chunks and matched in memory with isSameCountry (country is stored
  // as a 2-letter code OR a full name, so a SQL equality on the raw
  // value would miss half the authors) -- until the pool holds enough
  // UNSEEN same-country reels to fill the requested page plus one more
  // (so hasMore below stays truthful), or the 30-day same-country
  // corpus is exhausted, or the scan cap is hit. The merged reels flow
  // through the unchanged pipeline below (view counts, creator-view
  // exclusion, scoring, seen rules, diversity) and the COUNTRY-FIRST
  // tier near the end then orders the unseen section
  // same-country-first, so foreign reels only fill a page once the
  // same-country unseen pool cannot. The Following tab is untouched:
  // it stays chronological and its country tier never applied.
  // Viewers with no known country skip this block entirely --
  // behaviour for them is exactly as before.
  if (!isFollowingFeed) {
    const deepViewerCountry = effectiveViewerCountry;
    // CONTACTS-FIRST (2026-12-02): the deep pool also tops up CONTACTS'
    // reels, even contacts abroad (Tier 0, not same-country). So the
    // block runs when the viewer has a country OR contacts. Guests and
    // brand-new users now qualify through the login country; they have
    // no seen rows, only the client-sent exclude ids.
    if (deepViewerCountry || contactIds.size > 0) {
      const deepSeenRows = currentUserId
        ? await prisma.reelView.findMany({
            where: { viewerId: currentUserId },
            select: { reelId: true },
          }).catch(() => [] as Array<{ reelId: string }>)
        : [] as Array<{ reelId: string }>;
      const deepSeenIds = new Set<string>([...viewedReelIds, ...deepSeenRows.map((v) => v.reelId)]);
      const shownIds = new Set(excludeIds.filter((id) => typeof id === 'string' && id.length > 0));
      const pageEnd = shownIds.size + safeOffset + safeLimit;
      const countTier03Unseen = () => {
        let n = 0;
        for (const r of reels) {
          if (!deepSeenIds.has(r.id) && !shownIds.has(r.id) && (contactIds.has(r.userId) || (deepViewerCountry && isSameCountry(deepViewerCountry, r.user?.country)))) n++;
        }
        return n;
      };
      if (countTier03Unseen() <= pageEnd) {
        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 3600000);
        const deepWhere: any = { ...where, createdAt: { gte: thirtyDaysAgo } };
        const DEEP_CHUNK = 500;
        const MAX_DEEP_ROUNDS = 6; // safety cap: at most 3000 scanned reels
        const haveIds = new Set(reels.map((r) => r.id));
        let scanned = 0;
        let rounds = 0;
        let deepExhausted = false;
        while (!deepExhausted && rounds < MAX_DEEP_ROUNDS && countTier03Unseen() <= pageEnd) {
          // Explicit type: the rows are pushed into `reels` below, and
          // without it tsc cannot infer the Prisma result type here
          // (TS7022 — the type is referenced by its own initializer
          // through the push into the same-shaped pool).
          const chunk: typeof reels = await prisma.reel.findMany({
            where: deepWhere,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            skip: scanned,
            take: DEEP_CHUNK,
            select: reelCandidateSelect,
          });
          if (chunk.length === 0) break;
          scanned += chunk.length;
          for (const r of chunk) {
            if (haveIds.has(r.id)) continue;
            // Same private-author rule as the pool filter above.
            if (!(r.userId === currentUserId || !r.user?.isPrivate || followingSet.has(r.userId))) continue;
            if (!(contactIds.has(r.userId) || (deepViewerCountry && isSameCountry(deepViewerCountry, r.user?.country)))) continue;
            haveIds.add(r.id);
            reels.push(r);
          }
          if (chunk.length < DEEP_CHUNK) deepExhausted = true;
          rounds++;
        }
      }
    }
  }

  // Suspended-author gate (2026-12-01): suspended authors' reels must not
  // leak into the feed for ANY viewer. Runs after the country deep pool so
  // it covers both pools. Guests additionally keep the shared public/ACTIVE-
  // author predicate below (isReelVisibleToGuest), unchanged — private
  // authors are already dropped by the C1 filter above (guests follow
  // nobody). Signed-in callers previously saw suspended authors' reels
  // (the G14 gap); they no longer do.
  reels = reels.filter((r) => r.user?.accountStatus === 'active');
  if (!currentUserId) reels = reels.filter(isReelVisibleToGuest);


  // REELS PERF (2026-12-14): every independent ranking input below is
  // fetched in ONE parallel batch instead of sequential awaits, and
  // like/comment counts come from indexed groupBy queries (attached
  // as _count, so ranking + DTO code below is unchanged).
  const reelIds = reels.map((r) => r.id);
  const reelAuthor = new Map(reels.map((r) => [r.id, r.userId]));
  const candidateAuthors = [...new Set(reels.map((r) => r.userId))];
  const [aiUserIds, likeCountRows, commentCountRows, viewCountRows, creatorViewRows, seenRows] = await Promise.all([
    getReelAiUserIds(),
    reelIds.length
      ? prisma.reelLike.groupBy({ by: ['reelId'], where: { reelId: { in: reelIds } }, _count: { _all: true } }).catch(() => [] as Array<{ reelId: string; _count: { _all: number } }>)
      : Promise.resolve([] as Array<{ reelId: string; _count: { _all: number } }>),
    reelIds.length
      ? prisma.reelComment.groupBy({ by: ['reelId'], where: { reelId: { in: reelIds } }, _count: { _all: true } }).catch(() => [] as Array<{ reelId: string; _count: { _all: number } }>)
      : Promise.resolve([] as Array<{ reelId: string; _count: { _all: number } }>),
    reelIds.length
      ? prisma.$queryRawUnsafe<Array<{ reel_id: string; cnt: bigint }>>(
          `SELECT reel_id, COUNT(*) AS cnt FROM reel_views WHERE reel_id IN (${reelIds.map(() => '?').join(',')}) GROUP BY reel_id`,
          ...reelIds
        ).catch(() => [] as Array<{ reel_id: string; cnt: bigint }>)
      : Promise.resolve([] as Array<{ reel_id: string; cnt: bigint }>),
    // CREATOR-VIEW EXCLUSION rows (see popularityExclCreatorOf below).
    reelIds.length && candidateAuthors.length
      ? prisma.reelView.findMany({
          where: { reelId: { in: reelIds }, viewerId: { in: candidateAuthors } },
          select: { reelId: true, viewerId: true },
        }).catch(() => [] as Array<{ reelId: string; viewerId: string }>)
      : Promise.resolve([] as Array<{ reelId: string; viewerId: string }>),
    // Full seen set for THIS user (viewHistory above is capped at 200).
    reelIds.length && currentUserId
      ? prisma.reelView.findMany({ where: { viewerId: currentUserId }, select: { reelId: true } }).catch(() => [] as Array<{ reelId: string }>)
      : Promise.resolve([] as Array<{ reelId: string }>),
  ]);
  const likeCounts = new Map(likeCountRows.map((r) => [r.reelId, r._count._all]));
  const commentCounts = new Map(commentCountRows.map((r) => [r.reelId, r._count._all]));
  for (const r of reels) {
    (r as any)._count = { likes: likeCounts.get(r.id) || 0, comments: commentCounts.get(r.id) || 0 };
  }
  const viewCounts = new Map<string, number>();
  for (const row of viewCountRows) viewCounts.set(row.reel_id, Number(row.cnt));

  // BOT ENGAGEMENT EXCLUSION (owner order 2026-12-14): AI/bot likes,
  // comments and views must not lift a reel in ranking. Display
  // counts stay exactly as before; only ranking signals subtract the
  // AI share. On any failure the maps stay empty and ranking falls
  // back to the previous behaviour instead of breaking the feed.
  const botReelLikes = new Map<string, number>();
  const botReelComments = new Map<string, number>();
  const botReelViews = new Map<string, number>();
  if (aiUserIds.size > 0 && reelIds.length > 0) {
    try {
      const aiIds = [...aiUserIds];
      const [likeRows, commentRows, viewRows] = await Promise.all([
        prisma.reelLike.groupBy({ by: ['reelId'], where: { reelId: { in: reelIds }, userId: { in: aiIds } }, _count: { _all: true } }),
        prisma.reelComment.groupBy({ by: ['reelId'], where: { reelId: { in: reelIds }, userId: { in: aiIds } }, _count: { _all: true } }),
        prisma.reelView.groupBy({ by: ['reelId'], where: { reelId: { in: reelIds }, viewerId: { in: aiIds } }, _count: { _all: true } }),
      ]);
      for (const r of likeRows) botReelLikes.set(r.reelId, r._count._all);
      for (const r of commentRows) botReelComments.set(r.reelId, r._count._all);
      for (const r of viewRows) botReelViews.set(r.reelId, r._count._all);
    } catch {}
  }
  const rankingLikesOf = (r: { id: string }) =>
    Math.max(0, ((r as any)._count?.likes || 0) - (botReelLikes.get(r.id) || 0));
  const rankingCommentsOf = (r: { id: string }) =>
    Math.max(0, ((r as any)._count?.comments || 0) - (botReelComments.get(r.id) || 0));
  const rankingViewsOf = (reelId: string) =>
    Math.max(0, (viewCounts.get(reelId) || 0) - (botReelViews.get(reelId) || 0));

  // CREATOR-VIEW EXCLUSION (2026-11-02, C3): keep only rows where the
  // viewer IS that reel's author, so a creator's own activation never
  // counts against discovery eligibility.
  const creatorViewed = new Set<string>();
  for (const row of creatorViewRows) {
    if (reelAuthor.get(row.reelId) === row.viewerId) creatorViewed.add(row.reelId);
  }
  // Popularity EXCLUDING the creator's own view (views + likes).
  const popularityExclCreatorOf = (x: { reel: { id: string; userId: string } }) =>
    Math.max(0, rankingViewsOf(x.reel.id) - (creatorViewed.has(x.reel.id) && !aiUserIds.has(x.reel.userId) ? 1 : 0)) + rankingLikesOf(x.reel);

  const seenReelIds = new Set<string>([...viewedReelIds, ...seenRows.map((v: { reelId: string }) => v.reelId)]);

  // Score each reel
  const now = Date.now();

  // SKIP DETECTION (user-ordered 2026-10-17): if the user's last view was a
  // skip (watched <3s or <30% without completing), the next feed should
  // prioritize FRESH reels — the user is bored, show them something new.
  let lastWasSkip = false;
  if (viewHistory.length > 0) {
    const last = viewHistory[0];
    const wsec = Number(last.watch_sec) || 0;
    const completed = Number(last.completed) === 1;
    // REFRESH FIX 2 (2026-11-10): watch_sec = 0 means "no watch time
    // reported yet", NOT a skip. The view row is created with watchSec 0
    // the moment a reel becomes active (web reels/page.tsx, native
    // Screens2.kt) and the real watch time is only sent later in a
    // cleanup — which a browser refresh cancels (plain fetch, no
    // keepalive), so the row still reads 0 when the refreshed feed loads.
    // Treating 0 as a skip fired the +30 SKIP BOOST on every refresh and
    // churned the top of the feed. A real skip is a reported 1-2s watch.
    if (!completed && wsec >= 1 && wsec < 3) lastWasSkip = true;
  }

  const scored = reels.map((r) => {
    let score = 0;
    const isMine = r.userId === currentUserId;
    const ageHours = (now - new Date(r.createdAt).getTime()) / (1000 * 60 * 60);

    // SKIP BOOST: after a skip, fresh (<6h) unseen reels get +30 to surface immediately
    if (lastWasSkip && ageHours < 6 && !viewedReelIds.includes(r.id)) {
      score += 30;
    }

    // 1. Creator affinity (0-50 points) - STRONG: watch a lot = see a lot more
    const affinity = affinityScores.get(r.userId) || 0;
    score += affinity * 50;

    // 2. Following bonus (20 points)
    if (followingSet.has(r.userId)) score += 20;

    // 2b. CONTACT BOOST (ChatGPT review, 2026-12-02): Reels are
    // contacts-PRIORITISED discovery, not contacts-gated. A contact
    // creator gets a strong +100, but it is only a boost inside the
    // blended score — it never gates the ranking the way the old tier
    // sort did. A high-relevance non-contact reel (affinity, watch
    // quality, engagement, recency, interests) can still outrank a
    // low-relevance contact reel, and a contact reel is never promoted
    // on contact status alone: every relevance signal above still
    // counts for and against it.
    if (contactIds.has(r.userId)) score += 100;

    // 3. Engagement score (0-20 points, log scale)
    const likes = rankingLikesOf(r);
    const comments = rankingCommentsOf(r);
    const views = rankingViewsOf(r.id);
    const engagement = Math.log10(1 + likes + comments * 2 + views * 0.5);
    score += Math.min(engagement * 5, 20);

    // 4. Recency (0-15 points, decays over 7 days)
    const recency = Math.max(0, 1 - ageHours / 168); // 168h = 7 days
    score += recency * 30; // doubled 2026-10-17: new reels get more boost

    // 5. Location bonus
    // CONTACTS-FIRST (2026-12-02): state sits between city (+10) and
    // country (+5) at +7. A city match only counts when the country
    // also matches, so two same-named cities in different countries
    // never match each other. These bonuses order reels WITHIN a tier;
    // the tier itself (below) orders across tiers.
    if (r.user) {
      // New-user (cold start) reels, owner order 2027-01-02: no
      // follows, contacts or watch affinity yet, so nearby reels get
      // a strong boost and fill the first screen; popular foreign
      // reels still enter through engagement/recency. Established
      // viewers keep the small bonuses.
      const isColdStartViewer =
        followingSet.size === 0 && contactIds.size === 0 && creatorStats.size === 0;
      const sameCountry = effectiveViewerCountry && r.user.country && isSameCountry(effectiveViewerCountry, r.user.country);
      const sameCity = sameCountry && viewerCity && r.user.city && viewerCity.trim().toLowerCase() === r.user.city.trim().toLowerCase();
      const sameState = sameCountry && viewerProvince && r.user.province && viewerProvince.trim().toLowerCase() === r.user.province.trim().toLowerCase();
      if (sameCity) score += isColdStartViewer ? 60 : 10;
      else if (sameState) score += isColdStartViewer ? 50 : 7;
      else if (sameCountry) score += isColdStartViewer ? 40 : 5;
    }

    // 6. Own reels get slight boost (user wants to see their own)
    if (isMine) score += 5;

    // 7b. Verified creator boost (Blue Tick perk: better reach)
    if (r.user?.isVerified) score += 12;
    // 7c. REAL USER BOOST (user-ordered 2026-10-17): real users' reels rank
    // above AI-generated content.
    if (r.userId && !aiUserIds.has(r.userId)) score += 50;
    // Interest boosts: take the MAX, not the sum (avoid +100 stacking)
    // Settings interest (+25), watched a lot (+35), explicit "Interested" (+40)
    if (r.category) {
      let interestBoost = 0;
      if (userInterests.has(r.category.toLowerCase())) interestBoost = Math.max(interestBoost, 25);
      if (topCatSet.has(r.category.toLowerCase())) interestBoost = Math.max(interestBoost, 35);
      if (interestedCats.has(r.category.toLowerCase())) interestBoost = Math.max(interestBoost, 40);
      score += interestBoost;
    }
    // Not-interested penalty (Facebook-style feedback)
    if (r.category && notInterestedCats.has(r.category.toLowerCase())) score -= 50;
    if (interestedCreators.has(r.userId)) score += 40;
    if (notInterestedCreators.has(r.userId) && !isMine && !followingSet.has(r.userId) && !contactIds.has(r.userId)) score -= 50;

    // 7. Penalize already-seen reels (avoid repeats)
    // REFRESH FIX 2 (2026-11-10): fresh (<48h) seen reels are EXEMPT —
    // same rule as the posts fix (postService.ts seenFactor, hoursOld >= 3).
    // The -15 alone did not push a fresh reel out by itself, but together
    // with the spurious +30 SKIP BOOST to young competitors it dropped the
    // watched #1 reel to #14 on refresh. Only seen reels >=48h old lose
    // the 15 points now; 48 matches FRESH_REEL_HOURS below.
    if (viewedReelIds.includes(r.id) && ageHours >= 48) score -= 15;

    // PROMOTION DEMOTION (owner order 2026-12-14): caption promoting
    // another platform/app or an investment scheme ranks low. Ranking
    // only — never deleted/hidden. Own reel exempt; normal business
    // promotion scores factor 1. A followed creator's mild-category
    // promotion (0.65/0.75/0.85) is floored at 0.85; explicit platform
    // CTA promotion (0.55/0.6) and scam promotion (0.15) keep their
    // full demotion.
    const rawPromoFactor = isMine ? 1 : promotionDemotionFactor(r.caption);
    const promoFactor = followedPromotionFactor(rawPromoFactor, followingSet.has(r.userId));
    return { reel: r, score: score > 0 ? score * promoFactor : score, promoFactor, tier: tierOf(r.userId, r.user) };
  });

  // Sort For You by BLENDED score (owner-ordered 2026-11-02, C1 fix):
  // this REPLACES the 2026-10-22 popularity-first rule. Personalisation
  // score is now primary: blended = score + a capped popularity bonus
  // (0-50, log scale: ~26 at 10 views+likes, 50 at 100+). A viral reel
  // still gets up to +50, but it can no longer outrank a reel the user
  // personally likes/follows by hundreds of points. Score range is
  // roughly -50..+242 (affinity 50, following 20, engagement 20, recency
  // 30, location 15, own 5, verified 12, real-user 50, interest 40).
  // Ties break by score, then newest, then id (deterministic).
  // (Following tab stays chronological as fetched from the DB.)
  // CONTACTS-PRIORITISED DISCOVERY (ChatGPT review, 2026-12-02):
  // Reels NO LONGER use the five hard tiers as the primary sort key —
  // that strict gating killed discovery. The order is now the blended
  // score (relevance + popularity), with the +100 contact boost inside
  // it, so contacts are strongly favoured but a high-relevance
  // non-contact reel can appear among the top positions, and discovery
  // content is mixed in throughout. Home keeps the hard tiers; only
  // Reels are loosened. The location bonuses above still order reels
  // within the blended score. Ties break by score, then newest, then
  // id (deterministic).
  // (Following tab stays chronological as fetched from the DB.)
  if (!isFollowingFeed) {
    const popularityOf = (x: (typeof scored)[number]) => rankingViewsOf(x.reel.id) + rankingLikesOf(x.reel);
    const blendedOf = (x: (typeof scored)[number]) =>
      x.score + Math.min(50, 25 * Math.log10(1 + popularityOf(x))) * x.promoFactor;
    scored.sort((a, b) => {
      const byBlended = blendedOf(b) - blendedOf(a);
      if (Math.abs(byBlended) > 0.01) return byBlended;
      if (Math.abs(a.score - b.score) > 0.01) return b.score - a.score;
      const byDate = new Date(b.reel.createdAt).getTime() - new Date(a.reel.createdAt).getTime();
      if (byDate !== 0) return byDate;
      return b.reel.id < a.reel.id ? -1 : b.reel.id > a.reel.id ? 1 : 0;
    });

    // NO-REPEAT (user-ordered 2026-11-10): mirror the posts SEEN RULE 2 —
    // a reel shows ONCE. Remove every seen reel from the ranked list
    // whenever at least one unseen reel exists in the pool, so the same
    // reels stop coming back on every refresh ("same 5 reels every
    // batch"). Only when NO unseen reel exists at all do we keep the full
    // list, so the feed never goes empty. Runs BEFORE the fresh guarantee
    // below, so the guarantee still fills the top 10 from unseen fresh
    // reels. The NO REPEATS partition further down is kept as the fallback
    // for the zero-unseen case (and for fresh seen reels, which it
    // exempts). Consequence, by design: a watched fresh reel leaves the
    // batch on the next load — the same rule as posts.
    if (seenReelIds.size > 0) {
      const unseenReels = scored.filter((x) => !seenReelIds.has(x.reel.id));
      if (unseenReels.length > 0) {
        scored.length = 0;
        scored.push(...unseenReels);
      }
    }

    // NEW REEL DISCOVERY (user-ordered 2026-10-17, extended 2026-11-02):
    // guarantee fresh reels surface. Without this, old viral reels bury
    // brand-new reels. Like the post feed's exploration slot, ensure at
    // least 3 fresh (<48h, was <6h) reels appear in the top 10 so new
    // creators get growth. Runs on every page request (not just offset 0)
    // together with the own-reel pin and the diversity pass below, so all
    // pages slice ONE consistent list.
    // CONTACTS-FIRST (2026-12-02): TIER-AWARE — a fresh reel can only
    // be promoted into a top-10 slot whose tier it matches, so a fresh
    // foreign reel never jumps above a contact/city/state/country reel.
    // If no fresh reel in that tier exists, the slot stays as-is.
    {
      const nowMs = Date.now();
      const isFresh = (s: typeof scored[number]) =>
        s.promoFactor >= 0.5 &&
        (nowMs - new Date(s.reel.createdAt).getTime()) / 3600000 < 48;
      const freshInTop10 = scored.slice(0, 10).filter(isFresh).length;
      const need = Math.max(0, 3 - freshInTop10);
      if (need > 0) {
        // Insert fresh reels at positions 2, 5, 8 (spread through the feed)
        const positions = [1, 4, 7];
        const picked: typeof scored = [];
        const pickedIds = new Set<string>();
        for (let k = 0; k < need && k < positions.length; k++) {
          const targetTier = scored[positions[k]]?.tier;
          if (targetTier === undefined) break;
          const found = scored.find((x, i) => i >= 10 && isFresh(x) && x.tier === targetTier && !pickedIds.has(x.reel.id));
          if (found) {
            picked.push(found);
            pickedIds.add(found.reel.id);
          }
        }
        if (picked.length > 0) {
          const rest = scored.filter((x) => !pickedIds.has(x.reel.id));
          picked.forEach((item, k) => rest.splice(positions[k] ?? 9, 0, item));
          scored.length = 0;
          scored.push(...rest);
        }
      }

      // OWN NEW REEL FIRST (user-ordered 2026-10-17): when you upload a reel,
      // you see it at the very top the 1st time. After you've viewed it (reload),
      // normal ranking applies. Only for reels <1h old.
      // CONTACTS-FIRST EXCEPTION (2026-12-02): the ONE global pin kept
      // as-is — your own fresh reel still goes to #1, even above
      // contacts' reels. Documented here so the feed is not claimed to
      // be strictly contacts-first when your own new reel is pinned.
      const ownFreshUnviewed = scored.filter((x) => {
        const ageH = (nowMs - new Date(x.reel.createdAt).getTime()) / 3600000;
        return x.reel.userId === currentUserId && ageH < 1 && !viewedReelIds.includes(x.reel.id);
      });
      if (ownFreshUnviewed.length > 0) {
        // Freshest first
        ownFreshUnviewed.sort((a, b) => new Date(b.reel.createdAt).getTime() - new Date(a.reel.createdAt).getTime());
        const top = ownFreshUnviewed[0];
        const idx = scored.indexOf(top);
        if (idx > 0) {
          scored.splice(idx, 1);
          scored.unshift(top);
        }
      }

      // ANTI-BOREDOM DIVERSITY (user-ordered 2026-10-17): never show 2 reels
      // from the same creator back-to-back, and avoid 3 same-category reels
      // in a row. Keeps the feed feeling fresh like TikTok/IG.
      const diversified: typeof scored = [];
      const remaining = [...scored];
      while (remaining.length > 0) {
        // Find the highest-ranked reel that doesn't repeat the last creator
        let pickIdx = 0;
        if (diversified.length > 0) {
          const lastCreator = diversified[diversified.length - 1].reel.userId;
          const lastCat = (diversified[diversified.length - 1].reel as any).category;
          const secondLastCat = diversified.length > 1
            ? (diversified[diversified.length - 2].reel as any).category
            : null;
          pickIdx = remaining.findIndex((x) => {
            if (x.reel.userId === lastCreator) return false;
            // Avoid 3rd same-category in a row
            const cat = (x.reel as any).category;
            if (cat && cat === lastCat && cat === secondLastCat) return false;
            return true;
          });
          if (pickIdx === -1) pickIdx = 0; // all remaining are same creator — take best
        }
        diversified.push(remaining[pickIdx]);
        remaining.splice(pickIdx, 1);
      }
      scored.length = 0;
      scored.push(...diversified);
    }

    // REFRESH FIX (2026-11-10): fresh seen reels are EXEMPT from
    // seen-suppression. The #1 reel is marked seen the moment it becomes
    // active (recordReelView with watchSec 0 — web reels/page.tsx, native
    // Screens2.kt), so on refresh the partition below moved it behind EVERY
    // unseen reel, out of the top 10 whenever >=10 unseen reels existed.
    // The "3 fresh (<48h) in top 10" guarantee runs BEFORE the partition,
    // so the partition undid it. A reel <48h old keeps its ranked place
    // even after being watched; only seen reels >=48h old are partitioned
    // to the end. The same exemption is used in the final anti-boredom pass
    // and the discovery interleave below, which would otherwise re-partition
    // the fresh seen reels to the end again.
    const FRESH_REEL_HOURS = 48;
    const isFreshReel = (x: (typeof scored)[number]) =>
      (Date.now() - new Date(x.reel.createdAt).getTime()) / 3600000 < FRESH_REEL_HOURS;
    const isSuppressedReel = (x: (typeof scored)[number]) =>
      seenReelIds.has(x.reel.id) && !isFreshReel(x);

    // NO REPEATS UNTIL EVERYTHING IS SEEN (owner-ordered 2026-10-22):
    // stable-partition the ranked list — reels this user has already viewed
    // move to the very end, keeping their ranked order among themselves, so
    // no already-watched reel can resurface while unseen reels remain. The
    // old rule only hid seen reels while at least a full page of unseen
    // reels was left, so once a viewer had watched most of the catalog the
    // same top reels came back on every load.
    {
      const unseen = scored.filter((x: (typeof scored)[number]) => !isSuppressedReel(x));
      const seen = scored.filter((x: (typeof scored)[number]) => isSuppressedReel(x));
      if (seen.length > 0 && unseen.length > 0) {
        scored.length = 0;
        scored.push(...unseen, ...seen);
      }
    }

    // (Discovery interleave moved AFTER the final pass — see below, C2 fix.)

    // ADVANCED ANTI-BOREDOM — FINAL PASS (owner-ordered 2026-11-02, reels
    // only; posts follow later). The earlier diversity pass above runs
    // BEFORE the seen-partition and the discovery interleave, so both of
    // those later passes can undo it (a discovery reel can land next to
    // the same creator, seen reels keep their own order). This final pass
    // therefore runs LAST, on the single ranked list, before pagination,
    // so both paging modes (exclude and offset) see the same diversified
    // order. It never re-sorts by score and never moves a seen reel ahead
    // of an unseen one: the unseen and seen sections are diversified
    // separately and re-joined in that order. Popularity-first order is
    // kept as the base — this pass only re-orders greedily within it.
    // Rules, in order of preference for each next pick:
    //   (a) not the same creator as the previous reel;
    //   (b) not a third reel of the same category in a row;
    //   (c) at most 2 reels from one creator in any sliding window of 10
    //       (rotates unseen creators in instead of one creator dominating
    //       a page). Each rule is relaxed in turn if no remaining reel
    //       satisfies it, so the pass can never stall or drop a reel.
    // Freshness window: after diversifying, every window of 10 unseen
    // reels is checked for at least one unseen reel under 48h old; if a
    // window has none and a later unseen fresh reel exists, the two are
    // swapped (only when the swap keeps creators different from both
    // neighbours). This stops old viral reels dominating every page
    // forever, without resorting the whole list and without touching
    // the popularity-first base order. Following tab is untouched: it
    // stays chronological because this whole block is For You only.
    {
      const diversify = (section: typeof scored) => {
        const out: typeof scored = [];
        const remaining = [...section];
        while (remaining.length > 0) {
          const last = out[out.length - 1];
          const lastCreator = last ? last.reel.userId : null;
          const lastCat = last ? (last.reel as any).category : null;
          const secondLastCat = out.length > 1 ? (out[out.length - 2].reel as any).category : null;
          const windowCreators = out.slice(-9).map((x) => x.reel.userId);
          const passes = (x: (typeof scored)[number], strict: boolean) => {
            if (lastCreator && x.reel.userId === lastCreator) return false;
            const cat = (x.reel as any).category;
            if (cat && cat === lastCat && cat === secondLastCat) return false;
            if (strict && windowCreators.filter((c) => c === x.reel.userId).length >= 2) return false;
            // CREATOR CAP (ChatGPT review, 2026-12-02): at most ONE reel
            // per creator in the first 5 positions of a section, so a
            // single creator cannot open the feed. Relaxed with the
            // other strict rules when no remaining reel satisfies it.
            if (strict && out.length < 5 && windowCreators.includes(x.reel.userId)) return false;
            return true;
          };
          let pickIdx = remaining.findIndex((x) => passes(x, true));
          if (pickIdx === -1) pickIdx = remaining.findIndex((x) => passes(x, false));
          if (pickIdx === -1) pickIdx = 0;
          out.push(remaining[pickIdx]);
          remaining.splice(pickIdx, 1);
        }
        return out;
      };
      const unseenPart = scored.filter((x) => !isSuppressedReel(x));
      const seenPart = scored.filter((x) => isSuppressedReel(x));
      const diversifiedUnseen = diversify(unseenPart);
      // Freshness window guarantee, unseen section only.
      const nowMs = Date.now();
      const isFreshUnseen = (x: (typeof scored)[number]) =>
        (nowMs - new Date(x.reel.createdAt).getTime()) / 3600000 < 48;
      for (let start = 0; start < diversifiedUnseen.length; start += 10) {
        const window = diversifiedUnseen.slice(start, start + 10);
        if (window.some(isFreshUnseen)) continue;
        const laterIdx = diversifiedUnseen.findIndex((x, i) => i >= start + 10 && isFreshUnseen(x));
        if (laterIdx === -1) continue;
        const swapIdx = start + window.length - 1;
        const fresh = diversifiedUnseen[laterIdx];
        const beforeSwap = diversifiedUnseen[swapIdx - 1];
        const afterSwap = diversifiedUnseen[swapIdx + 1];
        if (beforeSwap && beforeSwap.reel.userId === fresh.reel.userId) continue;
        if (afterSwap && afterSwap.reel.userId === fresh.reel.userId) continue;
        diversifiedUnseen[swapIdx] = fresh;
        diversifiedUnseen[laterIdx] = window[window.length - 1];
      }
      scored.length = 0;
      scored.push(...diversifiedUnseen, ...diversify(seenPart));
    }
    // NEW-CREATOR DISCOVERY SLOTS — AFTER THE FINAL PASS (C2 fix,
    // 2026-11-02): previously this ran BEFORE the final anti-boredom
    // pass, which re-picked the unseen section in ranked order and let
    // cold reels drift to the end, undoing the ~2-per-10 spacing.
    // Running it last, on the diversified unseen section only, means
    // the spacing survives to pagination. Seen reels stay last.
    // Eligibility (C3 fix): <48h, unseen, and LOW popularity EXCLUDING
    // the creator's own view (views-excl-creator + likes <= 5) — NOT
    // exactly zero. One activation (including the creator previewing
    // their own reel) therefore no longer kills discovery forever.
    // Interleave: 1 discovery reel after every 4 regular reels
    // (~2 per 10), in scored order, avoiding same-creator back-to-back
    // where possible; leftovers go at the end of the unseen section.
    {
      const nowMs = Date.now();
      const isDiscovery = (x: (typeof scored)[number]) =>
        x.promoFactor >= 0.5 &&
        !seenReelIds.has(x.reel.id) &&
        (nowMs - new Date(x.reel.createdAt).getTime()) / 3600000 < 48 &&
        popularityExclCreatorOf(x) <= 5;
      const unseenPart = scored.filter((x) => !isSuppressedReel(x));
      const seenPart = scored.filter((x) => isSuppressedReel(x));
      const discovery = unseenPart.filter(isDiscovery);
      if (discovery.length > 0 && unseenPart.length > discovery.length) {
        const discoverySet = new Set(discovery.map((x) => x.reel.id));
        const regular = unseenPart.filter((x) => !discoverySet.has(x.reel.id));
        const merged: typeof scored = [];
        const remaining = [...discovery];
        let regularSinceDiscovery = 0;
        for (const item of regular) {
          merged.push(item);
          regularSinceDiscovery += 1;
          if (regularSinceDiscovery >= 4 && remaining.length > 0) {
            const lastCreator = merged[merged.length - 1].reel.userId;
            let pickIdx = remaining.findIndex((x) => x.reel.userId !== lastCreator);
            if (pickIdx === -1) pickIdx = 0;
            merged.push(remaining[pickIdx]);
            remaining.splice(pickIdx, 1);
            regularSinceDiscovery = 0;
          }
        }
        merged.push(...remaining);
        scored.length = 0;
        scored.push(...merged, ...seenPart);
      }
    }
  }

  // NO TIER RE-SORT (ChatGPT review, 2026-12-02): the old code
  // re-established the five-tier order within the unseen section here,
  // which re-imposed the strict contacts-first gating this change
  // removes for Reels. Deleted, not re-applied: the blended score with
  // the +100 contact boost above is now the whole Reels order, so
  // discovery reels keep the mixed positions the passes above gave
  // them. Seen reels still stay last (the partitions above).

  // Apply pagination on ranked results.
  // REPEAT FIX: when the client passes the ids it already shows in this
  // session (loadMore), remove them BEFORE slicing and always slice from
  // the top. Offset-slicing a list that is re-ranked on every request
  // (popularity/views/likes change with every view) re-serves reels that
  // moved down the ranking into the new offset window; excluding shown
  // ids makes a page advance regardless of re-ranking. Without exclude
  // ids (first page) the old offset behaviour is kept unchanged.
  const excludeSet = new Set(excludeIds.filter((id) => typeof id === 'string' && id.length > 0));
  const pageable = excludeSet.size ? scored.filter((s) => !excludeSet.has(s.reel.id)) : scored;

  // REEL AUTHOR DIVERSITY, FINAL RE-PASS (2026-11-11): the For You list is
  // already diversified by the final anti-boredom pass above — but two
  // later steps can re-join same-author reels it separated: the
  // country-first tier (same-country reels grouped together, stripping out
  // the foreign spacers between two reels of one author) and the
  // exclude-filter here (removing a shown reel can join the two same-author
  // reels it sat between). Re-run the same greedy no-same-author-back-to-
  // back reorder on the pageable list, after the tier and after the
  // exclude filter, just before slicing — so both paging modes see a
  // diversified order. Same greedy rule as the posts diversity fix
  // (postService.ts, commit 90bf81ed). Following tab stays chronological:
  // skipped when isFollowingFeed. Pool is capped at 1000, same cost as
  // the existing passes.
  if (!isFollowingFeed) {
    const diversifiedPageable: typeof scored = [];
    const remainingPageable = [...pageable];
    while (remainingPageable.length > 0) {
      let pickIdx = 0;
      if (diversifiedPageable.length > 0) {
        const lastAuthor = diversifiedPageable[diversifiedPageable.length - 1].reel.userId;
        // CREATOR CAP (ChatGPT review, 2026-12-02): at most ONE reel per
        // creator in the first 5 positions of the page, then no two from
        // the same creator back-to-back. Each rule relaxes in turn so
        // the pass can never stall or drop a reel.
        const pickedAuthors = new Set(diversifiedPageable.map((x) => x.reel.userId));
        pickIdx = remainingPageable.findIndex((x) => x.reel.userId !== lastAuthor && !(diversifiedPageable.length < 5 && pickedAuthors.has(x.reel.userId)));
        if (pickIdx === -1) pickIdx = remainingPageable.findIndex((x) => x.reel.userId !== lastAuthor);
        if (pickIdx === -1) pickIdx = 0;
      }
      diversifiedPageable.push(remainingPageable[pickIdx]);
      remainingPageable.splice(pickIdx, 1);
    }
    pageable.length = 0;
    pageable.push(...diversifiedPageable);
  }

  const paged = excludeSet.size ? pageable.slice(0, safeLimit) : pageable.slice(safeOffset, safeOffset + safeLimit);
  const total = pageable.length;
  // hasMore describes the ranked list only, so it is judged on the page
  // length BEFORE any boosted slots are inserted below.
  const rankedPageLength = paged.length;

  // BOOSTED REELS (paid promotion): up to 2 reels with a live approved
  // boost are inserted into the For You page as sponsored slots —
  // positions 1 and 3 (indexes 0 and 2) on the first page, positions 2
  // and 5 (indexes 1 and 4) on later pages (Boost v2, owner 2026-11-18)
  // — the same treatment as boosted posts in postService.getFeed.
  // Guarded end to end: any failure, or no live boosts, leaves the
  // ranked page exactly as it was. Rules:
  // - For You only; the Following tab stays purely chronological;
  // - a boosted reel the viewer has already seen is NOT inserted (the
  //   feed's own seen set, seenReelIds from reel_views — the NO-REPEAT
  //   rule applies to the boost slot too), and neither is a reel the
  //   client already shows (excludeSet) — Boost v2 exception: once the
  //   view is at least BOOST_REPEAT_AFTER_HOURS old, the reel may come
  //   back through the boost slot (boost slots only);
  // - the viewer's own reels are never boost-inserted for themselves;
  // - blocked authors are excluded by the same blockedIds rule as the
  //   candidate pool, and private authors follow the same rule as the
  //   pool (own/followers only);
  // - slots rotate by page (page 1 takes live boosts #1-2, page 2 takes
  //   #3-4, ...), soonest-expiring first; in exclude-mode paging the
  //   page index is derived from how many reels the client already
  //   shows. Inserted reels ride the normal DTO mapping below, so they
  //   carry isBoosted: true.
  let boostedReelIds = new Set<string>();
  try {
    if (!isFollowingFeed && paged.length > 0) {
      const activeBoostReelIds = await getActiveBoostReelIds();
      if (activeBoostReelIds.size > 0) {
        const pageIndex = excludeSet.size
          ? Math.floor(excludeSet.size / safeLimit)
          : Math.floor(safeOffset / safeLimit);
        const inPage = new Set(paged.map((s) => s.reel.id));
        const staleReelIds = currentUserId
          ? await getStaleViewedReelIds(currentUserId, [...activeBoostReelIds]).catch(() => new Set<string>())
          : new Set<string>();
        const eligibleIds = [...activeBoostReelIds].filter(
          (id) => !inPage.has(id) && (!seenReelIds.has(id) || staleReelIds.has(id)) && !excludeSet.has(id)
        );
        // Audience targeting (owner, 2026-11-18): same rule as the
        // post feed — rank eligible boosts by goal-vs-habit match for
        // this viewer before the page rotation picks its slots.
        let orderedIds = eligibleIds;
        if (currentUserId && eligibleIds.length > 1) {
          const infoMap = await getActiveBoostReelInfo(eligibleIds).catch(() => null);
          if (infoMap) {
            const affinities = await getViewerBoostAffinities(currentUserId, 'reel');
            orderedIds = orderBoostIdsForViewer(eligibleIds, infoMap, affinities);
          }
        }
        const slotIds = orderedIds.slice(pageIndex * 2, pageIndex * 2 + 2);
        if (slotIds.length > 0) {
          const boostedReels = await prisma.reel.findMany({
            where: {
              id: { in: slotIds },
              // Guests have no id to exclude (and `not: null` throws):
              // the "never your own reel" rule is vacuous for them.
              userId: { ...(currentUserId ? { not: currentUserId } : {}), ...(blockedIds.size ? { notIn: [...blockedIds] } : {}) },
            },
            select: { ...reelCandidateSelect, _count: { select: { likes: true, comments: true } } },
          });
          const byId = new Map(boostedReels.map((r) => [r.id, r]));
          const ordered = slotIds
            .map((id) => byId.get(id))
            .filter((r): r is NonNullable<typeof r> => !!r)
            // Private authors follow the pool rule (own/followers only);
            // guests additionally never see a suspended author's boost
            // (shared guest predicate: public, ACTIVE author).
            .filter((r) => (!r.user?.isPrivate || followingSet.has(r.userId)) && (currentUserId || isReelVisibleToGuest(r)));
          if (ordered.length > 0) {
            boostedReelIds = new Set(ordered.map((r) => r.id));
            const wrapped = ordered.map((reel) => ({ reel, score: 0, promoFactor: 1, tier: tierOf(reel.userId, reel.user) }));
            // Insert the later slot first so the first slot keeps its
            // index. First page: indexes 0 and 2; later pages: 1 and 4.
            const firstIdx = pageIndex === 0 ? 0 : 1;
            const secondIdx = pageIndex === 0 ? 2 : 4;
            if (wrapped.length > 1) paged.splice(Math.min(secondIdx, paged.length), 0, wrapped[1]);
            paged.splice(Math.min(firstIdx, paged.length), 0, wrapped[0]);
          }
        }
      }
    }
  } catch {}

  const authorIds = [...new Set(paged.map((s) => s.reel.userId))];
  // Guests follow nobody: the follow-status lookup is skipped entirely
  // (a null id would throw inside the Prisma filter).
  const followStatusRows = authorIds.length && currentUserId
    ? await prisma.follow.findMany({
        where: {
          OR: [
            { followerId: currentUserId, followingId: { in: authorIds } },
            { followerId: { in: authorIds }, followingId: currentUserId },
          ],
        },
        select: { followerId: true, followingId: true },
      }).catch(() => [])
    : [];
  const followingSet2 = new Set(followStatusRows.filter((f) => f.followerId === currentUserId).map((f) => f.followingId));
  const followerSet = new Set(followStatusRows.filter((f) => f.followingId === currentUserId).map((f) => f.followerId));

  // Attach each reel's permanent share code (generated once on first share,
  // reused forever) so clients never need a per-open share-link API call.
  const pagedReelIds = paged.map((s) => s.reel.id);
  const shareRows = pagedReelIds.length
    ? await prisma.shareLink.findMany({
        where: { targetType: 'reel', targetId: { in: pagedReelIds } },
        select: { targetId: true, code: true },
      }).catch(() => [] as Array<{ targetId: string; code: string }>)
    : [];
  const shareCodeMap = new Map(shareRows.map((s) => [s.targetId, s.code]));
  const shareCountMap = await getShareEventCounts('reel', pagedReelIds);

  // REELS PERF: viewer's liked/favorited flags only for the final
  // page (was a join on every one of up to 1000+ candidates).
  const [likedRows, favoritedRows, boostInfo] = await Promise.all([
    currentUserId && pagedReelIds.length
      ? prisma.reelLike.findMany({ where: { userId: currentUserId, reelId: { in: pagedReelIds } }, select: { reelId: true } }).catch(() => [] as Array<{ reelId: string }>)
      : Promise.resolve([] as Array<{ reelId: string }>),
    currentUserId && pagedReelIds.length
      ? prisma.reelFavorite.findMany({ where: { userId: currentUserId, reelId: { in: pagedReelIds } }, select: { reelId: true } }).catch(() => [] as Array<{ reelId: string }>)
      : Promise.resolve([] as Array<{ reelId: string }>),
    getActiveBoostReelInfo(pagedReelIds).catch(() => new Map()),
  ]);
  const likedReelIdSet = new Set(likedRows.map((r) => r.reelId));
  const favoritedReelIdSet = new Set(favoritedRows.map((r) => r.reelId));
  const reelsWithStatus = paged.map(({ reel: r }) => {
    const isMine = r.userId === currentUserId;
    const iFollow = followingSet2.has(r.userId);
    const theyFollow = followerSet.has(r.userId);
    const friendStatus = isMine ? 'self' : iFollow && theyFollow ? 'friends' : iFollow ? 'following' : theyFollow ? 'follow_back' : 'none';
    const author = r.user ? { id: r.user.id, username: (r.user as any).username || '', displayName: ((r.user as any).displayName || '').trim(), profilePictureUrl: (r.user as any).profilePictureUrl || null, isVerified: !!(r.user as any).isVerified, city: (r.user as any).city || null } : null;
    // Same-city flag for the home Feed (owner order 2026-12-29: Feed
    // reels only from referrals and same-city creators). Empty city
    // never counts as a match.
    const sameCity = !!(currentUser?.city && (r.user as any)?.city && currentUser.city.trim().toLowerCase() === String((r.user as any).city).trim().toLowerCase());
    return { id: r.id, videoUrl: r.videoUrl, thumbnailUrl: r.thumbnailUrl, caption: r.caption, category: (r as any).category || null, durationSec: r.durationSec, createdAt: r.createdAt, userId: r.userId, author, likeCount: (r as any)._count?.likes || 0, commentCount: (r as any)._count?.comments || 0, viewCount: viewCounts.get(r.id) || 0, shareCount: shareCountMap.get(r.id) ?? 0, liked: likedReelIdSet.has(r.id), favorited: favoritedReelIdSet.has(r.id), isMine, isBoosted: boostedReelIds.has(r.id) || boostInfo.has(r.id), boostButton: boostButtonFor(boostInfo.get(r.id)), friendStatus, sameCity, shareCode: shareCodeMap.get(r.id) ?? null };
  });
  return { reels: reelsWithStatus, hasMore: excludeSet.size ? rankedPageLength < total : safeOffset + rankedPageLength < total };
}

export async function toggleReelLike(userId: string, reelId: string) {
  const result = await toggleReelLikeCore(userId, reelId);
  if (result.liked) {
    try {
      const reel = await prisma.reel.findUnique({ where: { id: reelId }, select: { userId: true } });
      if (reel) await createNotification({ userId: reel.userId, actorId: userId, type: 'reel_like', reelId });
    } catch (err) {
      console.error('[notify] reel like notification failed', err);
    }
  }
  return result;
}

async function toggleReelLikeCore(userId: string, reelId: string) {
  const reel = await prisma.reel.findUnique({ where: { id: reelId } });
  if (!reel) throw new ApiError(404, 'REEL_NOT_FOUND', 'Reel not found.');
  if (await isEitherBlocked(userId, reel.userId)) throw new ApiError(403, 'BLOCKED', 'Cannot like this reel.');
  await assertReelAuthorVisibleTo(userId, reel.userId);
  return prisma.$transaction(async (tx) => {
    const existing = await tx.reelLike.findUnique({ where: { reelId_userId: { reelId, userId } } });
    if (existing) await tx.reelLike.delete({ where: { id: existing.id } });
    else await tx.reelLike.create({ data: { reelId, userId } });
    const likeCount = await tx.reelLike.count({ where: { reelId } });
    return { liked: !existing, likeCount };
  }, { isolationLevel: 'Serializable' });
}

export async function toggleReelFavorite(userId: string, reelId: string) {
  const reel = await prisma.reel.findUnique({ where: { id: reelId } });
  if (!reel) throw new ApiError(404, 'REEL_NOT_FOUND', 'Reel not found.');
  if (await isEitherBlocked(userId, reel.userId)) throw new ApiError(403, 'BLOCKED', 'Cannot favorite this reel.');
  await assertReelAuthorVisibleTo(userId, reel.userId);
  return prisma.$transaction(async (tx) => {
    const existing = await tx.reelFavorite.findUnique({ where: { reelId_userId: { reelId, userId } } });
    if (existing) {
      await tx.reelFavorite.delete({ where: { id: existing.id } });
      return { favorited: false };
    }
    await tx.reelFavorite.create({ data: { reelId, userId } });
    return { favorited: true };
  }, { isolationLevel: 'Serializable' });
}

export async function getMyFavoriteReels(userId: string) {
  const blockedRows = await prisma.block.findMany({ where: { OR: [{ blockerId: userId }, { blockedId: userId }] }, select: { blockerId: true, blockedId: true } });
  const blockedIds = new Set<string>();
  for (const b of blockedRows) blockedIds.add(b.blockerId === userId ? b.blockedId : b.blockerId);
  const favorites = await prisma.reelFavorite.findMany({ where: { userId, reel: blockedIds.size ? { userId: { notIn: [...blockedIds] } } : {} }, orderBy: { createdAt: 'desc' }, include: { reel: { include: { user: { select: { ...authorSelect, isPrivate: true } }, _count: { select: { likes: true, comments: true } }, likes: { where: { userId }, select: { id: true } } } } } });
  // C1: a favourited private author's reel must disappear from this list
  // once the viewer no longer follows them (e.g. unfollowed after saving),
  // instead of staying viewable via favorites. Following check is one
  // query for all favourite authors; isPrivate is stripped before return.
  const favouriteAuthorIds = [...new Set(favorites.filter((f) => f.reel).map((f) => f.reel.userId))];
  const followingRows = favouriteAuthorIds.length
    ? await prisma.follow.findMany({ where: { followerId: userId, followingId: { in: favouriteAuthorIds } }, select: { followingId: true } }).catch(() => [] as Array<{ followingId: string }>)
    : [];
  const followingFavs = new Set(followingRows.map((f) => f.followingId));
  const reels = await Promise.all(favorites.filter((f) => f.reel && (f.reel.userId === userId || !(f.reel.user as any)?.isPrivate || followingFavs.has(f.reel.userId))).map(async (f) => {
    const { isPrivate: _isPrivate, ...author } = f.reel.user as any;
    return {
    id: f.reel.id,
    videoUrl: f.reel.videoUrl,
    caption: f.reel.caption,
    durationSec: f.reel.durationSec,
    createdAt: f.reel.createdAt,
    likeCount: f.reel._count.likes,
    commentCount: f.reel._count.comments,
    shareCount: (await getShareEventCounts('reel', [f.reel.id])).get(f.reel.id) ?? 0,
    liked: f.reel.likes.length > 0,
    favorited: true,
    isMine: f.reel.userId === userId,
    friendStatus: await getFriendStatus(userId, f.reel.userId),
    author,
  }; }));
  return reels;
}

export async function deleteReel(userId: string, reelId: string) {
  const reel = await prisma.reel.findUnique({ where: { id: reelId } });
  if (!reel) throw new ApiError(404, 'REEL_NOT_FOUND', 'Reel not found.');
  if (reel.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'Not your reel.');
  await prisma.reel.delete({ where: { id: reelId } });
  if (reel.videoUrl) { try { await deleteFromR2(reel.videoUrl); } catch (err) { console.error('Failed to delete reel video from R2:', err); } }
  if (reel.thumbnailUrl) { try { await deleteFromR2(reel.thumbnailUrl); } catch (err) { console.error('Failed to delete reel cover from R2:', err); } }
  return { deleted: true };
}

export async function getMyDailyReelStatus(userId: string, clientTimezone?: string | null) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { country: true } });
  const { timezone } = resolveDailyLimitTimezone(clientTimezone, user?.country);
  const { start, end } = dailyLimitWindow(timezone);
  // User-local calendar day: the limit resets at 00:00 user time, not
  // 24 hours after the previous reel.
  const count = await prisma.reel.count({ where: { userId, createdAt: { gte: start, lt: end } } });
  return { postedToday: count, remaining: Math.max(0, env.reelDailyLimit - count), resetsAt: end.toISOString(), timezone };
}

export async function getReelById(reelId: string, currentUserId: string | null) {
  const reel = await prisma.reel.findUnique({
    where: { id: reelId },
    include: {
      user: true,
      _count: { select: { likes: true, comments: true } },
      likes: { where: { userId: currentUserId ?? '' }, select: { id: true } },
      favorites: { where: { userId: currentUserId ?? '' }, select: { id: true } },
    },
  });
  if (!reel) throw new ApiError(404, 'REEL_NOT_FOUND', 'Reel not found.');
  if (isStrongSchemeContent(reel.caption)) throw new ApiError(404, 'REEL_NOT_FOUND', 'Reel not found.');
  const isMine = reel.userId === currentUserId;
  if (!isMine) {
    if (!currentUserId) {
      // Guests can never follow a private author and have no block state:
      // only a reel visible to guests (shared predicate: public, ACTIVE
      // author) is returned. Fail closed with 404, exactly like a missing
      // reel, so existence is never leaked.
      if (!isReelVisibleToGuest(reel)) throw new ApiError(404, 'REEL_NOT_FOUND', 'Reel not found.');
    } else {
      if (await isEitherBlocked(currentUserId, reel.userId)) throw new ApiError(404, 'REEL_NOT_FOUND', 'Reel not found.');
      if (reel.user.isPrivate) {
        const status = await getFriendStatus(currentUserId, reel.userId);
        if (status !== 'following' && status !== 'friends') throw new ApiError(403, 'PRIVATE_ACCOUNT', 'This account is private.');
      }
    }
  }
  const friendStatus = isMine ? 'self' : currentUserId ? await getFriendStatus(currentUserId, reel.userId) : 'none';
  const shareCount = (await getShareEventCounts('reel', [reel.id])).get(reel.id) ?? 0;
  // View count, same COUNT(*) from reel_views the feed serializer uses —
  // without it a deep-linked reel renders "0 Views" until a view POST
  // returns the count (guests never get one).
  const viewCount = await prisma.reelView.count({ where: { reelId: reel.id } });
  const boostInfo = await getActiveBoostReelInfo([reel.id]).catch(() => new Map());
  return {
    id: reel.id,
    videoUrl: reel.videoUrl,
    thumbnailUrl: reel.thumbnailUrl,
    caption: reel.caption,
    durationSec: reel.durationSec,
    createdAt: reel.createdAt,
    likeCount: reel._count.likes,
    commentCount: reel._count.comments,
    viewCount,
    shareCount,
    liked: reel.likes.length > 0,
    favorited: reel.favorites.length > 0,
    isMine,
    isBoosted: boostInfo.has(reel.id),
    boostButton: boostButtonFor(boostInfo.get(reel.id)),
    author: { id: reel.user.id, username: reel.user.username, displayName: (reel.user.displayName || '').trim(), profilePictureUrl: reel.user.profilePictureUrl, isVerified: reel.user.isVerified },
    friendStatus,
  };
}

// Public single-reel fetch for link previews (GET /api/reels/:id/public).
// No login — WhatsApp / Telegram / Facebook crawlers fetch with no
// credentials. Fail closed, mirroring the post page's getSeedablePost
// rule: only a reel whose author is NOT private is returned, and only
// the fields a preview needs. Anything else is a 404, exactly like a
// missing reel, so private content can never leak through this route.
export async function getPublicReelById(reelId: string) {
  const reel = await prisma.reel.findUnique({
    where: { id: reelId },
    include: { user: true },
  });
  if (!reel || reel.user.isPrivate || isStrongSchemeContent(reel.caption)) throw new ApiError(404, 'REEL_NOT_FOUND', 'Reel not found.');
  return {
    id: reel.id,
    caption: reel.caption,
    thumbnailUrl: reel.thumbnailUrl,
    videoUrl: reel.videoUrl,
    durationSec: reel.durationSec,
    createdAt: reel.createdAt,
    author: { id: reel.user.id, username: reel.user.username, displayName: (reel.user.displayName || '').trim(), profilePictureUrl: reel.user.profilePictureUrl, isVerified: reel.user.isVerified },
  };
}

// Public top-reels list for the frontend sitemap (GET /api/reels/public).
// No login — the sitemap generator and search-engine crawlers fetch with no
// credentials. Fail closed, mirroring getPublicReelById: only reels whose
// author is NOT private AND whose account is active are ever returned.
// There is no viewer identity here, so no block check applies (blocks are
// between two users) and no close-friends content exists for reels —
// close-friends visibility only applies to statuses, which this endpoint
// never touches. Reels have no hidden/moderated flag in the schema;
// moderated reels are deleted, so nothing extra needs filtering.
// Ranking follows the feed's own pattern: a bounded newest-first
// candidate pool, batched view counts via the same raw-SQL shape as
// getReelFeed, then an in-memory popularity sort. No new Prisma
// constructs, no migration.
const PUBLIC_REELS_POOL_SIZE = 1000;
const PUBLIC_REELS_MAX_LIMIT = 100;

export async function getPublicReels(sort: 'top' | 'recent' = 'top', limit = 50, offset = 0) {
  const safeLimit = Math.min(Math.max(limit, 1), PUBLIC_REELS_MAX_LIMIT);
  const safeOffset = Math.max(offset, 0);
  const pool = await prisma.reel.findMany({
    where: { user: { isPrivate: false, accountStatus: 'active' } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: PUBLIC_REELS_POOL_SIZE,
    select: { id: true, createdAt: true, caption: true, thumbnailUrl: true, videoUrl: true, durationSec: true, _count: { select: { likes: true } } },
  });
  const visiblePool = pool.filter((r) => !isStrongSchemeContent(r.caption));
  const reelIds = visiblePool.map((r) => r.id);
  const viewCounts = new Map<string, number>();
  if (reelIds.length) {
    try {
      const vc = await prisma.$queryRawUnsafe<Array<{ reel_id: string; cnt: bigint }>>(
        `SELECT reel_id, COUNT(*) AS cnt FROM reel_views WHERE reel_id IN (${reelIds.map(() => '?').join(',')}) GROUP BY reel_id`,
        ...reelIds
      );
      for (const row of vc) viewCounts.set(row.reel_id, Number(row.cnt));
    } catch {}
  }
  // BOT ENGAGEMENT EXCLUSION (owner order 2026-12-14): the top sort
  // uses human-only views+likes; returned viewCount/likeCount stay
  // the full display counts. Failure falls back to previous order.
  const botLikes = new Map<string, number>();
  const botViews = new Map<string, number>();
  if (reelIds.length) {
    try {
      const aiIds = (await prisma.aIAgent.findMany({ select: { userId: true } }))
        .map((a) => a.userId)
        .filter(Boolean) as string[];
      if (aiIds.length) {
        const [likeRows, viewRows] = await Promise.all([
          prisma.reelLike.groupBy({ by: ['reelId'], where: { reelId: { in: reelIds }, userId: { in: aiIds } }, _count: { _all: true } }),
          prisma.reelView.groupBy({ by: ['reelId'], where: { reelId: { in: reelIds }, viewerId: { in: aiIds } }, _count: { _all: true } }),
        ]);
        for (const r of likeRows) botLikes.set(r.reelId, r._count._all);
        for (const r of viewRows) botViews.set(r.reelId, r._count._all);
      }
    } catch {}
  }
  const ranked = visiblePool.map((r) => ({
    id: r.id,
    createdAt: r.createdAt,
    caption: r.caption,
    thumbnailUrl: r.thumbnailUrl,
    videoUrl: r.videoUrl,
    durationSec: r.durationSec,
    viewCount: viewCounts.get(r.id) || 0,
    likeCount: r._count.likes,
    rankingPopularity:
      Math.max(0, (viewCounts.get(r.id) || 0) - (botViews.get(r.id) || 0)) +
      Math.max(0, r._count.likes - (botLikes.get(r.id) || 0)),
  }));
  if (sort === 'top') {
    ranked.sort((a, b) => {
      const byPopularity = b.rankingPopularity - a.rankingPopularity;
      if (byPopularity !== 0) return byPopularity;
      const byDate = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      if (byDate !== 0) return byDate;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }
  const total = ranked.length;
  const page = ranked
    .slice(safeOffset, safeOffset + safeLimit)
    .map(({ rankingPopularity, ...rest }) => rest);
  return { reels: page, total, sort, limit: safeLimit, offset: safeOffset };
}

export async function getReelsByUsername(username: string, currentUserId: string | null) {
  const user = await prisma.user.findUnique({ where: { username } });
  if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');
  // Public preview (2026-12-01): same account-state rule as the profile
  // endpoint — a suspended author's reels are served to nobody, and a
  // deactivated account reads as deleted.
  if (user.accountStatus === 'suspended') throw new ApiError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended.');
  if (user.accountStatus === 'deactivated') throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');
  const isOwner = currentUserId === user.id;
  if (!isOwner) {
    // A guest has no block relationship to check; getFriendStatus
    // already returns 'none' for a null viewer, so a private author
    // yields no reels for guests.
    if (currentUserId && (await isEitherBlocked(currentUserId, user.id))) return [];
    if (user.isPrivate) {
      const friendStatus = await getFriendStatus(currentUserId ?? undefined, user.id);
      if (friendStatus !== 'following' && friendStatus !== 'friends') return [];
    }
  }
  const allReels = await prisma.reel.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: 'desc' },
    include: {
      user: { select: authorSelect },
      _count: { select: { likes: true, comments: true } },
      likes: { where: { userId: currentUserId ?? '' }, select: { id: true } },
      favorites: { where: { userId: currentUserId ?? '' }, select: { id: true } },
    },
  });
  const reels = allReels.filter((r: any) => !isStrongSchemeContent(r.caption));
  const friendStatus = isOwner ? 'self' : await getFriendStatus(currentUserId ?? undefined, user.id);
  const shareCountMap = await getShareEventCounts('reel', reels.map((r) => r.id));
  // View counts, batched the same way as the reels feed, so profile
  // reel grids can show a views overlay.
  const viewCounts = new Map<string, number>();
  const reelIds = reels.map((r) => r.id);
  if (reelIds.length) {
    try {
      const vc = await prisma.$queryRawUnsafe<Array<{ reel_id: string; cnt: bigint }>>(
        `SELECT reel_id, COUNT(*) AS cnt FROM reel_views WHERE reel_id IN (${reelIds.map(() => '?').join(',')}) GROUP BY reel_id`,
        ...reelIds
      );
      for (const row of vc) viewCounts.set(row.reel_id, Number(row.cnt));
    } catch {}
  }
  const boostInfo = await getActiveBoostReelInfo(reels.map((r) => r.id)).catch(() => new Map());
  return reels.map((r) => ({
    id: r.id,
    videoUrl: r.videoUrl,
    thumbnailUrl: r.thumbnailUrl,
    caption: r.caption,
    durationSec: r.durationSec,
    createdAt: r.createdAt,
    likeCount: r._count.likes,
    commentCount: r._count.comments,
    viewCount: viewCounts.get(r.id) || 0,
    shareCount: shareCountMap.get(r.id) ?? 0,
    liked: r.likes.length > 0,
    favorited: r.favorites.length > 0,
    isMine: isOwner,
    isBoosted: boostInfo.has(r.id),
    boostButton: boostButtonFor(boostInfo.get(r.id)),
    author: r.user,
    friendStatus,
  }));
}
