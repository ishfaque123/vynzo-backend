import { prisma } from '../config/prisma';
import { ApiError } from '../middleware/errorHandler';
import { deleteFromR2 } from '../config/r2';
import { createStickers, getStickers, StickerInput } from './stickerService';
import { getMutedUserIds } from './statusMuteService';
import { updateStoryStreak, awardAchievement } from './achievementService';
import { normalizeCountry } from '../utils/country';
import { getOrCreateConversation, sendTextMessage } from './messageService';

const STATUS_LIFETIME_MS = 24 * 60 * 60 * 1000;
const DAILY_STATUS_LIMIT = 20;
const authorSelect = { id: true, username: true, displayName: true, profilePictureUrl: true, isVerified: true };


// Status audience rule (owner order 2026-12-26, Claude review applied
// the same day; Status only — Feed and Reels are untouched). Order:
// own status, friends (mutual follow), referrals, same city, then
// same country. Friendship overrides country: a friend abroad still
// shows and may reply. Strangers (including referrals who are not
// friends) stay inside the viewer's own country; a referral from a
// different known country is hidden. Private accounts' statuses reach
// only the owner and friends — referral or city rank never grants
// access to private content. Only friends may reply, enforced on the
// server in replyToStatus, not just by hiding the button; everyone
// else who can see the status may Like. A block in either direction
// hides everything. Empty city/country never counts as "same": when
// either side has no known country, friends and referrals still show
// (known relationship) but strangers do not, because same-country
// cannot be proved.
type StatusContext = {
  myCountry: string | null;
  myCity: string;
  friendIds: Set<string>;
  referralIds: Set<string>;
  blockedIds: Set<string>;
};

async function getStatusContext(userId: string): Promise<StatusContext> {
  const [me, following, followers, referralsMade, referralReceived, blocksMade, blocksReceived] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { country: true, city: true } }),
    prisma.follow.findMany({ where: { followerId: userId }, select: { followingId: true } }),
    prisma.follow.findMany({ where: { followingId: userId }, select: { followerId: true } }),
    prisma.referral.findMany({ where: { referrerId: userId }, select: { referredUserId: true } }),
    prisma.referral.findMany({ where: { referredUserId: userId }, select: { referrerId: true } }),
    prisma.block.findMany({ where: { blockerId: userId }, select: { blockedId: true } }),
    prisma.block.findMany({ where: { blockedId: userId }, select: { blockerId: true } }),
  ]);
  const followerIds = new Set(followers.map((f) => f.followerId));
  return {
    myCountry: normalizeCountry(me?.country),
    myCity: (me?.city || '').trim().toLowerCase(),
    friendIds: new Set(following.map((f) => f.followingId).filter((id) => followerIds.has(id))),
    referralIds: new Set([
      ...referralsMade.map((r) => r.referredUserId),
      ...referralReceived.map((r) => r.referrerId),
    ]),
    blockedIds: new Set([
      ...blocksMade.map((b) => b.blockedId),
      ...blocksReceived.map((b) => b.blockerId),
    ]),
  };
}

// Lower tier shows first. null = author not visible to this viewer.
// Exported for rule tests.
export function statusTier(ctx: StatusContext, viewerId: string, author: { id: string; country?: string | null; city?: string | null; isPrivate?: boolean }): number | null {
  if (author.id === viewerId) return 0;
  // Blocked in either direction: no view, Like, or reply.
  if (ctx.blockedIds.has(author.id)) return null;
  // Friendship overrides country and privacy: a friend abroad, or a
  // private-account friend, still shows.
  if (ctx.friendIds.has(author.id)) return 1;
  // Private accounts: owner and friends only. Referral/city rank is
  // ordering only and never grants access to private content.
  if (author.isPrivate) return null;
  const authorCountry = normalizeCountry(author.country);
  if (ctx.referralIds.has(author.id)) {
    // A referral who is not a friend is still a stranger for country:
    // a different known country hides them. Unknown country on either
    // side keeps the known relationship visible.
    if (ctx.myCountry && authorCountry && authorCountry !== ctx.myCountry) return null;
    return 2;
  }
  // Strangers: same known country only. Empty country never matches.
  if (!ctx.myCountry || !authorCountry) return null;
  if (authorCountry !== ctx.myCountry) return null;
  // Same city only inside the same country (proved above), and only
  // when both cities are actually set — empty never equals empty.
  const authorCity = (author.city || '').trim().toLowerCase();
  if (ctx.myCity && authorCity && authorCity === ctx.myCity) return 3;
  return 4;
}

