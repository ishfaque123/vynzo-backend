import { Prisma } from '@prisma/client';
import { prisma } from '../config/prisma';
import { ApiError } from '../middleware/errorHandler';
import { createNotification } from './notificationService';
import { isEitherBlocked } from './blockService';
import { checkFollowerMilestones } from './achievementService';
import { lockUserRowsForFriendCheck } from './friendLimitLock';

// Friend requests (2026-12-02, owner order, Facebook-style): a real
// request/accept system for private accounts. Tapping "Add Friend" on
// a private account sends a request; the receiver accepts or declines
// it on the Friend Requests page. Only on accept are the two follows
// created (mutual friends) — a pending request never follows anyone,
// so the sender sees none of the private account's content while
// waiting: every private-content filter in the codebase keys off the
// follow relation (postService feed + profile posts, reelService,
// commentService, highlightService, searchService).

const FRIEND_LIMIT = 5000;

const userSelect = {
  id: true,
  username: true,
  displayName: true,
  profilePictureUrl: true,
  isVerified: true,
} as const;

export type FriendRequestUserDTO = {
  id: string;
  username: string | null;
  displayName: string | null;
  profilePictureUrl: string | null;
  isVerified: boolean;
};

export type FriendRequestDTO = {
  id: string;
  status: 'pending' | 'accepted' | 'declined' | 'cancelled';
  createdAt: Date;
  updatedAt: Date;
  respondedAt: Date | null;
  sender: FriendRequestUserDTO;
  receiver: FriendRequestUserDTO;
};

function toDTO(row: any): FriendRequestDTO {
  return {
    id: row.id,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    respondedAt: row.respondedAt ?? null,
    sender: row.sender,
    receiver: row.receiver,
  };
}

// Mutual-friend count (same definition as followService.getFriendCount:
// people you follow who follow you back). Used for the 5,000-friend
// limit check on accept — duplicated here so followService is untouched.
async function getFriendCount(userId: string, db: Prisma.TransactionClient | typeof prisma = prisma): Promise<number> {
  const following = await db.follow.findMany({ where: { followerId: userId }, select: { followingId: true } });
  const followingIds = following.map((f) => f.followingId);
  if (followingIds.length === 0) return 0;
  return db.follow.count({ where: { followerId: { in: followingIds }, followingId: userId } });
}

export async function sendRequest(senderId: string, receiverId: string): Promise<{ request: FriendRequestDTO; created: boolean }> {
  if (senderId === receiverId) throw new ApiError(400, 'INVALID_ACTION', 'You cannot send a friend request to yourself.');

  const receiver = await prisma.user.findUnique({ where: { id: receiverId } });
  if (!receiver) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');
  if (receiver.accountStatus === 'suspended') throw new ApiError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended.');
  if (receiver.accountStatus === 'deactivated') throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');

  if (await isEitherBlocked(senderId, receiverId)) {
    throw new ApiError(403, 'BLOCKED', 'You cannot send a friend request to this user.');
  }

  const alreadyFollowing = await prisma.follow.findUnique({
    where: { followerId_followingId: { followerId: senderId, followingId: receiverId } },
  });
  if (alreadyFollowing) throw new ApiError(400, 'ALREADY_FOLLOWING', 'You already follow this user.');

  // Friend requests are only for PRIVATE accounts — a public account
  // is followed directly. The frontend already branches on isPrivate,
  // but the API must not let a modified client create an invalid
  // request (and its notification) for a public account.
  if (!receiver.isPrivate) {
    throw new ApiError(400, 'INVALID_ACTION', 'This account is public. You can follow them directly.');
  }

  const existing = await prisma.friendRequest.findUnique({
    where: { senderId_receiverId: { senderId, receiverId } },
    include: { sender: { select: userSelect }, receiver: { select: userSelect } },
  });

  // A pending request is idempotent: sending again returns the same row.
  if (existing && existing.status === 'pending') {
    return { request: toDTO(existing), created: false };
  }

  // A declined/cancelled (or accepted-but-unfollowed) request is
  // re-opened, never duplicated — the (senderId, receiverId) unique
  // pair allows only one row between two people.
  let row: any;
  if (existing) {
    row = await prisma.friendRequest.update({
      where: { id: existing.id },
      data: { status: 'pending', respondedAt: null },
      include: { sender: { select: userSelect }, receiver: { select: userSelect } },
    });
  } else {
    row = await prisma.friendRequest.create({
      data: { senderId, receiverId, status: 'pending' },
      include: { sender: { select: userSelect }, receiver: { select: userSelect } },
    });
  }

  // Notify the receiver: "[Sender Name] sent you a friend request"
  // (owner's exact wording). The push links to /friend-requests.
  await createNotification({ userId: receiverId, actorId: senderId, type: 'friend_request' });

  return { request: toDTO(row), created: true };
}

