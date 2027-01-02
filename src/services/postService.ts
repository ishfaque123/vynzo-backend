import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import { ApiError } from '../middleware/errorHandler';
import { getFriendStatus } from './followService';
import { isEitherBlocked } from './blockService';
import { createNotification } from './notificationService';
import { moderatePost, assertMonthlyReportAllowance, promotionDemotionFactor, followedPromotionFactor, isStrongSchemeContent } from './moderationService';
import { awardAchievement } from './achievementService';
import { isSameCountry, normalizeCountry } from '../utils/country';
import { thumbUrlForUrl, mediumUrlForUrl } from './imageCompressService';
import { env } from '../config/env';
import { dailyLimitWindow, resolveDailyLimitTimezone } from '../utils/dailyLimitDay';
import { getActiveBoostPostIds, getActiveBoostPostInfo, boostButtonFor, getStaleViewedPostIds, getViewerBoostAffinities, orderBoostIdsForViewer } from './boostService';

function toAuthorDTO(user: any) {
  if (!user) return { id: '', username: 'deleted', displayName: 'Deleted User', profilePictureUrl: null, isVerified: false };
  return { id: user.id, username: user.username, displayName: typeof user.displayName === 'string' ? user.displayName.trim() : user.displayName, profilePictureUrl: user.profilePictureUrl, isVerified: user.isVerified ?? false };
}

// Batch-load permanent share codes (generated once on first share, reused forever)
// for a list of target ids. Returns a map targetId -> code.
async function getShareCodeMap(
  targetType: 'post' | 'reel' | 'profile',
  targetIds: string[]
): Promise<Map<string, string>> {
  if (!targetIds.length) return new Map();
  const rows = await prisma.shareLink
    .findMany({
      where: { targetType, targetId: { in: [...new Set(targetIds)] } },
      select: { targetId: true, code: true },
    })
    .catch(() => [] as Array<{ targetId: string; code: string }>);
  return new Map(rows.map((r) => [r.targetId, r.code]));
}

type PostDtoBatch = {
  friendStatusByAuthor: Map<string, string>;
  externalSharesByPost: Map<string, number>;
};

// SPEED (2026-12-14): toPostDTO used to run getFriendStatus (block +
// 2 follow queries) and a shareEvent count PER POST — a 20-post page
// fired ~80 small queries. Lists now precompute both in 4 batched
// queries total (blocks, follows both ways, share groupBy).
export async function toPostDTOs(posts: any[], currentUserId?: string, shareCodeMap?: Map<string, string>): Promise<any[]> {
  const all = [...posts, ...posts.map((x) => x.originalPost).filter(Boolean)];
  const authorIds = [...new Set(all.map((x) => x.userId).filter(Boolean))];
  const postIds = [...new Set(all.map((x) => x.id).filter(Boolean))];
  const [blockedRows, iFollowRows, theyFollowRows, shareRows] = await Promise.all([
    currentUserId && authorIds.length
      ? prisma.block.findMany({
          where: { OR: [{ blockerId: currentUserId, blockedId: { in: authorIds } }, { blockerId: { in: authorIds }, blockedId: currentUserId }] },
          select: { blockerId: true, blockedId: true },
        }).catch(() => [] as Array<{ blockerId: string; blockedId: string }>)
      : Promise.resolve([] as Array<{ blockerId: string; blockedId: string }>),
    currentUserId && authorIds.length
      ? prisma.follow.findMany({ where: { followerId: currentUserId, followingId: { in: authorIds } }, select: { followingId: true } }).catch(() => [] as Array<{ followingId: string }>)
      : Promise.resolve([] as Array<{ followingId: string }>),
    currentUserId && authorIds.length
      ? prisma.follow.findMany({ where: { followerId: { in: authorIds }, followingId: currentUserId }, select: { followerId: true } }).catch(() => [] as Array<{ followerId: string }>)
      : Promise.resolve([] as Array<{ followerId: string }>),
    postIds.length
      ? prisma.shareEvent.groupBy({ by: ['targetId'], where: { targetType: 'post', targetId: { in: postIds } }, _count: { _all: true } }).catch(() => [] as Array<{ targetId: string; _count: { _all: number } }>)
      : Promise.resolve([] as Array<{ targetId: string; _count: { _all: number } }>),
  ]);
  const blockedIds = new Set(blockedRows.map((b) => (b.blockerId === currentUserId ? b.blockedId : b.blockerId)));
  const iFollow = new Set(iFollowRows.map((r) => r.followingId));
  const theyFollow = new Set(theyFollowRows.map((r) => r.followerId));
  const friendStatusByAuthor = new Map<string, string>();
  for (const id of authorIds) {
    friendStatusByAuthor.set(
      id,
      !currentUserId || blockedIds.has(id) ? 'none'
        : id === currentUserId ? 'self'
        : iFollow.has(id) && theyFollow.has(id) ? 'friends'
        : iFollow.has(id) ? 'following'
        : theyFollow.has(id) ? 'follow_back' : 'none'
    );
  }
  const batch: PostDtoBatch = {
    friendStatusByAuthor,
    externalSharesByPost: new Map(shareRows.map((r) => [r.targetId, r._count._all])),
  };
  return Promise.all(posts.map((post) => toPostDTO(post, currentUserId, shareCodeMap, batch)));
}

export async function toPostDTO(post: any, currentUserId?: string, shareCodeMap?: Map<string, string>, batch?: PostDtoBatch): Promise<any> {
  const myLike = currentUserId ? post.likes?.find((l: any) => l.userId === currentUserId) : null;
  const isSaved = currentUserId ? (post.favorites?.some((f: any) => f.userId === currentUserId) ?? false) : false;
  const friendStatus = batch ? (batch.friendStatusByAuthor.get(post.userId) ?? 'none') : await getFriendStatus(currentUserId, post.userId);
  const reactionCounts: Record<string, number> = {};
  for (const like of post.likes || []) reactionCounts[like.type] = (reactionCounts[like.type] || 0) + 1;

  // shareCount = in-app reposts + external share taps (ShareEvent rows).
  // Reposts never create a ShareEvent, so the two parts cannot double-count.
  const externalShares = batch
    ? (batch.externalSharesByPost.get(post.id) ?? 0)
    : await prisma.shareEvent.count({ where: { targetType: 'post', targetId: post.id } }).catch(() => 0);

  return {
    id: post.id,
    content: post.content,
    imageUrl: post.imageUrl,
    // Post-photo dimensions (2026-11-30, Facebook-style dynamic box):
    // the stored photo's real width/height in px, captured at upload
    // time. The feed sizes the photo box from these before the image
    // loads (clamped to Facebook's range, tallest 4:5, widest 1.91:1)
    // so tall photos are no longer cropped to a fixed 4:3 box. NULL
    // for posts uploaded before this change — clients fall back to
    // the 4:3 box when either is missing.
    imageWidth: post.imageWidth ?? null,
    imageHeight: post.imageHeight ?? null,
    // Blur-up thumb (~320px, posts/<uuid>-thumb.jpg) for new uploads; null
    // for old photos (uploaded before thumbs existed) and non-photo posts.
    // Pure URL derivation — the thumb object may not exist yet, so clients
    // must fall back to the grey box / full photo when it 404s.
    imageThumbUrl: thumbUrlForUrl(post.imageUrl, env.r2PublicUrl),
    // Feed-size medium (~720px, posts/<uuid>-medium.jpg), derived the
    // same way. The medium object exists only for new uploads and
    // backfilled photos, so clients must fall back to imageUrl (the
    // full photo) when it 404s. Full-screen viewing keeps imageUrl.
    imageMediumUrl: mediumUrlForUrl(post.imageUrl, env.r2PublicUrl),
    backgroundStyle: post.backgroundStyle,
    location: post.location,
    visibility: post.visibility,
    commentAudience: post.commentAudience,
    createdAt: post.createdAt,
    pinnedAt: post.pinnedAt ?? null,
    isPinned: !!post.pinnedAt,
    // Boosted (paid promotion) flag. Defaults false here; the feed and
    // the single-post / profile reads flip it to true when the post has
    // a live approved boost (see getActiveBoostPostIds in boostService).
    isBoosted: false,
    // Boost v2: the button a live boost puts on this post (Follow for a
    // Followers Gain boost, the user's link button for a Business
    // Promotion boost with a link, null otherwise). Set by the same
    // reads that set isBoosted, via boostButtonFor in boostService.
    boostButton: null as null | { type: 'follow' } | { type: 'link'; url: string; text: string },
    likeCount: post._count?.likes ?? 0,
    commentCount: post._count?.comments ?? 0,
    shareCount: (post._count?.reposts ?? 0) + externalShares,
    reactionCounts,
    myReaction: myLike ? myLike.type : null,
    isSaved,
    author: toAuthorDTO(post.user),
    friendStatus,
    taggedUsers: post.tags?.map((t: any) => toAuthorDTO(t.user)) ?? [],
    originalPost: post.originalPost ? await toPostDTO(post.originalPost, currentUserId, shareCodeMap, batch) : null,
    shareCode: shareCodeMap?.get(post.id) ?? null,
  };
}

// SPEED (2026-12-14): was user:true + likes:true + favorites:true +
// tags with full user rows — every post dragged full author rows and
// every like/favorite row. Only the fields DTOs/filters actually
// read are selected now; DTO output is unchanged.
const postAuthorSelect = {
  id: true, username: true, displayName: true, profilePictureUrl: true,
  isVerified: true, isPrivate: true, accountStatus: true,
  country: true, city: true, province: true,
} as const;
export const includeShape = {
  user: { select: postAuthorSelect },
  _count: { select: { likes: true, comments: { where: { parentCommentId: null } }, reposts: true } },
  likes: { select: { userId: true, type: true } },
  favorites: { select: { userId: true } },
  tags: { select: { user: { select: postAuthorSelect } } },
  originalPost: {
    include: {
      user: { select: postAuthorSelect },
      _count: { select: { likes: true, comments: { where: { parentCommentId: null } }, reposts: true } },
      likes: { select: { userId: true, type: true } },
      favorites: { select: { userId: true } },
      tags: { select: { user: { select: postAuthorSelect } } },
      originalPost: {
        include: {
          user: { select: postAuthorSelect },
          _count: { select: { likes: true, comments: { where: { parentCommentId: null } }, reposts: true } },
          likes: { select: { userId: true, type: true } },
          favorites: { select: { userId: true } },
          tags: { select: { user: { select: postAuthorSelect } } },
        },
      },
    },
  },
};