async function assertCanViewStatus(userId: string, status: { userId: string; visibility: string; expiresAt: Date }): Promise<StatusContext | null> {
  if (status.userId === userId) return null;
  if (status.expiresAt <= new Date()) throw new ApiError(404, 'STATUS_NOT_FOUND', 'Status not found.');
  const [ctx, author] = await Promise.all([
    getStatusContext(userId),
    prisma.user.findUnique({ where: { id: status.userId }, select: { id: true, country: true, city: true, isPrivate: true, accountStatus: true } }),
  ]);
  if (!author || author.accountStatus !== 'active' || statusTier(ctx, userId, author) === null) {
    throw new ApiError(403, 'FORBIDDEN', 'Cannot view this status.');
  }
  if (status.visibility === 'close_friends') {
    const allowed = await prisma.closeFriend.findFirst({ where: { ownerId: status.userId, friendId: userId }, select: { id: true } });
    if (!allowed) throw new ApiError(403, 'FORBIDDEN', 'Cannot view this status.');
  }
  return ctx;
}

export async function createStatus(userId: string, data: { mediaUrl?: string; mediaType?: string; thumbnailUrl?: string; textContent?: string; bgColor?: string; visibility?: string; stickers?: StickerInput[] }) {
  if (!data.mediaUrl && !data.textContent) throw new ApiError(400, 'EMPTY_STATUS', 'Status must have media or text.');

  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const recentCount = await prisma.status.count({ where: { userId, createdAt: { gt: oneDayAgo } } });
  if (recentCount >= DAILY_STATUS_LIMIT) {
    throw new ApiError(429, 'DAILY_LIMIT_REACHED', `You can only post ${DAILY_STATUS_LIMIT} statuses per day. Try again later.`);
  }

  const visibility = data.visibility === 'close_friends' ? 'close_friends' : 'everyone';
  const expiresAt = new Date(Date.now() + STATUS_LIFETIME_MS);
  const status = await prisma.status.create({
    data: { userId, mediaUrl: data.mediaUrl, mediaType: data.mediaType || (data.mediaUrl ? 'image' : 'text'), thumbnailUrl: data.thumbnailUrl, textContent: data.textContent, bgColor: data.bgColor, visibility, expiresAt },
  });
  if (data.stickers?.length) {
    await createStickers(status.id, data.stickers);
  }
  // Fire-and-forget: streak + first-story achievement.
  updateStoryStreak(userId).catch(() => {});
  awardAchievement(userId, 'first_story').catch(() => {});
  return status;
}