export async function listIncoming(receiverId: string): Promise<FriendRequestDTO[]> {
  const rows = await prisma.friendRequest.findMany({
    where: { receiverId, status: 'pending', sender: { accountStatus: 'active' } },
    // Newest first by updatedAt (not createdAt): a declined request that
    // is re-sent reads as new, because the re-send is the new event.
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    include: { sender: { select: userSelect }, receiver: { select: userSelect } },
  });
  return rows.map(toDTO);
}

export async function listOutgoing(senderId: string): Promise<FriendRequestDTO[]> {
  const rows = await prisma.friendRequest.findMany({
    where: { senderId, status: 'pending', receiver: { accountStatus: 'active' } },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    include: { sender: { select: userSelect }, receiver: { select: userSelect } },
  });
  return rows.map(toDTO);
}

export async function getPendingRequestCount(userId: string): Promise<number> {
  return prisma.friendRequest.count({
    where: { receiverId: userId, status: 'pending', sender: { accountStatus: 'active' } },
  });
}

async function loadForReceiver(id: string, receiverId: string) {
  const request = await prisma.friendRequest.findUnique({
    where: { id },
    include: { sender: { select: userSelect }, receiver: { select: userSelect } },
  });
  if (!request) throw new ApiError(404, 'REQUEST_NOT_FOUND', 'Friend request not found.');
  if (request.receiverId !== receiverId) throw new ApiError(403, 'FORBIDDEN', 'This request is not for you.');
  return request;
}

export async function acceptRequest(id: string, receiverId: string): Promise<FriendRequestDTO> {
  const request = await loadForReceiver(id, receiverId);
  if (request.status !== 'pending') throw new ApiError(400, 'REQUEST_NOT_PENDING', 'This friend request is no longer pending.');

  const senderId = request.senderId;

  const updated = await prisma.$transaction(async (tx) => {
    // Serialize the friend-limit check for the two users involved:
    // lock both user rows BEFORE counting, one at a time in ascending
    // id order (via the shared helper — the same lock toggleFollow
    // takes). A transaction alone does not serialize the count —
    // without the lock, two concurrent accepts could both read 4,999,
    // both pass the check and both insert, pushing a user over the
    // 5,000 cap. Locking one row at a time in a fixed order avoids
    // deadlock between two transactions that lock the same pair of
    // users; it is not a guarantee against every conceivable deadlock
    // involving other tables. Any operation that could change either
    // user's friend count must take the lock on that user's row
    // first, so such operations run one at a time per user while
    // unrelated pairs proceed in parallel.
    await lockUserRowsForFriendCheck(tx, [senderId, receiverId]);

    // Mutual friends are capped at 5,000 (same rule as toggleFollow).
    // The count runs INSIDE the transaction, on the transaction client,
    // after the row locks above — the check and the follow writes are
    // one atomic, serialized unit now.
    const [myFriends, theirFriends] = await Promise.all([
      getFriendCount(receiverId, tx),
      getFriendCount(senderId, tx),
    ]);
    if (myFriends >= FRIEND_LIMIT || theirFriends >= FRIEND_LIMIT) {
      throw new ApiError(403, 'FRIEND_LIMIT_REACHED', 'Friend limit of 5,000 reached.');
    }
    // Conditional transition: the row must STILL be pending at the
    // moment of the update. The status was checked before the
    // transaction, but a concurrent accept/decline/cancel could have
    // changed it since — if zero rows match, the request is no longer
    // pending and the whole transaction aborts, so no follows are
    // created and no acceptance notification is sent.
    const transition = await tx.friendRequest.updateMany({
      where: { id, receiverId, status: 'pending' },
      data: { status: 'accepted', respondedAt: new Date() },
    });
    if (transition.count !== 1) {
      throw new ApiError(400, 'REQUEST_NOT_PENDING', 'This friend request is no longer pending.');
    }
    // Facebook-style, mutual: BOTH follows are created, idempotently
    // (upsert — no duplicate follows if one direction already exists).
    await tx.follow.upsert({
      where: { followerId_followingId: { followerId: senderId, followingId: receiverId } },
      update: {},
      create: { followerId: senderId, followingId: receiverId },
    });
    await tx.follow.upsert({
      where: { followerId_followingId: { followerId: receiverId, followingId: senderId } },
      update: {},
      create: { followerId: receiverId, followingId: senderId },
    });
    const row = await tx.friendRequest.findUnique({
      where: { id },
      include: { sender: { select: userSelect }, receiver: { select: userSelect } },
    });
    if (!row) throw new ApiError(404, 'REQUEST_NOT_FOUND', 'Friend request not found.');
    return row;
  });

  // Fire-and-forget: follower milestone achievements for both sides
  // (same side-effect as toggleFollow).
  checkFollowerMilestones(receiverId).catch(() => {});
  checkFollowerMilestones(senderId).catch(() => {});

  // Notify the sender: "[Receiver Name] accepted your friend request",
  // linking to the receiver's profile.
  await createNotification({ userId: senderId, actorId: receiverId, type: 'friend_request_accepted' });

  return toDTO(updated);
}