// FEED PERF (2026-12-14): ranking only needs id/author/age/counts and
// author location/verified. Loading includeShape (full author row, ALL
// likes, ALL favorites, tags+users, original post tree) for every one
// of 305-3300+ candidates made even guest feed take 17-22s live.
// Candidates use this light select; only the final page is hydrated
// with includeShape below, so DTOs are unchanged.
const candidateSelect = {
  id: true,
  userId: true,
  createdAt: true,
  // Promotion demotion (2026-12-14): ranking reads the post text (and a
  // shared original's text) to detect other-platform / scheme promotion.
  content: true,
  originalPost: { select: { content: true } },
  user: { select: { country: true, city: true, province: true, isVerified: true } },
  _count: { select: { likes: true, comments: { where: { parentCommentId: null } }, reposts: true } },
} as const;

// SIGNED-FEED SLOW FIX (2026-12-14): deep scans (pool extension,
// contact top-up, country pool) can walk up to ~7000 rows for a heavy
// viewer, and every scanned row used to pay the _count joins even
// though almost all scanned rows are discarded (seen / foreign).
// Scans now read this light shape and only the accepted unseen rows
// are hydrated with candidateSelect in one query.
const candidateScanSelect = {
  id: true,
  userId: true,
  createdAt: true,
  user: { select: { country: true, city: true, province: true, isVerified: true } },
} as const;

async function hydrateCandidates(ids: string[]) {
  if (!ids.length) return [];
  return prisma.post.findMany({ where: { id: { in: ids } }, select: candidateSelect }).catch(() => []);
}

// AI author ids change rarely; cache 60s instead of a query per feed load.
let aiIdsCache: { at: number; ids: Set<string> } | null = null;
async function getAiUserIds(): Promise<Set<string>> {
  if (aiIdsCache && Date.now() - aiIdsCache.at < 60000) return aiIdsCache.ids;
  const ids = new Set(
    (await prisma.aIAgent.findMany({ select: { userId: true } }))
      .map((a) => a.userId)
      .filter(Boolean) as string[]
  );
  aiIdsCache = { at: Date.now(), ids };
  return ids;
}

export async function getMyDailyPostStatus(userId: string, clientTimezone?: string | null) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { country: true } });
  const { timezone } = resolveDailyLimitTimezone(clientTimezone, user?.country);
  const { start, end } = dailyLimitWindow(timezone);
  // Only posts the user composed count (originalPostId null). Reposts
  // (shares) are a different action and never consume the daily post.
  // The window is the user-local calendar day: the limit resets at
  // 00:00 in the user timezone, not 24 hours after the previous post.
  const count = await prisma.post.count({ where: { userId, originalPostId: null, createdAt: { gte: start, lt: end } } });
  return { postedToday: count, remaining: Math.max(0, env.postDailyLimit - count), resetsAt: end.toISOString(), timezone };
}

export async function createPost(userId: string, content: string, imageUrl?: string, visibility: 'public' | 'private' = 'public', taggedUserIds: string[] = [], commentAudience: 'everyone' | 'followers' | 'only_me' = 'everyone', backgroundStyle?: 'sunset' | 'ocean' | 'violet' | 'mint' | 'peach' | 'night' | 'rose' | 'sky', location?: string, opts?: { clientTimezone?: string | null; systemAnnouncement?: boolean; imageDimensions?: { width: number; height: number } | null }) {
  const limitedTaggedUserIds = [...new Set(taggedUserIds)].slice(0, 2);
  // Daily limit (owner orders 2026-11-30, 2026-12-24): 1 composed post
  // per user per user-local calendar day, resetting at 00:00 in the user timezone
  // (not rolling 24 hours), same window as the reel limit. Count + insert run
  // in one Serializable transaction so two simultaneous submits cannot
  // both slip under the limit. The limit applies to EVERYONE — humans
  // and AI agent accounts alike (owner order 2026-12-01: AI posts were
  // bypassing it via a general bypass flag, and AI accounts now never
  // post at all). The ONLY exception is the profile-picture system
  // announcement (uploadController), which the user never composed; it
  // passes systemAnnouncement: true. No AI service may pass that flag —
  // it is a restricted announcement permission, not a general limit bypass.
  // A Serializable transaction can still fail with P2034 when two
  // submits race (double-tap): the loser must not surface a 500. Retry
  // the whole transaction like the reaction services do (likeService /
  // commentService / followService); on the retry the count sees the
  // other submit's committed row and the limit throws 429. If every
  // retry still conflicts, re-check the count once outside the
  // transaction: at the limit the conflict was a lost race against a
  // successful post, so the answer is 429 DAILY_LIMIT_REACHED, never 500.
  let post: Prisma.PostGetPayload<{ include: typeof includeShape }> | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const limitUser = opts?.systemAnnouncement ? null : await prisma.user.findUnique({ where: { id: userId }, select: { country: true } });
    const limitTimezone = resolveDailyLimitTimezone(opts?.clientTimezone, limitUser?.country).timezone;
    try {
      post = await prisma.$transaction(async (tx) => {
        if (!opts?.systemAnnouncement) {
          const { start, end } = dailyLimitWindow(limitTimezone);
          const recentCount = await tx.post.count({ where: { userId, originalPostId: null, createdAt: { gte: start, lt: end } } });
          if (recentCount >= env.postDailyLimit) throw new ApiError(429, 'DAILY_LIMIT_REACHED', `You can only post ${env.postDailyLimit} post${env.postDailyLimit === 1 ? '' : 's'} per day. Try again later.`);
        }
        return tx.post.create({
          data: { userId, content, imageUrl, imageWidth: opts?.imageDimensions?.width ?? undefined, imageHeight: opts?.imageDimensions?.height ?? undefined, visibility, commentAudience, backgroundStyle: imageUrl ? undefined : backgroundStyle, location, tags: { create: limitedTaggedUserIds.map((id) => ({ userId: id })) } },
          include: includeShape,
        });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      break;
    } catch (err: any) {
      const retryable = err?.code === 'P2034' || err?.code === 'P2002';
      if (!retryable) throw err;
      if (attempt === 3) {
        if (!opts?.systemAnnouncement) {
          const status = await getMyDailyPostStatus(userId);
          if (status.remaining <= 0) throw new ApiError(429, 'DAILY_LIMIT_REACHED', `You can only post ${env.postDailyLimit} post${env.postDailyLimit === 1 ? '' : 's'} per day. Try again later.`);
        }
        throw err;
      }
    }
  }
  if (!post) throw new ApiError(500, 'POST_FAILED', 'Could not create post.');

  // Notify users who were tagged in the post. The existing comment_mention
  // notification type is reused for backward-compatible DB schema; a missing
  // commentId means this notification is a post tag.
  for (const taggedId of limitedTaggedUserIds) {
    if (taggedId === userId) continue;
    await createNotification({
      userId: taggedId,
      actorId: userId,
      type: 'comment_mention',
      postId: post.id,
    });
  }

  awardAchievement(userId, 'first_post').catch(() => {});
  // Official @frienzo post: notify inactive users only (win-back,
  // owner order 2026-12-21). Background only — the service itself
  // re-checks that the author is exactly @frienzo, the post is
  // public, and every cap holds, so no other author's post can
  // trigger it. A failure here never affects the post.
  if (visibility === 'public' && !opts?.systemAnnouncement) {
    setImmediate(() => {
      import('./officialPostNotificationService')
        .then(({ notifyInactiveUsersOfOfficialPost }) =>
          notifyInactiveUsersOfOfficialPost({
            postId: post.id,
            authorId: userId,
            visibility,
            systemAnnouncement: !!opts?.systemAnnouncement,
          })
        )
        .catch((err) => console.error('[official-post] background notify failed', err));
    });
  }
  if (content?.trim()) {
    setImmediate(() => { moderatePost(post.id).catch((err) => console.error('[moderation] background post check failed', err)); });
  }
  // AI agents comment on new public posts (background, human-like)
  // Only when AI agents are enabled (default off — see AI_AGENTS_ENABLED in server.ts)
  if (content?.trim() && visibility === 'public' && process.env.AI_AGENTS_ENABLED === 'true') {
    setImmediate(async () => {
      try {
        const { triggerAIComments } = await import('./aiAgentService');
        const author = await prisma.user.findUnique({ where: { id: userId }, select: { displayName: true, username: true } }).catch(() => null);
        triggerAIComments(post.id, content, author?.displayName || author?.username || 'someone', userId, post.createdAt);
      } catch {}
    });
  }
  return toPostDTO(post, userId);
}

export async function sharePost(userId: string, originalPostId: string, content: string) {
  const found = await prisma.post.findUnique({ where: { id: originalPostId } });
  if (!found) throw new ApiError(404, 'POST_NOT_FOUND', 'Post not found.');
  if (found.visibility === 'private' && found.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'You cannot share this post.');
  let original: typeof found = found;

  const seen = new Set<string>([original.id]);
  for (let depth = 0; depth < 20 && original.originalPostId; depth++) {
    const parent = await prisma.post.findUnique({ where: { id: original.originalPostId } });
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    original = parent;
  }
  if (original.visibility === 'private' && original.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'You cannot share this post.');
  const post = await prisma.post.create({ data: { userId, content, originalPostId: original.id }, include: includeShape });
  await createNotification({ userId: original.userId, actorId: userId, type: 'post_share', postId: post.id });
  return toPostDTO(post, userId);
}

const WEIGHTS = { like: 3, comment: 5, share: 4, contactMatch: 30, countryMatch: 5, cityMatch: 15, stateMatch: 10, followingBonus: 50, affinityPerPastLike: 15, affinityPerComment: 12, affinityPerWatchSec: 0.5, affinityCap: 100, recencyBase: 400, verifiedBonus: 60 };

/**
 * Adaptive home-feed content mix: how much of the mixed feed should be reels
 * vs posts, based on the user's actual consumption over the last 7 days.
 * Watch time is the strongest signal; likes/comments add intent weight.
 * Returns reelRatio 0..1 (0.5 = neutral, used for new users with no history).
 */
export async function getContentMix(userId: string) {
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 3600000);
  try {
    const [reelWatch, postWatch, reelLikes, postLikes] = await Promise.all([
      prisma.$queryRawUnsafe<Array<{ total: bigint }>>(
        `SELECT COALESCE(SUM(watch_sec), 0) as total FROM reel_views WHERE viewer_id = ? AND created_at >= ?`,
        userId, sevenDaysAgo
      ).catch(() => [{ total: BigInt(0) }]),
      prisma.$queryRawUnsafe<Array<{ total: bigint }>>(
        `SELECT COALESCE(SUM(watch_sec), 0) as total FROM post_views WHERE viewer_id = ? AND created_at >= ?`,
        userId, sevenDaysAgo
      ).catch(() => [{ total: BigInt(0) }]),
      prisma.reelLike.count({ where: { userId, createdAt: { gte: sevenDaysAgo } } }).catch(() => 0),
      prisma.like.count({ where: { userId, createdAt: { gte: sevenDaysAgo } } }).catch(() => 0),
    ]);
    const reelScore = Number(reelWatch[0]?.total || 0) + reelLikes * 30;
    const postScore = Number(postWatch[0]?.total || 0) + postLikes * 30;
    const total = reelScore + postScore;
    // User-ordered 2026-10-17: MORE reels in feed. Default 0.7 (was 0.5),
    // clamp 0.4-0.9 (was 0.2-0.8) so reels dominate.
    const reelRatio = total > 0 ? reelScore / total : 0.7;
    return { reelRatio: Math.min(0.9, Math.max(0.4, reelRatio)) };
  } catch {
    return { reelRatio: 0.7 };
  }
}