export async function getStatusFeed(userId: string) {
  const [ctx, mutedIds] = await Promise.all([getStatusContext(userId), getMutedUserIds(userId)]);
  const knownIds = [...ctx.friendIds, ...ctx.referralIds, userId];
  // Public statuses from the whole country are candidates; the exact
  // country/city/privacy decision is made in JS because country is
  // stored as both a 2-letter code and a full name. Newest 600 first
  // bounds the work; groups are capped after ranking.
  const statuses = await prisma.status.findMany({
    where: {
      expiresAt: { gt: new Date() },
      user: { accountStatus: 'active' },
      OR: [{ userId: { in: knownIds } }, { visibility: 'everyone' }],
    },
    orderBy: { createdAt: 'desc' },
    take: 600,
    include: {
      user: { select: { ...authorSelect, country: true, city: true, isPrivate: true } },
      views: { select: { viewerId: true, liked: true } },
    },
  });
  const closeFriendAuthorIds = [...new Set(statuses.filter((st) => st.visibility === 'close_friends' && st.userId !== userId).map((st) => st.userId))];
  const closeFriendChecks = closeFriendAuthorIds.length
    ? await prisma.closeFriend.findMany({ where: { ownerId: { in: closeFriendAuthorIds }, friendId: userId }, select: { ownerId: true } })
    : [];
  const allowedCloseFriendAuthors = new Set(closeFriendChecks.map((c) => c.ownerId));

  const grouped: Record<string, any> = {};
  for (const st of statuses) {
    const tier = statusTier(ctx, userId, st.user);
    if (tier === null) continue;
    if (st.visibility === 'close_friends' && st.userId !== userId && !allowedCloseFriendAuthors.has(st.userId)) continue;
    if (mutedIds.has(st.userId) && st.userId !== userId) continue;
    if (!grouped[st.userId]) {
      const { country: _c, city: _city, isPrivate: _p, ...publicAuthor } = st.user as any;
      grouped[st.userId] = {
        user: publicAuthor,
        items: [],
        hasUnseen: false,
        muted: mutedIds.has(st.userId),
        // Reply box is friends-only; other viewers get Like only.
        canReply: ctx.friendIds.has(st.userId),
        _tier: tier,
        _latest: st.createdAt,
      };
    }
    const myView = st.views.find((v) => v.viewerId === userId);
    const seen = !!myView;
    grouped[st.userId].items.push({
      id: st.id, mediaUrl: st.mediaUrl, mediaType: st.mediaType, thumbnailUrl: st.thumbnailUrl,
      textContent: st.textContent, bgColor: st.bgColor, visibility: st.visibility,
      createdAt: st.createdAt, seen, liked: myView?.liked || false,
      viewCount: st.userId === userId ? st.views.length : undefined, stickers: [] as any[],
    });
    if (!seen && st.userId !== userId) grouped[st.userId].hasUnseen = true;
  }
  const list = Object.entries(grouped).map(([uid, g]: any) => ({ userId: uid, ...g }));
  list.sort((a, b) =>
    a._tier - b._tier ||
    (b.hasUnseen ? 1 : 0) - (a.hasUnseen ? 1 : 0) ||
    new Date(b._latest).getTime() - new Date(a._latest).getTime()
  );
  const kept = list.slice(0, 100);
  // Items oldest-first inside a group; stickers only for kept groups.
  for (const g of kept) {
    g.items.sort((a: any, b: any) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    for (const item of g.items) item.stickers = await getStickers(item.id, userId, g.userId === userId);
    delete g._tier;
    delete g._latest;
  }
  return kept;
}

export async function viewStatus(userId: string, statusId: string) {
  const status = await prisma.status.findUnique({ where: { id: statusId } });
  if (!status) throw new ApiError(404, 'STATUS_NOT_FOUND', 'Status not found.');
  if (status.userId === userId) return { viewed: true };
  await assertCanViewStatus(userId, status);
  await prisma.statusView.upsert({ where: { statusId_viewerId: { statusId, viewerId: userId } }, update: {}, create: { statusId, viewerId: userId } });
  return { viewed: true };
}

export async function getStatusViewers(userId: string, statusId: string) {
  const status = await prisma.status.findUnique({ where: { id: statusId } });
  if (!status) throw new ApiError(404, 'STATUS_NOT_FOUND', 'Status not found.');
  if (status.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'Not your status.');
  const views = await prisma.statusView.findMany({ where: { statusId }, include: { viewer: { select: authorSelect } }, orderBy: { viewedAt: 'desc' } });
  return views.map((v) => ({ ...v.viewer, viewedAt: v.viewedAt, liked: v.liked }));
}

export async function toggleStatusLike(userId: string, statusId: string) {
  const status = await prisma.status.findUnique({ where: { id: statusId } });
  if (!status) throw new ApiError(404, 'STATUS_NOT_FOUND', 'Status not found.');
  if (status.userId === userId) throw new ApiError(400, 'CANNOT_LIKE_OWN', 'You cannot like your own status.');
  await assertCanViewStatus(userId, status);

  const existing = await prisma.statusView.findUnique({ where: { statusId_viewerId: { statusId, viewerId: userId } } });
  const nextLiked = !existing?.liked;
  await prisma.statusView.upsert({
    where: { statusId_viewerId: { statusId, viewerId: userId } },
    update: { liked: nextLiked },
    create: { statusId, viewerId: userId, liked: nextLiked },
  });
  return { liked: nextLiked };
}

// Status reply, enforced on the server (Claude review 2026-12-26):
// hiding the reply button in the app is not enough, so this checks
// view permission (block either way, private, country/friend rule,
// close-friends list, expiry) and friendship itself before any
// message is created. Non-friends get Like only.
export async function replyToStatus(userId: string, statusId: string, text: string) {
  const trimmed = (text || '').trim();
  if (!trimmed) throw new ApiError(400, 'EMPTY_REPLY', 'Reply is empty.');
  const status = await prisma.status.findUnique({ where: { id: statusId } });
  if (!status) throw new ApiError(404, 'STATUS_NOT_FOUND', 'Status not found.');
  if (status.userId === userId) throw new ApiError(400, 'CANNOT_REPLY_OWN', 'You cannot reply to your own status.');
  const ctx = await assertCanViewStatus(userId, status);
  if (!ctx || !ctx.friendIds.has(status.userId)) {
    throw new ApiError(403, 'REPLY_FRIENDS_ONLY', 'Only friends can reply to this status.');
  }
  const conversation = await getOrCreateConversation(userId, status.userId);
  const { message } = await sendTextMessage(userId, conversation.id, trimmed);
  return { conversationId: conversation.id, messageId: message.id };
}

export async function deleteStatus(userId: string, statusId: string) {
  const status = await prisma.status.findUnique({ where: { id: statusId } });
  if (!status) throw new ApiError(404, 'STATUS_NOT_FOUND', 'Status not found.');
  if (status.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'Not your status.');

  // Delete the media object as part of manual status deletion, matching
  // the existing expired-status cleanup behavior.
  if (status.mediaUrl) {
    try {
      await deleteFromR2(status.mediaUrl);
    } catch (err) {
      console.error('Failed to delete manually deleted status media from R2:', err);
    }
  }
  if (status.thumbnailUrl) {
    try {
      await deleteFromR2(status.thumbnailUrl);
    } catch (err) {
      console.error('Failed to delete manually deleted status thumbnail from R2:', err);
    }
  }

  await prisma.status.delete({ where: { id: statusId } });
  return { deleted: true };
}

// Runs periodically (see server.ts) to purge statuses whose 24-hour
// lifetime has passed: removes the media file from R2 storage first,
// then the database rows (StatusView rows cascade-delete automatically).
export async function cleanupExpiredStatuses() {
  const expired = await prisma.status.findMany({
    where: { expiresAt: { lt: new Date() } },
    select: { id: true, mediaUrl: true, thumbnailUrl: true },
  });

  for (const s of expired) {
    if (s.mediaUrl) {
      try {
        await deleteFromR2(s.mediaUrl);
      } catch (err) {
        console.error('Failed to delete expired status media from R2:', err);
      }
    }
    if (s.thumbnailUrl) {
      try {
        await deleteFromR2(s.thumbnailUrl);
      } catch (err) {
        console.error('Failed to delete expired status thumbnail from R2:', err);
      }
    }
  }

  if (expired.length) {
    await prisma.status.deleteMany({ where: { id: { in: expired.map((s) => s.id) } } });
  }

  return { deleted: expired.length };
}