export async function declineRequest(id: string, receiverId: string): Promise<FriendRequestDTO> {
  const request = await loadForReceiver(id, receiverId);
  if (request.status !== 'pending') throw new ApiError(400, 'REQUEST_NOT_PENDING', 'This friend request is no longer pending.');
  // Conditional transition inside a transaction (same race as accept):
  // a concurrent accept could have changed the status after the check
  // above. Only a row that is STILL pending is declined; otherwise
  // the transaction aborts with REQUEST_NOT_PENDING.
  const updated = await prisma.$transaction(async (tx) => {
    const transition = await tx.friendRequest.updateMany({
      where: { id, receiverId, status: 'pending' },
      data: { status: 'declined', respondedAt: new Date() },
    });
    if (transition.count !== 1) {
      throw new ApiError(400, 'REQUEST_NOT_PENDING', 'This friend request is no longer pending.');
    }
    const row = await tx.friendRequest.findUnique({
      where: { id },
      include: { sender: { select: userSelect }, receiver: { select: userSelect } },
    });
    if (!row) throw new ApiError(404, 'REQUEST_NOT_FOUND', 'Friend request not found.');
    return row;
  });
  // No notification on decline — kept quiet, like Facebook.
  return toDTO(updated);
}

export async function cancelRequest(id: string, senderId: string): Promise<FriendRequestDTO> {
  const request = await prisma.friendRequest.findUnique({
    where: { id },
    include: { sender: { select: userSelect }, receiver: { select: userSelect } },
  });
  if (!request) throw new ApiError(404, 'REQUEST_NOT_FOUND', 'Friend request not found.');
  if (request.senderId !== senderId) throw new ApiError(403, 'FORBIDDEN', 'Only the sender can cancel this request.');
  if (request.status !== 'pending') throw new ApiError(400, 'REQUEST_NOT_PENDING', 'This friend request is no longer pending.');
  // Conditional transition inside a transaction (same race as accept):
  // a concurrent accept/decline could have changed the status after
  // the check above. Only a row that is STILL pending is cancelled.
  const updated = await prisma.$transaction(async (tx) => {
    const transition = await tx.friendRequest.updateMany({
      where: { id, senderId, status: 'pending' },
      data: { status: 'cancelled', respondedAt: new Date() },
    });
    if (transition.count !== 1) {
      throw new ApiError(400, 'REQUEST_NOT_PENDING', 'This friend request is no longer pending.');
    }
    const row = await tx.friendRequest.findUnique({
      where: { id },
      include: { sender: { select: userSelect }, receiver: { select: userSelect } },
    });
    if (!row) throw new ApiError(404, 'REQUEST_NOT_FOUND', 'Friend request not found.');
    return row;
  });
  return toDTO(updated);
}