// CONTACT TOP-UP MONITORING (2026-12-02, ChatGPT pre-push review): the
// direct contact top-up inside getFeed catches query errors and
// substitutes an empty list, so a DB problem would silently hide as "no
// contact posts". Count it and log one structured line per failure (no
// personal information — no user id, no post id), the same pattern as
// contacts_persist_failed in suggestionService.ts. Exported for a future
// admin/health read.
let contactTopUpFailures = 0;
export function getContactTopUpFailures(): number {
  return contactTopUpFailures;
}
function contactTopUpErrorLabel(err: unknown): string {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code) return code;
    const name = (err as { name?: unknown }).name;
    if (typeof name === 'string' && name) return name;
  }
  return 'unknown';
}
function recordContactTopUpFailure(err: unknown): void {
  contactTopUpFailures++;
  console.error(JSON.stringify({ event: 'contacts_topup_failed', failures: contactTopUpFailures, error: contactTopUpErrorLabel(err) }));
}

export async function getFeed(currentUserId?: string, limit = 20, offset = 0, guestSeenIds: string[] = [], viewerCountry?: string | null) {
  // SIGNED-FEED SLOW FIX (2026-12-14): every viewer-context input that
  // does not depend on the candidate pool (following, location,
  // contacts, affinity, seen set) starts NOW, in parallel with the
  // hidden/blocked + candidate queries below. They used to run as
  // five sequential round trips after the candidate fetch, which is
  // why signed-in feed was far slower than guest feed.
  const viewerContextPromise = currentUserId
    ? Promise.all([
        prisma.follow.findMany({ where: { followerId: currentUserId }, select: { followingId: true } }).catch(() => [] as Array<{ followingId: string }>),
        prisma.user.findUnique({ where: { id: currentUserId }, select: { country: true, city: true, province: true, notInterested: true } }).catch(() => null),
        prisma.userContact.findMany({ where: { ownerId: currentUserId }, select: { contactUserId: true } }).catch(() => [] as Array<{ contactUserId: string }>),
        prisma.like.findMany({ where: { userId: currentUserId }, select: { post: { select: { userId: true } } }, take: 200, orderBy: { createdAt: 'desc' } }).catch(() => [] as Array<{ post: { userId: string } }>),
        prisma.comment.findMany({ where: { userId: currentUserId }, select: { post: { select: { userId: true } } }, take: 200, orderBy: { createdAt: 'desc' } }).catch(() => [] as Array<{ post: { userId: string } | null }>),
        prisma.$queryRawUnsafe<Array<{ user_id: string; total_sec: number }>>(
          `SELECT p.user_id, SUM(pv.watch_sec) as total_sec FROM post_views pv JOIN posts p ON p.id = pv.post_id WHERE pv.viewer_id = ? AND pv.created_at >= DATE_SUB(NOW(), INTERVAL 90 DAY) GROUP BY p.user_id`,
          currentUserId
        ).catch(() => [] as Array<{ user_id: string; total_sec: number }>),
        prisma.postView.findMany({ where: { viewerId: currentUserId }, select: { postId: true }, orderBy: { createdAt: 'desc' }, take: 5000 }).catch(() => [] as Array<{ postId: string }>),
      ])
    : null;
  const [hiddenPostIds, blockedRows] = currentUserId
    ? await Promise.all([
        prisma.hiddenPost.findMany({ where: { userId: currentUserId }, select: { postId: true } }),
        prisma.block.findMany({ where: { OR: [{ blockerId: currentUserId }, { blockedId: currentUserId }] }, select: { blockerId: true, blockedId: true } }),
      ])
    : [[], []];

  const hiddenIds = hiddenPostIds.map((h: any) => h.postId);
  const blockedIds = new Set<string>();
  for (const b of blockedRows as any[]) blockedIds.add(b.blockerId === currentUserId ? b.blockedId : b.blockerId);

  // The ranking algorithm needs enough candidates to cover the requested page.
  // This avoids the old fixed 200-item ceiling breaking pagination after page 10.
  const safeLimit = Math.min(Math.max(limit, 1), 50);
  const safeOffset = Math.max(offset, 0);
  // POOL (widened 2026-11-10, SEEN RULE 2, then 2026-11-10 country-first): +300, not +100 — the pool must
  // hold enough UNSEEN posts to fill the page. With +40, a heavy user
  // (who has seen most of the newest posts) had fewer than 20 unseen in
  // the window, so the hide-seen guard switched off and seen posts
  // flooded back on every refresh.
  // COUNTRY-FIRST (2026-11-10): +300 so small countries have enough local
  // posts in the window to fill the local section below.
  const poolSize = safeOffset + safeLimit + 300;

  const followingIds = new Set<string>();

  // FIX (2026-10-23): private-account exclusion now lives IN the query
  // (author-relation filter) instead of an in-memory filter applied AFTER
  // `take: poolSize`. The old filter silently shrank the candidate pool by an
  // unbounded amount, and hasMore — judged against that shrunken pool — could
  // be false on page 1 while many eligible posts existed ("You're all caught
  // up" after ~5 posts). Semantics are identical to the old in-memory filter
  // (!author.isPrivate || author is the viewer || viewer follows author):
  // User.followers is the Follow back-relation keyed on followingId, so
  // `followers: { some: { followerId: viewer } }` matches exactly the authors
  // in followingIds. For anonymous viewers only the not-private branch
  // applies, exactly as before.
  const privacyOr: any[] = [{ user: { isPrivate: false } }];
  if (currentUserId) {
    privacyOr.push({ userId: currentUserId });
    privacyOr.push({ user: { followers: { some: { followerId: currentUserId } } } });
  }
  const candidateWhere: any = {
    visibility: 'public',
    // Suspended-author gate (2026-12-01): exclude posts whose author is not
    // an ACTIVE account, IN the query (not a post-fetch filter) so the pool
    // size — and therefore pagination/hasMore — stays correct.
    user: { accountStatus: 'active' },
    ...(hiddenIds.length ? { id: { notIn: hiddenIds } } : {}),
    ...(blockedIds.size ? { userId: { notIn: [...blockedIds] } } : {}),
    OR: privacyOr,
  };

  let candidatePosts = await prisma.post.findMany({
    where: candidateWhere,
    take: poolSize,
    orderBy: { createdAt: 'desc' },
    select: candidateSelect,
  });
  // Strong scheme posts are hidden from everyone, owner included
  // (2026-12-15). Filter the candidate pool before ranking/pagination.
  candidatePosts = candidatePosts.filter((p: any) =>
    !isStrongSchemeContent(p.content) && !isStrongSchemeContent(p.originalPost?.content));

  // REAL USER BOOST (user-ordered 2026-10-17): real users' posts get priority
  // over AI-generated content in the feed.
  const aiUserIds = await getAiUserIds();
  const REAL_USER_BOOST = 150;

  let currentUserCountry: string | null = null;
  let currentUserCity: string | null = null;
  let currentUserProvince: string | null = null;
  // CONTACTS-FIRST FEED (owner order 2026-12-02): the viewer's own
  // phone contacts who are on Frianzo (user_contacts table, persisted
  // by matchContacts). One ID-only query per feed load, into a memory
  // Set for O(1) checks in the scoring loop. Guests have no contacts.
  const contactIds = new Set<string>();
  const affinityMap = new Map<string, number>();
  // Interest-box feedback (2026-12-20): latest answer per topic/creator.
  const topicFeedback = new Map<string, boolean>();
  const creatorFeedback = new Map<string, boolean>();
  const seenPostIds = new Set<string>();
  // SEEN ROTATION (2026-12-14): seed the seen set from the client's
  // shown ids (guest localStorage; SSR/snapshot page on screen for
  // both guest and signed-in reloads). Everything downstream (pool
  // extension, seen factor, SEEN RULE 2, newest-unseen pin) then
  // rotates the first page past what is already on screen.
  for (const id of guestSeenIds) seenPostIds.add(id);
  if (viewerContextPromise) {
    const [followRows, me, contacts, pastLikes, pastComments, watchRows, seenRows] = await viewerContextPromise;
    for (const f of followRows) followingIds.add(f.followingId);
    // Login country wins over the user-selected profile country
    // (owner order 2027-01-02): a viewer sitting in Pakistan who
    // selected USA in the profile still gets Pakistan posts first.
    // Profile country is only the fallback when the request carries
    // no IP country evidence.
    const loginCountry = normalizeCountry(viewerCountry);
    currentUserCountry = loginCountry ?? normalizeCountry(me?.country) ?? null;
    // Profile city/province only count when the profile country agrees
    // with the login country. Otherwise a viewer in Pakistan whose
    // profile says Montreal, Canada could get a city boost that
    // outranks real Pakistan posts (Claude review 2027-01-02).
    const profileLocationAgrees =
      !loginCountry || isSameCountry(loginCountry, me?.country);
    currentUserCity = profileLocationAgrees ? me?.city ?? null : null;
    currentUserProvince = profileLocationAgrees ? me?.province ?? null : null;
    const feedback = Array.isArray((me as any)?.notInterested) ? (me as any).notInterested : [];
    for (const item of feedback) {
      if (!item || typeof item.value !== 'string') continue;
      if (item.type === 'interested_category') topicFeedback.set(item.value.toLowerCase(), true);
      else if (item.type === 'category') topicFeedback.set(item.value.toLowerCase(), false);
      else if (item.type === 'interested_creator') creatorFeedback.set(item.value, true);
      else if (item.type === 'creator') creatorFeedback.set(item.value, false);
    }
    for (const c of contacts) contactIds.add(c.contactUserId);
    for (const l of pastLikes) affinityMap.set(l.post.userId, (affinityMap.get(l.post.userId) || 0) + WEIGHTS.affinityPerPastLike);
    for (const cm of pastComments) {
      if (cm.post?.userId) affinityMap.set(cm.post.userId, (affinityMap.get(cm.post.userId) || 0) + WEIGHTS.affinityPerComment);
    }
    for (const w of watchRows) {
      const secs = Number(w.total_sec) || 0;
      if (secs > 0) affinityMap.set(w.user_id, (affinityMap.get(w.user_id) || 0) + secs * WEIGHTS.affinityPerWatchSec);
    }
    for (const r of seenRows) seenPostIds.add(r.postId);
  } else {
    // Guest / brand-new viewer: no profile to read, so the login
    // country is the only nearby signal. This also switches the
    // same-country deep pool below on for guests for the first time.
    currentUserCountry = normalizeCountry(viewerCountry) ?? null;
  }
  // NEW-USER (cold start) feed, owner order 2027-01-02: a viewer with
  // no follows, no contacts and no like/comment/watch affinity yet
  // (every brand-new account, and guests) has no personal signals, so
  // the first screen must come from what is known: nearby first
  // (login country, then city/province), fresh real-user posts, and
  // popular posts filling the rest. The location boosts below are
  // therefore much stronger for cold-start viewers only; established
  // viewers keep the small soft boosts, so their feed does not change.
  // Everything else already protects a new viewer: private, blocked,
  // suspended-author and strong-scheme posts never enter the pool,
  // seen posts never repeat, promotion/scam posts rank low, AI posts
  // rank below real users, and no author repeats back-to-back.
  const isColdStartViewer =
    followingIds.size === 0 && contactIds.size === 0 && affinityMap.size === 0;

  // FIX 3 (2026-10-15): posts this user already viewed (for seen-suppression on refresh)
  // FEED REFRESH FIX (2026-11-19): this window was take: 500 — only the
  // viewer's 500 most recently viewed posts. post_views is unique on
  // (post_id, viewer_id), so that is 500 DISTINCT posts; a heavy viewer
  // passes 500 quickly, and every older seen post fell out of this set,
  // counted as "unseen" again by the pool extension and by SEEN RULE 2
  // below, and resurfaced on refresh (verified live 2026-11-13 and
  // 2026-11-19: pull-to-refresh returned the identical posts). Raised
  // to 5000: the feed can only surface the newest offset+limit+300
  // posts, plus the stall-fix extension (+3000), plus the 30-day
  // same-country deep pool, so a 5000-view window covers every post
  // the feed can reach many times over. The query stays a single
  // indexed lookup (@@index([viewerId])) returning post ids only, and
  // a larger seen set only ever EXCLUDES more posts than before — the
  // never-empty fallback in SEEN RULE 2 below is unchanged for the
  // case where nothing unseen remains. (The reels feed already loads
  // its full seen set with no cap; see getReelFeed in reelService.ts.)
  // FEED STALL FIX (2026-11-11): extend the pool into older posts when the
  // unseen list inside the current window cannot fill the requested page.
  // CONFIRMED LIVE 2026-11-11 12:25-12:29 PKT (@Fazeela): the feed loaded
  // 55 posts then hung forever on "Loading more posts". The pool is only
  // the newest offset+limit+300 posts, and SEEN RULE 2 removes the seen
  // ones — a heavy user had only ~54 unseen in that window. At offset=54
  // the page came back empty, hasMore stayed true (corpus fallback, see
  // below), and nextOffset (= offset + 0 returned) pointed at the same
  // offset forever, so the frontend requested the same empty page in a
  // loop and the pool never grew to reach older unseen posts. Deadlock.
  // Fix: after the seen set is known, keep fetching the next window of
  // older eligible posts (same filter, createdAt desc, skip/take) until
  // the unseen list covers the requested page PLUS at least one more
  // unseen post (so hasMore below stays truthful), or the eligible corpus
  // is truly exhausted, or the safety cap is hit. The merged candidates
  // then flow through the unchanged ranking pipeline below (scoring,
  // SEEN RULE 2, soft boosts, order passes, diversity), so page order
  // and the "never empty" guarantee are preserved. Normal users are
  // unaffected: the loop never runs when the first window already covers
  // the page plus one more unseen post. Cost is one extra query per
  // extension round, only when needed; the cap bounds the worst case.
  // Residual edge: posts created between the window queries can shift a
  // createdAt boundary by a post or two — merged by id below (dedup), a
  // skipped post is possible but rare, same class as the existing
  // between-page boundary shift.
  {
    const pageEnd = safeOffset + safeLimit;
    const EXTENSION_CHUNK = 500;
    const MAX_EXTENSION_ROUNDS = 6; // safety cap: at most +3000 older posts
    const acceptedIds: string[] = [];
    const countUnseen = () => {
      let n = acceptedIds.length;
      for (const p of candidatePosts) if (!seenPostIds.has(p.id)) n++;
      return n;
    };
    let fetched = candidatePosts.length;
    let exhausted = fetched < poolSize; // first fetch came back short: corpus covered
    const fetchedIds = new Set(candidatePosts.map((p) => p.id));
    let rounds = 0;
    while (!exhausted && rounds < MAX_EXTENSION_ROUNDS && countUnseen() <= pageEnd) {
      const next = await prisma.post.findMany({
        where: candidateWhere,
        orderBy: { createdAt: 'desc' },
        skip: fetched,
        take: EXTENSION_CHUNK,
        select: candidateScanSelect,
      });
      if (next.length === 0) {
        exhausted = true;
        break;
      }
      for (const p of next) {
        if (!fetchedIds.has(p.id)) {
          fetchedIds.add(p.id);
          // Seen rows from the extension are dropped by SEEN RULE 2
          // whenever any unseen post exists; only unseen rows need
          // the _count hydration. The never-empty fallback still has
          // the initial pool.
          if (!seenPostIds.has(p.id)) acceptedIds.push(p.id);
        }
      }
      fetched += next.length;
      if (next.length < EXTENSION_CHUNK) exhausted = true;
      rounds++;
    }
    if (acceptedIds.length) candidatePosts.push(...await hydrateCandidates(acceptedIds));
  }


  // CONTACTS DEEP TOP-UP (2026-12-02, ChatGPT pre-push review): the
  // same-country deep pool below counts contacts + same-country
  // TOGETHER, so a window full of same-country strangers can mask a
  // contact shortfall — the deep scan never runs and older contact
  // posts outside the window never enter the candidate list, even
  // though contacts get a +30 boost. So contacts are topped up
  // SEPARATELY, with a direct query: fetch this viewer's contacts'
  // posts from the last 30 days (userId IN contactIds), newest first.
  // A direct author query includes contacts even when they live abroad
  // (no country filter), and it is exact — no scanning thousands of
  // unrelated posts to find a few contact posts. The same candidateWhere
  // filter applies (public, active author, not hidden/blocked, privacy
  // OR), so a contact's private post the viewer cannot see is still
  // excluded. Runs only when the pool is short on unseen contact posts.
  // Take is pageEnd + 1, floored at 100: the newest contact posts are
  // usually already in the pool (deduped below), so the buffer reaches
  // the older unseen ones instead of stopping at already-seen rows.
  if (contactIds.size > 0) {
    const pageEnd = safeOffset + safeLimit;
    const countContactUnseen = () => {
      let n = 0;
      for (const p of candidatePosts) if (!seenPostIds.has(p.id) && contactIds.has(p.userId)) n++;
      return n;
    };
    if (countContactUnseen() < pageEnd) {
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 3600000);
      // candidateWhere already carries userId.notIn when blockedIds is
      // non-empty — spreading it and then setting our own userId key
      // would silently drop the block list, so it is merged in here.
      const contactWhere: any = {
        ...candidateWhere,
        createdAt: { gte: thirtyDaysAgo },
        userId: { in: [...contactIds], ...(blockedIds.size ? { notIn: [...blockedIds] } : {}) },
      };
      const contactPosts = await prisma.post.findMany({
        where: contactWhere,
        orderBy: { createdAt: 'desc' },
        take: Math.max(pageEnd + 1, 100),
        select: candidateScanSelect,
      }).catch((err) => {
        // A failed top-up must not crash the feed, but it must not be
        // silent either — record it (counter + structured log, no PII)
        // so a DB problem cannot hide as "no contact posts".
        recordContactTopUpFailure(err);
        return [];
      });
      const haveContactIds = new Set(candidatePosts.map((p) => p.id));
      const acceptedContactIds = contactPosts
        .filter((p) => !haveContactIds.has(p.id) && !seenPostIds.has(p.id))
        .map((p) => p.id);
      if (acceptedContactIds.length) candidatePosts.push(...await hydrateCandidates(acceptedContactIds));
    }
  }

  // COUNTRY DEEP POOL (owner-ordered 2026-11-18): the windows above only
  // hold the newest posts overall (first window offset+limit+300, then
  // the stall-fix extension), and in the newest-300 window same-country
  // posts are a minority (measured 2026-11-18: BD 108, IN 97, PK 45,
  // NULL 23). A viewer whose country is known burns through the unseen
  // same-country posts in 2-3 pages (SEEN RULE 2 removes each one after
  // it shows) and then gets walls of foreign posts, even though plenty
  // of same-country posts exist just outside the window (PK alone: 252
  // posts in the last 7 days). Fix: when the viewer's country is known,
  // top the candidate pool up from a SEPARATE DEEP same-country pool --
  // public posts from the last 30 days under the same candidateWhere
  // filter, scanned newest-first in chunks and matched in memory with
  // isSameCountry (country is stored as a 2-letter code OR a full name,
  // so a SQL equality on the raw value would miss half the authors) --
  // until the pool holds enough UNSEEN same-country posts to fill the
  // requested page plus one more (so hasMore below stays truthful), or
  // the 30-day same-country corpus is exhausted, or the scan cap is
  // hit. The merged candidates flow through the unchanged pipeline
  // below: scoring is untouched (followed authors keep their bonuses
  // and stay on top), SEEN RULE 2 still removes seen posts, and the
  // soft boosts then add only +30/+15/+10/+5, so foreign posts can
  // still outrank local ones on score when they are fresher or
  // stronger. Viewers with no known country skip this block entirely
  // -- behaviour for them is exactly as before. Cost: zero extra
  // queries when the window already holds enough unseen same-country
  // posts (the normal case); otherwise one 500-row query per scan
  // round, capped.
  // CONTACTS-FIRST (2026-12-02, fixed 2026-12-02 pre-push review):
  // contacts are now topped up by the DIRECT query above, so this pool
  // counts same-country ONLY (countSameCountryUnseen) — a contact
  // shortfall is tracked separately and can no longer be masked by
  // same-country posts, and a same-country shortfall is never masked
  // by contacts either. The acceptance filter below still takes
  // contact posts it meets (deduped against the direct top-up), so a
  // contact abroad still surfaces through this scan too.
  if (currentUserCountry) {
    const pageEnd = safeOffset + safeLimit;
    const acceptedDeepIds: string[] = [];
    let acceptedSameCountry = 0;
    const countSameCountryUnseen = () => {
      let n = acceptedSameCountry;
      for (const p of candidatePosts) {
        if (!seenPostIds.has(p.id) && currentUserCountry && isSameCountry(currentUserCountry, (p.user as any)?.country)) n++;
      }
      return n;
    };
    if (countSameCountryUnseen() <= pageEnd) {
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 3600000);
      const deepWhere: any = { ...candidateWhere, createdAt: { gte: thirtyDaysAgo } };
      const DEEP_CHUNK = 500;
      const MAX_DEEP_ROUNDS = 8; // safety cap: at most 4000 scanned posts
      const haveIds = new Set(candidatePosts.map((p) => p.id));
      let scanned = 0;
      let rounds = 0;
      let deepExhausted = false;
      while (!deepExhausted && rounds < MAX_DEEP_ROUNDS && countSameCountryUnseen() <= pageEnd) {
        const chunk = await prisma.post.findMany({
          where: deepWhere,
          orderBy: { createdAt: 'desc' },
          skip: scanned,
          take: DEEP_CHUNK,
          select: candidateScanSelect,
        });
        if (chunk.length === 0) break;
        scanned += chunk.length;
        for (const p of chunk) {
          if (!haveIds.has(p.id) && !seenPostIds.has(p.id) && (contactIds.has(p.userId) || (currentUserCountry && isSameCountry(currentUserCountry, (p.user as any)?.country)))) {
            haveIds.add(p.id);
            acceptedDeepIds.push(p.id);
            if (currentUserCountry && isSameCountry(currentUserCountry, (p.user as any)?.country)) acceptedSameCountry++;
          }
        }
        if (chunk.length < DEEP_CHUNK) deepExhausted = true;
        rounds++;
      }
      if (acceptedDeepIds.length) candidatePosts.push(...await hydrateCandidates(acceptedDeepIds));
    }
  }

  // BOT ENGAGEMENT EXCLUSION (owner order 2026-12-14): AI/bot likes,
  // comments and reposts must not lift a post in ranking. Display
  // counts (_count, returned to the client) stay exactly as before;
  // only the ranking score below subtracts the AI-actor share.
  // Aggregated with three groupBy queries over the candidate pool.
  // On any failure the maps stay empty and ranking falls back to the
  // previous behaviour instead of breaking the feed.
  const botLikes = new Map<string, number>();
  const botComments = new Map<string, number>();
  const botReposts = new Map<string, number>();
  if (aiUserIds.size > 0 && candidatePosts.length > 0) {
    try {
      const candidateIds = candidatePosts.map((p) => p.id);
      const aiIds = [...aiUserIds];
      const [likeRows, commentRows, repostRows] = await Promise.all([
        prisma.like.groupBy({ by: ['postId'], where: { postId: { in: candidateIds }, userId: { in: aiIds } }, _count: { _all: true } }),
        prisma.comment.groupBy({ by: ['postId'], where: { postId: { in: candidateIds }, userId: { in: aiIds }, parentCommentId: null }, _count: { _all: true } }),
        prisma.post.groupBy({ by: ['originalPostId'], where: { originalPostId: { in: candidateIds }, userId: { in: aiIds } }, _count: { _all: true } }),
      ]);
      for (const r of likeRows) botLikes.set(r.postId, r._count._all);
      for (const r of commentRows) botComments.set(r.postId, r._count._all);
      for (const r of repostRows) if (r.originalPostId) botReposts.set(r.originalPostId, r._count._all);
    } catch {}
  }

  const now = Date.now();
  const isFirstPage = safeOffset === 0;
  const scored = candidatePosts.map((post) => {
    const hoursOld = (now - new Date(post.createdAt).getTime()) / 3600000;
    const recencyScore = WEIGHTS.recencyBase / (hoursOld + 2);
    const rankingLikes = Math.max(0, post._count.likes - (botLikes.get(post.id) || 0));
    const rankingComments = Math.max(0, post._count.comments - (botComments.get(post.id) || 0));
    const rankingReposts = Math.max(0, post._count.reposts - (botReposts.get(post.id) || 0));
    const rawEngagement = rankingLikes * WEIGHTS.like + rankingComments * WEIGHTS.comment + rankingReposts * WEIGHTS.share;
    // FIX 1 (2026-10-15): engagement time-decay — value halves every ~24h so old viral
    // posts sink and fresh posts can surface instead of being buried forever.
    const engagementScore = rawEngagement / (1 + hoursOld / 24);
    // SOFT BOOSTS (owner order 2026-12-08): contacts +30, city +15,
    // state +10, country +5 — small on purpose, so a contact post gets
    // a slight edge over an equally good normal post, but a strong
    // normal post (fresh, viral, high affinity) still outranks it.
    // This REPLACES the 2026-12-02 hard tiers (contacts > city >
    // state > country > foreign as the primary sort key): the tier
    // wall is gone and the list is ordered by score alone. A contact
    // in another country still counts as a contact — the contact
    // relationship overrides geography, as it did in Tier 0.
    // A city match only counts when the country also matches, so two
    // same-named cities in different countries never match each other.
    const isContact = contactIds.has(post.userId);
    let locationBoost = 0;
    const authorCity = (post.user as any).city as string | null | undefined;
    const authorProvince = (post.user as any).province as string | null | undefined;
    const authorCountry = (post.user as any).country as string | null | undefined;
    const sameCountry = currentUserCountry && authorCountry && isSameCountry(currentUserCountry, authorCountry);
    const sameCity = sameCountry && currentUserCity && authorCity && currentUserCity.trim().toLowerCase() === authorCity.trim().toLowerCase();
    const sameState = sameCountry && currentUserProvince && authorProvince && currentUserProvince.trim().toLowerCase() === authorProvince.trim().toLowerCase();
    if (isContact) {
      locationBoost = WEIGHTS.contactMatch;
    } else if (sameCity) {
      locationBoost = isColdStartViewer ? 160 : WEIGHTS.cityMatch;
    } else if (sameState) {
      locationBoost = isColdStartViewer ? 140 : WEIGHTS.stateMatch;
    } else if (sameCountry) {
      locationBoost = isColdStartViewer ? 120 : WEIGHTS.countryMatch;
    }
    // Following bonus
    const followingBonus = followingIds.has(post.userId) ? WEIGHTS.followingBonus : 0;
    // Affinity (capped)
    const affinityBoost = Math.min(affinityMap.get(post.userId) || 0, WEIGHTS.affinityCap);
    // Verified author boost (Blue Tick perk: better reach)
    // FIX 2 (2026-10-15): verified boost decays with age too — the Blue Tick reach perk
    // stays strong for fresh posts but no longer keeps month-old verified posts immortal.
    const verifiedBoost = (post.user as any)?.isVerified ? WEIGHTS.verifiedBonus / (1 + hoursOld / 24) : 0;
    // REAL USER BOOST: non-AI authors get +150 so real users' posts rank first
    const realUserBoost = !aiUserIds.has(post.userId) ? REAL_USER_BOOST : 0;
    // Interest-box ranking: Interested lifts the same topic (hashtag)
    // and creator; Not interested lowers them. A negative answer never
    // demotes the viewer's own, followed, or contact authors.
    let interestFeedbackScore = 0;
    const hashtags = [...String((post as any).content || '').matchAll(/#([\p{L}\p{N}_]+)/gu)]
      .map((m) => m[1].toLowerCase());
    if (hashtags.some((tag) => topicFeedback.get(tag) === true)) interestFeedbackScore += 40;
    else if (hashtags.some((tag) => topicFeedback.get(tag) === false)) interestFeedbackScore -= 60;
    const creatorAnswer = creatorFeedback.get(post.userId);
    if (creatorAnswer === true) interestFeedbackScore += 60;
    else if (creatorAnswer === false && post.userId !== currentUserId && !followingIds.has(post.userId) && !contactIds.has(post.userId)) {
      interestFeedbackScore -= 80;
    }
    const baseScore = recencyScore + engagementScore + locationBoost + followingBonus + affinityBoost + verifiedBoost + realUserBoost + interestFeedbackScore;
    // PROMOTION DEMOTION (owner order 2026-12-14): other-platform /
    // investment-scheme promotion ranks low. Ranking only — the post is
    // never deleted or hidden. The author's own post is exempt so they
    // still see it normally. Normal business promotion scores factor 1.
    // A followed author's mild-category promotion (0.65/0.75/0.85) is
    // floored at 0.85 (the viewer chose to follow them); explicit
    // platform CTA promotion (0.55/0.6) and scam promotion (0.15)
    // keep their full demotion.
    const rawPromoFactor = post.userId === currentUserId
      ? 1
      : Math.min(
          promotionDemotionFactor((post as any).content),
          promotionDemotionFactor((post as any).originalPost?.content)
        );
    const promoFactor = followedPromotionFactor(rawPromoFactor, followingIds.has(post.userId));
    // FIX 3 (2026-10-15): seen posts sink on first-page refresh (IG-style), plus a small
    // FIX 3 (2026-10-15, strengthened 2026-10-17): seen posts sink HARD on first-page
    // refresh (IG-style). User complained 2026-10-17: "wahi old boring same posts".
    // 0.05 penalty ensures seen posts almost never resurface on page 1.
    // Only applied on the first page so offset pagination stays stable.
    // SEEN RULE (user-ordered 2026-11-10): a post shows ONCE. A followed
    // user's post must not come back after being seen — it shows again
    // only when they post a NEW one. So the 0.05 penalty applies to EVERY
    // seen post on page 1, whatever its age. (The 2026-11-10 <3h exemption
    // is removed: it let fresh seen posts like a 1h-old followed post keep
    // returning to the top after every refresh.)
    const seenFactor = isFirstPage && seenPostIds.has(post.id) ? 0.05 : 1;
    // STABLE ORDER (user-ordered 2026-11-10): no jitter. The old ±4%
    // random factor re-shuffled page 1 on every refresh, so the same
    // posts in the same state sorted differently each load.
    // SOFT BOOSTS replaced the hard tiers (owner order 2026-12-08):
    // there is no tier field any more — the list is ordered by score
    // alone, and contacts/city/state/country only add the small
    // boosts above. Affinity, engagement and following can now lift a
    // post above a contact post, which the tier wall never allowed.
    return { post, hoursOld, promoFactor, score: baseScore * seenFactor * promoFactor };
  });

  scored.sort((a, b) => b.score - a.score);

  // SEEN RULE 2 (user-ordered 2026-11-10): seen posts NEVER come back —
  // not on refresh, not on scroll. Remove every seen post from the ranked
  // list on EVERY page. The old code only did this on page 1, and only
  // when the newest-60 pool already held 20+ unseen posts ("unseen.length
  // >= safeLimit") — for a heavy user that guard failed, so the hide rule
  // switched off entirely and seen posts flooded back (re-test 07:35 PKT:
  // 9 of 15 after refresh were already seen, first 5 fresh only because
  // those were the few unseen posts in the window). No guard now: as long
  // as even ONE unseen post exists in the window, seen posts are removed.
  // Only when NO unseen post exists at all do we keep the full list, so
  // the feed never goes empty.
  if (seenPostIds.size > 0) {
    const unseenOnly = scored.filter((x) => !seenPostIds.has(x.post.id));
    if (unseenOnly.length > 0) {
      scored.length = 0;
      scored.push(...unseenOnly);
    }
  }

  // COUNTRY-FIRST was SUPERSEDED by the five-tier sort (2026-12-02,
  // contacts-first feed) and the tiers were then removed by the
  // soft-boost change (2026-12-08): the list is ordered by score
  // alone now, so this separate country partition stays removed,
  // not re-applied.

  // FIX 4 (2026-10-15): exploration slot — guarantee at least 2 fresh (<3h) posts in the
  // top 5 on the first page, so brand-new posts always get a chance to be discovered.
  // SOFT BOOSTS (2026-12-08): the guarantee is tier-free again — any
  // fresh post can fill slots 1 and 3, whatever its author. The hard
  // tiers (2026-12-02) are gone; score order is the only order.
  const freshInTop5 = scored.slice(0, 5).filter((x) => x.hoursOld < 3).length;
  const need = Math.max(0, 2 - freshInTop5);
  if (need > 0) {
    // Candidates are drawn only from the ORIGINAL beyond-top-5 pool
    // (fixed ID set): after the first insertion the original index-4
    // post sits at index 5, and a plain `i >= 5` search would wrongly
    // treat it as an outside candidate and move it without adding a
    // new fresh post to the top 5.
    const slots = [1, 3];
    const beyondTop5 = new Set(scored.slice(5).map((x) => x.post.id));
    const pickedIds = new Set<string>();
    for (let s = 0; s < need && s < slots.length; s++) {
      const slot = slots[s];
      if (scored[slot] === undefined) break;
      const idx = scored.findIndex((x) => beyondTop5.has(x.post.id) && x.hoursOld < 3 && x.promoFactor >= 0.5 && !pickedIds.has(x.post.id));
      if (idx === -1) continue;
      const [item] = scored.splice(idx, 1);
      scored.splice(slot, 0, item);
      pickedIds.add(item.post.id);
    }
  }

  // NEWEST UNSEEN POST FIRST (user-ordered 2026-11-10): on refresh the
  // newest post must surface at #1. Ranked score alone can keep a
  // followed/high-affinity 1h-old post above a 2-minute-old post from a
  // stranger forever (following +50, affinity up to +100 and engagement
  // outweigh the ~64-point recency edge of a 2m-old post), so the top
  // slot never changes between reloads. Only the single newest unseen
  // post <3h old is pinned; once seen it leaves page 1 entirely (SEEN
  // RULE above) and the next newest unseen post takes #1.
  // SOFT BOOSTS (2026-12-08): the pin is global again — the newest
  // unseen post goes to #1, whatever its author. (The hard tiers made
  // it tier-aware in 2026-12-02; the tiers are gone now.)
  {
    const newestUnseen = scored
      .filter((x) => x.hoursOld < 3 && x.promoFactor >= 0.5 && !seenPostIds.has(x.post.id))
      .sort((a, b) => a.hoursOld - b.hoursOld)[0];
    if (newestUnseen) {
      const idx = scored.indexOf(newestUnseen);
      if (idx > 0) {
        scored.splice(idx, 1);
        scored.unshift(newestUnseen);
      }
    }
  }

  // OWN NEW POST FIRST (user-ordered 2026-10-17): when you create a post,
  // you see it at the very top the 1st time. After you've seen it (reload),
  // normal ranking applies. Only for posts <1h old.
  // SOFT BOOSTS (2026-12-08): this pin is unchanged — your own fresh post
  // still goes to #1, even above contacts' posts. (It was the ONE global
  // pin kept as-is under the hard tiers in 2026-12-02; the tiers are gone
  // now but the pin stays.)
  if (currentUserId) {
    const ownFreshUnseen = scored.filter((x) => {
      return x.post.userId === currentUserId && x.hoursOld < 1 && !seenPostIds.has(x.post.id);
    });
    if (ownFreshUnseen.length > 0) {
      ownFreshUnseen.sort((a, b) => a.hoursOld - b.hoursOld);
      const top = ownFreshUnseen[0];
      const idx = scored.indexOf(top);
      if (idx > 0) {
        scored.splice(idx, 1);
        scored.unshift(top);
      }
    }
  }

  // FOLLOWING-FIRST (user-ordered 2026-11-10): guarantee at least 2
  // posts from followed authors in the top 5 on the first page, so a
  // followed user's NEW post always surfaces on the next refresh. The
  // +50 following bonus alone could not do it — engagement and affinity
  // outweigh it, so followed posts sank below strangers. Only unseen
  // followed posts are pulled (the list is already unseen-only after
  // SEEN RULE 2 above), newest first. Same splice pattern as the fresh
  // guarantee: positions 1 and 3.
  // SOFT BOOSTS (2026-12-08): tier-free again — any followed post can
  // fill slots 1 and 3, whatever its author. (The hard tiers made this
  // tier-aware in 2026-12-02; the tiers are gone now.)
  if (currentUserId) {
    const followedInTop5 = scored.slice(0, 5).filter((x) => followingIds.has(x.post.userId)).length;
    const need = Math.max(0, 2 - followedInTop5);
    if (need > 0) {
      // Candidates come only from the original beyond-top-5 pool
      // (fixed ID set), so a promotion can never land in a slot now
      // held by a different post.
      const slots = [1, 3];
      const beyondTop5 = new Set(scored.slice(5).map((x) => x.post.id));
      const pickedIds = new Set<string>();
      for (let s = 0; s < need && s < slots.length; s++) {
        const slot = slots[s];
        if (scored[slot] === undefined) break;
        // Newest first among the matching candidates (same as before).
        let bestIdx = -1;
        let bestHours = Infinity;
        scored.forEach((x, i) => {
          if (!beyondTop5.has(x.post.id) || !followingIds.has(x.post.userId) || x.promoFactor < 0.5 || pickedIds.has(x.post.id)) return;
          if (x.hoursOld < bestHours) { bestHours = x.hoursOld; bestIdx = i; }
        });
        if (bestIdx === -1) continue;
        const [item] = scored.splice(bestIdx, 1);
        scored.splice(slot, 0, item);
        pickedIds.add(item.post.id);
      }
    }
  }


  // (Tier 0 diversity pass REMOVED by the soft-boost change,
  // 2026-12-08: with the tiers gone there is no Tier 0 to diversify.
  // Its job — contacts not crowding the top — is now the TOP-5
  // CONTACT CAP pass below, which runs last.)

  // ANTI-BOREDOM DIVERSITY (user-ordered 2026-10-17, extended to every
  // page 2026-11-10): never show 2 posts from the same author
  // back-to-back. It used to sit inside the page-1-only block above, so
  // pages 2+ fell back to pure score order and per-author affinity
  // bunched one author's posts together. Moved out unchanged — on page 1
  // it still runs last, after the fresh / newest / own / following
  // passes, so page-1 ordering is identical.
  // SOFT BOOSTS (2026-12-08): whole-list again — the tier-segment
  // version (2026-12-02) is gone with the tiers. The one exception is
  // the global own-new-post pin at position 0: it is held aside first
  // and restored at the front afterwards, so the pass cannot move it.
  let ownPin: (typeof scored)[number] | null = null;
  if (currentUserId && scored.length > 0) {
    const first = scored[0];
    if (first.post.userId === currentUserId && first.hoursOld < 1 && !seenPostIds.has(first.post.id)) {
      ownPin = first;
      scored.splice(0, 1);
    }
  }
  {
    const diversified: typeof scored = [];
    const remaining = [...scored];
    while (remaining.length > 0) {
      let pickIdx = 0;
      if (diversified.length > 0) {
        const lastAuthor = diversified[diversified.length - 1].post.userId;
        pickIdx = remaining.findIndex((x) => x.post.userId !== lastAuthor);
        if (pickIdx === -1) pickIdx = 0;
      }
      diversified.push(remaining[pickIdx]);
      remaining.splice(pickIdx, 1);
    }
    scored.length = 0;
    scored.push(...diversified);
  }
  if (ownPin) scored.unshift(ownPin);

  // TOP-5 CONTACT CAP (owner order 2026-12-08): at most 2 contact posts
  // in the top 5, so the feed stays mixed — contacts get a small boost
  // (+30) but cannot crowd out normal posts. Runs LAST, after every
  // other order pass, so no later pass can break the cap. If the top 5
  // holds more than 2 contact posts, the lowest contact post in the top
  // 5 swaps places with the highest non-contact post below it, until
  // the cap holds or no non-contact post is left to swap with. The
  // viewer's own posts never count toward the cap (they are not contact
  // posts in spirit, and the own-new-post pin above must not be
  // demoted). List length is unchanged — positions only swap.
  if (currentUserId && scored.length > 5) {
    const isContactPost = (x: (typeof scored)[number]) =>
      x.post.userId !== currentUserId && contactIds.has(x.post.userId);
    let contactCount = scored.slice(0, 5).filter(isContactPost).length;
    while (contactCount > 2) {
      // Lowest contact post inside the top 5 (last one in score order).
      let contactIdx = -1;
      for (let i = 4; i >= 0; i--) {
        if (isContactPost(scored[i])) { contactIdx = i; break; }
      }
      // Highest non-contact post below the top 5.
      let swapIdx = -1;
      for (let i = 5; i < scored.length; i++) {
        if (!isContactPost(scored[i])) { swapIdx = i; break; }
      }
      if (contactIdx === -1 || swapIdx === -1) break;
      const tmp = scored[contactIdx];
      scored[contactIdx] = scored[swapIdx];
      scored[swapIdx] = tmp;
      contactCount--;
    }
  }

  const rankedPageIds = scored.slice(safeOffset, safeOffset + safeLimit).map((s) => s.post.id);
  // Hydrate only the final page (<=50) with the full includeShape.
  const hydrated = rankedPageIds.length
    ? await prisma.post.findMany({ where: { id: { in: rankedPageIds } }, include: includeShape })
    : [];
  const hydratedById = new Map(hydrated.map((p) => [p.id, p]));
  const pagePosts: any[] = rankedPageIds.map((id) => hydratedById.get(id)).filter(Boolean);

  // BOOSTED POSTS (paid promotion): up to 2 posts with a live approved
  // boost are inserted into the page as sponsored slots — positions 1
  // and 3 (indexes 0 and 2) on the first page, positions 2 and 5
  // (indexes 1 and 4) on later pages (Boost v2, owner 2026-11-18: page 1
  // slots moved up so a boost reaches more people). Guarded end to end:
  // any failure, or no live boosts, leaves the ranked page exactly as
  // it was. Rules:
  // - a boosted post the viewer has already seen is NOT inserted (SEEN
  //   RULE 2 applies to the boost slot too) — Boost v2 exception: once
  //   the view is at least BOOST_REPEAT_AFTER_HOURS old, the post may
  //   come back through the boost slot (boost slots only; the ranked
  //   list's seen rule is unchanged);
  // - the viewer's own posts are never boost-inserted for themselves
  //   (the own-post rules above already surface those);
  // - hidden posts are excluded, and the privacy / blocked rules are the
  //   same candidateWhere filter the ranked pool uses;
  // - slots rotate by page (page 1 takes live boosts #1-2, page 2 takes
  //   #3-4, ...), soonest-expiring first, so one boost cannot occupy
  //   every page; the seen rule removes it after its first showing
  //   anyway. hasMore is unchanged: it still describes the ranked list.
  let boostedPostIds = new Set<string>();
  try {
    if (pagePosts.length > 0) {
      const activeBoostIds = await getActiveBoostPostIds();
      if (activeBoostIds.size > 0) {
        const pageIndex = Math.floor(safeOffset / safeLimit);
        const inPage = new Set(pagePosts.map((p) => p.id));
        const staleIds = currentUserId
          ? await getStaleViewedPostIds(currentUserId, [...activeBoostIds]).catch(() => new Set<string>())
          : new Set<string>();
        const eligibleIds = [...activeBoostIds].filter(
          (id) => !inPage.has(id) && (!seenPostIds.has(id) || staleIds.has(id))
        );
        // Audience targeting (owner, 2026-11-18): for a signed-in
        // viewer, rank the eligible boosts by how well each boost's
        // goal matches the viewer's habits — Followers Gain first for
        // people who follow a lot, Views Gain first for people who
        // mostly watch — then let the page rotation pick its slots
        // from that order. Order only; eligibility is unchanged.
        let orderedIds = eligibleIds;
        if (currentUserId && eligibleIds.length > 1) {
          const infoMap = await getActiveBoostPostInfo(eligibleIds).catch(() => null);
          if (infoMap) {
            const affinities = await getViewerBoostAffinities(currentUserId, 'post');
            orderedIds = orderBoostIdsForViewer(eligibleIds, infoMap, affinities);
          }
        }
        // PROMOTION BOOST BAN (owner clarification 2026-12-15): a post
        // classified as other-platform / investment-scheme promotion
        // (promotionDemotionFactor < 1) must NOT receive a Boost slot —
        // its ranking only ever goes DOWN (demoted organic score), never
        // up via paid insertion at positions 1/3. Filter BEFORE the
        // page rotation slice so normal boosts still fill both slots.
        // Raw factor (no followed-author floor): promotion is promotion
        // even for followers. Normal/business posts score 1, unchanged.
        {
          const promoRows = await prisma.post.findMany({
            where: { ...candidateWhere, id: { in: orderedIds } },
            select: { id: true, content: true, originalPost: { select: { content: true } } },
          });
          const promoById = new Map(promoRows.map((p) => [p.id, p]));
          orderedIds = orderedIds.filter((id) => {
            const row = promoById.get(id);
            if (!row) return false;
            return Math.min(
              promotionDemotionFactor(row.content),
              promotionDemotionFactor(row.originalPost?.content)
            ) >= 1;
          });
        }
        const slotIds = orderedIds.slice(pageIndex * 2, pageIndex * 2 + 2);
        if (slotIds.length > 0) {
          const boostedWhere: any = { ...candidateWhere, id: { in: slotIds } };
          if (currentUserId) {
            const existingNotIn: string[] = boostedWhere.userId?.notIn ?? [];
            boostedWhere.userId = { notIn: [...existingNotIn, currentUserId] };
          }
          const boostedPosts = await prisma.post.findMany({ where: boostedWhere, include: includeShape });
          const byId = new Map(boostedPosts.map((p) => [p.id, p]));
          const ordered = slotIds
            .map((id) => byId.get(id))
            .filter((p): p is NonNullable<typeof p> => !!p)
            .filter((p) => !hiddenIds.includes(p.id))
            // Defense in depth (2026-12-15): never insert a promotion
            // post into a Boost slot, even if the pre-filter above is
            // ever bypassed.
            .filter((p) => Math.min(
              promotionDemotionFactor((p as any).content),
              promotionDemotionFactor((p as any).originalPost?.content)
            ) >= 1);
          if (ordered.length > 0) {
            boostedPostIds = new Set(ordered.map((p) => p.id));
            // Insert the later slot first so the first slot keeps its
            // index. First page: indexes 0 and 2; later pages: 1 and 4.
            const firstIdx = pageIndex === 0 ? 0 : 1;
            const secondIdx = pageIndex === 0 ? 2 : 4;
            if (ordered.length > 1) pagePosts.splice(Math.min(secondIdx, pagePosts.length), 0, ordered[1]);
            pagePosts.splice(Math.min(firstIdx, pagePosts.length), 0, ordered[0]);
          }
        }
      }
    }
  } catch {}
  // FEED STALL FIX (2026-11-11): hasMore is judged ONLY on the ranked
  // list. The old corpus fallback counted ALL eligible posts INCLUDING
  // seen ones, so for a heavy user it stayed true on an empty page:
  // offset=55 returned { posts: [], hasMore: true, nextOffset: 55 } and
  // the frontend requested that same empty page forever. The pool
  // extension above already fetched older posts until the page PLUS one
  // more unseen post are covered or the eligible corpus is truly
  // exhausted, so scored.length is now a truthful measure: hasMore is
  // true exactly when at least one more post exists beyond this page,
  // and an empty page always comes with hasMore=false (the handler's
  // nextOffset = offset + 0 then cannot loop, because the frontend stops
  // on hasMore=false). The 2026-10-23 corpus fallback is removed: it
  // answered a different question (are there more eligible posts at
  // all?) than the one hasMore must answer (is there another page to
  // show this user?).
  const hasMore = scored.length > safeOffset + safeLimit;
  const shareCodeMap = await getShareCodeMap('post', pagePosts.map((p) => p.id));
  const posts = await toPostDTOs(pagePosts, currentUserId, shareCodeMap);
  const boostInfo = await getActiveBoostPostInfo(posts.map((p) => p.id)).catch(() => new Map());
  for (const dto of posts) {
    const info = boostInfo.get(dto.id);
    // Promotion posts get no Boost treatment at all (2026-12-15): no
    // slot above, and no Sponsored flag / boost button here either —
    // they appear only at their demoted organic position.
    const isPromotion = Math.min(
      promotionDemotionFactor(dto.content),
      promotionDemotionFactor(dto.originalPost?.content)
    ) < 1;
    if (!isPromotion && (info || boostedPostIds.has(dto.id))) dto.isBoosted = true;
    if (!isPromotion && info) dto.boostButton = boostButtonFor(info);
  }
  return { posts, hasMore };
}

export async function getPostsByUsername(username: string, currentUserId?: string) {
  const user = await prisma.user.findUnique({ where: { username } });
  if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');
  // Public preview (2026-12-01): same account-state rule as the profile
  // endpoint — a suspended author's posts are served to nobody, and a
  // deactivated account reads as deleted.
  if (user.accountStatus === 'suspended') throw new ApiError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended.');
  if (user.accountStatus === 'deactivated') throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');
  const isOwner = currentUserId === user.id;
  if (user.isPrivate && !isOwner) {
    const friendStatus = await getFriendStatus(currentUserId, user.id);
    if (friendStatus !== 'following' && friendStatus !== 'friends') return [];
  }
  const allPosts = await prisma.post.findMany({ where: isOwner ? { userId: user.id } : { userId: user.id, visibility: 'public' }, orderBy: [{ pinnedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }], include: includeShape });
  const posts = allPosts.filter((p: any) => !isStrongSchemeContent(p.content) && !isStrongSchemeContent(p.originalPost?.content));
  const shareCodeMap = await getShareCodeMap('post', posts.map((p) => p.id));
  const dtos = await toPostDTOs(posts, currentUserId, shareCodeMap);
  const boostInfo = await getActiveBoostPostInfo(posts.map((p) => p.id)).catch(() => new Map());
  for (const dto of dtos) {
    const info = boostInfo.get(dto.id);
    if (info) {
      dto.isBoosted = true;
      dto.boostButton = boostButtonFor(info);
    }
  }
  return dtos;
}

export async function togglePinPost(userId: string, postId: string) {
  const post = await prisma.post.findUnique({ where: { id: postId } });
  if (!post) throw new ApiError(404, 'POST_NOT_FOUND', 'Post not found.');
  if (post.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'Not your post.');
  if (!post.pinnedAt) {
    const pinnedCount = await prisma.post.count({ where: { userId, pinnedAt: { not: null } } });
    if (pinnedCount >= 3) throw new ApiError(400, 'PIN_LIMIT', 'You can pin up to 3 posts.');
  }
  const updated = await prisma.post.update({
    where: { id: postId },
    data: { pinnedAt: post.pinnedAt ? null : new Date() },
    include: includeShape,
  });
  return toPostDTO(updated, userId);
}

export async function getPostById(postId: string, currentUserId?: string) {
  const post = await prisma.post.findUnique({ where: { id: postId }, include: includeShape });
  if (!post) throw new ApiError(404, 'POST_NOT_FOUND', 'Post not found.');
  // Strong scheme: 404 for everyone including the owner (2026-12-15).
  if (isStrongSchemeContent(post.content) || isStrongSchemeContent((post as any).originalPost?.content)) throw new ApiError(404, 'POST_NOT_FOUND', 'Post not found.');
  if (post.user.isPrivate && post.userId !== currentUserId) {
    const friendStatus = await getFriendStatus(currentUserId, post.userId);
    if (friendStatus !== 'following' && friendStatus !== 'friends') throw new ApiError(403, 'PRIVATE_ACCOUNT', 'This account is private.');
  }
  if (post.visibility === 'private' && post.userId !== currentUserId) throw new ApiError(404, 'POST_NOT_FOUND', 'Post not found.');
  const dto = await toPostDTO(post, currentUserId);
  const boostInfo = await getActiveBoostPostInfo([postId]).catch(() => new Map());
  const info = boostInfo.get(postId);
  if (info) {
    dto.isBoosted = true;
    dto.boostButton = boostButtonFor(info);
  }
  return dto;
}

export async function updatePost(userId: string, postId: string, data: { content?: string; commentAudience?: 'everyone' | 'followers' | 'only_me' }) {
  const post = await prisma.post.findUnique({ where: { id: postId } });
  if (!post) throw new ApiError(404, 'POST_NOT_FOUND', 'Post not found.');
  if (post.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'Not your post.');
  const updated = await prisma.post.update({ where: { id: postId }, data, include: includeShape });
  return toPostDTO(updated, userId);
}

export async function deletePost(userId: string, postId: string) {
  const post = await prisma.post.findUnique({ where: { id: postId } });
  if (!post) throw new ApiError(404, 'POST_NOT_FOUND', 'Post not found.');
  if (post.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'Not your post.');
  await prisma.post.delete({ where: { id: postId } });
}

export async function reportPost(userId: string, postId: string, reason: string, details?: string) {
  const post = await prisma.post.findUnique({ where: { id: postId } });
  if (!post) throw new ApiError(404, 'POST_NOT_FOUND', 'Post not found.');
  const existing = await prisma.report.findUnique({ where: { postId_reporterId: { postId, reporterId: userId } } });
  if (existing) throw new ApiError(400, 'ALREADY_REPORTED', 'You have already reported this post.');
  // One report per user per calendar month across all report types
  // (user-ordered 2026-11-26). Checked after the duplicate check, so
  // re-reporting the same post never consumes quota.
  await assertMonthlyReportAllowance(userId);
  await prisma.report.create({ data: { postId, reporterId: userId, reason: reason as any, details } });
  return { reported: true };
}

export async function hidePost(userId: string, postId: string) {
  const post = await prisma.post.findUnique({ where: { id: postId } });
  if (!post) throw new ApiError(404, 'POST_NOT_FOUND', 'Post not found.');
  await prisma.hiddenPost.upsert({ where: { userId_postId: { userId, postId } }, update: {}, create: { userId, postId } });
  return { hidden: true };
}

// Same private-account rule as getPostById: a private author's posts are
// visible only to the author themselves and to viewers who follow them
// (following or mutual friends). Callers must check block first, so a
// blocked viewer gets BLOCKED, not PRIVATE_ACCOUNT.
async function assertPostAuthorVisibleTo(viewerId: string, authorId: string) {
  if (viewerId === authorId) return;
  const author = await prisma.user.findUnique({ where: { id: authorId }, select: { isPrivate: true } });
  if (!author?.isPrivate) return;
  const status = await getFriendStatus(viewerId, authorId);
  if (status !== 'following' && status !== 'friends') throw new ApiError(403, 'PRIVATE_ACCOUNT', 'This account is private.');
}

export async function togglePostFavorite(userId: string, postId: string) {
  const post = await prisma.post.findUnique({ where: { id: postId } });
  if (!post) throw new ApiError(404, 'POST_NOT_FOUND', 'Post not found.');
  if (await isEitherBlocked(userId, post.userId)) throw new ApiError(403, 'BLOCKED', 'Cannot save this post.');
  await assertPostAuthorVisibleTo(userId, post.userId);
  if (post.visibility === 'private' && post.userId !== userId) throw new ApiError(404, 'POST_NOT_FOUND', 'Post not found.');
  return prisma.$transaction(async (tx) => {
    const existing = await tx.postFavorite.findUnique({ where: { postId_userId: { postId, userId } } });
    if (existing) {
      await tx.postFavorite.delete({ where: { id: existing.id } });
      return { favorited: false };
    }
    await tx.postFavorite.create({ data: { postId, userId } });
    return { favorited: true };
  }, { isolationLevel: 'Serializable' });
}

export async function getMyFavoritePosts(userId: string) {
  const blockedRows = await prisma.block.findMany({ where: { OR: [{ blockerId: userId }, { blockedId: userId }] }, select: { blockerId: true, blockedId: true } });
  const blockedIds = new Set<string>();
  for (const b of blockedRows) blockedIds.add(b.blockerId === userId ? b.blockedId : b.blockerId);
  const favorites = await prisma.postFavorite.findMany({ where: { userId, post: blockedIds.size ? { userId: { notIn: [...blockedIds] } } : {} }, orderBy: { createdAt: 'desc' }, include: { post: { include: includeShape } } });
  // C1 (mirrors getMyFavoriteReels): a saved post from a private author must
  // disappear from this list once the viewer no longer follows them (e.g.
  // unfollowed after saving), instead of staying viewable via favorites.
  const favouriteAuthorIds = [...new Set(favorites.filter((f) => f.post).map((f) => f.post.userId))];
  const followingRows = favouriteAuthorIds.length
    ? await prisma.follow.findMany({ where: { followerId: userId, followingId: { in: favouriteAuthorIds } }, select: { followingId: true } }).catch(() => [] as Array<{ followingId: string }>)
    : [];
  const followingFavs = new Set(followingRows.map((f) => f.followingId));
  const visible = favorites.filter((f) => f.post && (f.post.userId === userId || !(f.post.user as any)?.isPrivate || followingFavs.has(f.post.userId)));
  const shareCodeMap = await getShareCodeMap('post', visible.map((f) => f.post.id));
  return toPostDTOs(visible.map((f) => f.post), userId, shareCodeMap);
}
