import { Server as IOServer, Socket } from 'socket.io';
import { Server as HttpServer } from 'http';
import { verifyToken } from '../utils/jwt';
import { prisma } from '../config/prisma';
import { env } from '../config/env';
import { isEitherBlocked } from '../services/blockService';
import { deleteMessageForMe, deleteMessageForEveryone } from '../services/messageService';
import { sendPushToUser } from '../services/pushService';
import { ensureRestrictColumn, moderateChatMessage } from '../services/moderationService';

interface AuthedSocket extends Socket {
  userId?: string;
  accountSessionId?: string;
}

// Phone push for a new chat message. Never includes the message text.
export async function pushNewMessage(
  message: { conversationId: string; mediaType: string | null; sender?: { displayName?: string | null; username?: string | null; profilePictureUrl?: string | null } | null },
  recipient: { userId: string; lastReadAt: Date | null },
  senderId: string
) {
  // The recipient is looking at this conversation right now: the message
  // is already arriving live over the socket, so a phone push on top of
  // it would only buzz them for something already on their screen.
  if (isUserViewingConversation(recipient.userId, message.conversationId)) return;
  const unread = await prisma.message.count({
    where: { conversationId: message.conversationId, senderId, createdAt: { gt: recipient.lastReadAt ?? new Date(0) } },
  });
  const senderName = message.sender?.displayName || message.sender?.username || 'Someone';
  let body = 'New message';
  if (unread > 1) body = `${unread} new messages`;
  else if (message.mediaType === 'image') body = 'Sent you a photo';
  else if (message.mediaType === 'voice') body = 'Sent you a voice message';
  await sendPushToUser(recipient.userId, {
    ttlSeconds: 86400,
    title: senderName,
    body,
    url: `/messages/${message.conversationId}`,
    tag: `chat:${message.conversationId}`,
    avatarUrl: message.sender?.profilePictureUrl ?? undefined,
    type: 'message',
    conversationId: message.conversationId,
  });
}

const onlineUsers = new Map<string, Set<string>>();

// The conversation each connected socket is currently viewing, if any.
// The chat page emits conversation:join when it opens and
// conversation:leave when it closes, so this tracks live viewing rather
// than mere connection — every socket joins every conversation room at
// connect time, which says nothing about what is on the user's screen.
const viewingBySocket = new Map<string, string>();

/** True while any of the user's connected sockets is viewing this conversation. */
export function isUserViewingConversation(userId: string, conversationId: string): boolean {
  const sockets = onlineUsers.get(userId);
  if (!sockets) return false;
  for (const socketId of sockets) {
    if (viewingBySocket.get(socketId) === conversationId) return true;
  }
  return false;
}

// REST handlers (notification quick reply) need to emit into chat rooms too.
// Stored at init; null until initSocketServer runs (server startup).
let ioInstance: IOServer | null = null;

/** Best-effort emit into a conversation room (no-op if socket not started). */
export function emitToConversation(conversationId: string, event: string, payload: unknown) {
  ioInstance?.to(`conversation:${conversationId}`).emit(event, payload);
}

// Simple per-socket rate limiter for high-frequency events.
const socketRateLimits = new Map<string, number[]>();
function checkSocketRateLimit(socketId: string, event: string, max: number, windowMs: number): boolean {
  const key = `${socketId}:${event}`;
  const now = Date.now();
  let times = socketRateLimits.get(key);
  if (!times) {
    times = [];
    socketRateLimits.set(key, times);
  }
  while (times.length && now - times[0] > windowMs) times.shift();
  if (times.length >= max) return false;
  times.push(now);
  return true;
}
function clearSocketRateLimits(socketId: string) {
  for (const key of socketRateLimits.keys()) {
    if (key.startsWith(`${socketId}:`)) socketRateLimits.delete(key);
  }
}

export function isUserOnline(userId: string): boolean {
  return onlineUsers.has(userId);
}

function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  const match = header
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : undefined;
}

async function isParticipant(conversationId: string, userId: string): Promise<boolean> {
  const row = await prisma.conversationParticipant.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
  });
  return !!row;
}

export function initSocketServer(httpServer: HttpServer) {
  const io = new IOServer(httpServer, {
    cors: { origin: env.frontendUrl, credentials: true },
  });
  ioInstance = io;

  io.use(async (socket: AuthedSocket, next) => {
    try {
      const token = parseCookie(socket.handshake.headers.cookie, 'vynzo_auth_token') || parseCookie(socket.handshake.headers.cookie, 'vynzo_token');
      if (!token) return next(new Error('NOT_AUTHENTICATED'));

      const payload = verifyToken(token);
      if (payload.isImpersonation) return next(new Error('READ_ONLY_VIEW'));
      const user = await prisma.user.findUnique({ where: { id: payload.userId } });
      if (!user || user.accountStatus !== 'active') return next(new Error('NOT_AUTHENTICATED'));

      if (payload.accountSessionId) {
        const session = await prisma.accountSession.findUnique({ where: { id: payload.accountSessionId } });
        if (!session || session.userId !== user.id) return next(new Error('SESSION_REVOKED'));
      }

      socket.userId = user.id;
      socket.accountSessionId = payload.accountSessionId;
      next();
    } catch {
      next(new Error('NOT_AUTHENTICATED'));
    }
  });

  io.on('connection', async (socket: AuthedSocket) => {
    const userId = socket.userId as string;

    if (!onlineUsers.has(userId)) onlineUsers.set(userId, new Set());
    onlineUsers.get(userId)!.add(socket.id);

    socket.join(`user:${userId}`);

    const participants = await prisma.conversationParticipant.findMany({
      where: { userId },
      select: { conversationId: true },
    });
    const conversationIds = participants.map((p) => p.conversationId);
    conversationIds.forEach((id) => socket.join(`conversation:${id}`));

    // Online status setting: a user who turned it off never broadcasts
    // presence — no "online" on connect and no "offline / last seen" on
    // disconnect. (Delivered watermarks below are a separate mechanism
    // and keep working either way.)
    const presenceRow = await prisma.user.findUnique({
      where: { id: userId },
      select: { showOnlineStatus: true },
    });
    const presenceHidden = presenceRow?.showOnlineStatus === false;

    if (onlineUsers.get(userId)!.size === 1) {
      if (!presenceHidden) {
        conversationIds.forEach((id) => {
          socket.to(`conversation:${id}`).emit('presence:online', { userId });
        });
      }

      const deliveredAt = new Date();
      await prisma.conversationParticipant.updateMany({
        where: { conversationId: { in: conversationIds }, userId },
        data: { lastDeliveredAt: deliveredAt },
      });
      conversationIds.forEach((id) => {
        socket.to(`conversation:${id}`).emit('conversation:delivered', { conversationId: id, userId, deliveredAt });
      });
    }

    socket.on('message:send', async ({ conversationId, content, mediaUrl, mediaType, voiceDuration, replyToId, isForwarded }: {
      conversationId: string;
      content: string;
      mediaUrl?: string;
      mediaType?: 'image' | 'voice';
      voiceDuration?: number;
      replyToId?: string;
      isForwarded?: boolean;
    }, ack?: (res: { success: boolean; data?: unknown; error?: string; delivered?: boolean; restrictedUntil?: string }) => void) => {
      try {
        if (!checkSocketRateLimit(socket.id, 'message:send', 20, 10000)) {
          if (ack) ack({ success: false, error: 'RATE_LIMITED' });
          return;
        }
        // Link-spam protection: repeated link sharing temporarily restricts messaging.
        await ensureRestrictColumn();
        const meRow = await prisma.user.findUnique({ where: { id: userId }, select: { messageRestrictedUntil: true, accountStatus: true } });
        if (meRow?.accountStatus !== 'active') {
          if (ack) ack({ success: false, error: 'ACCOUNT_SUSPENDED' });
          return;
        }
        if (meRow?.messageRestrictedUntil && meRow.messageRestrictedUntil > new Date()) {
          if (ack) ack({ success: false, error: 'MESSAGING_RESTRICTED', restrictedUntil: meRow.messageRestrictedUntil.toISOString() });
          return;
        }
        const trimmed = (content || '').trim();
        if (!trimmed && !mediaUrl) {
          if (ack) ack({ success: false, error: 'EMPTY_MESSAGE' });
          return;
        }
        if (!conversationId) {
          if (ack) ack({ success: false, error: 'MISSING_CONVERSATION' });
          return;
        }

        if (mediaUrl) {
          const allowedPrefix = `${env.r2PublicUrl}/chat-media/`;
          if (!mediaUrl.startsWith(allowedPrefix)) {
            if (ack) ack({ success: false, error: 'INVALID_MEDIA_URL' });
            return;
          }
        }

        const isParticipantRow = await prisma.conversationParticipant.findUnique({
          where: { conversationId_userId: { conversationId, userId } },
        });
        if (!isParticipantRow) {
          if (ack) ack({ success: false, error: 'NOT_A_PARTICIPANT' });
          return;
        }
        // The recipient of an unaccepted message request cannot reply
        // until they accept it. (The sender's side is always accepted,
        // so their messages into the request are unaffected.)
        if (isParticipantRow.requestStatus === 'pending') {
          if (ack) ack({ success: false, error: 'REQUEST_NOT_ACCEPTED' });
          return;
        }

        const otherParticipant = await prisma.conversationParticipant.findFirst({
          where: { conversationId, userId: { not: userId } },
        });
        if (otherParticipant) {
          const blocked = await isEitherBlocked(userId, otherParticipant.userId);
          if (blocked) {
            if (ack) ack({ success: false, error: 'BLOCKED' });
            return;
          }

          const target = await prisma.user.findUnique({
            where: { id: otherParticipant.userId },
            select: { messagePermission: true },
          });
          if (target?.messagePermission === 'none') {
            if (ack) ack({ success: false, error: 'MESSAGES_DISABLED' });
            return;
          }
          if (target?.messagePermission === 'followers') {
            const isFollower = await prisma.follow.findUnique({
              where: { followerId_followingId: { followerId: userId, followingId: otherParticipant.userId } },
            });
            if (!isFollower) {
              if (ack) ack({ success: false, error: 'MESSAGES_RESTRICTED' });
              return;
            }
          }
        }

        if (replyToId) {
          const parent = await prisma.message.findFirst({ where: { id: replyToId, conversationId, hiddenFor: { none: { userId } } } });
          if (!parent) {
            if (ack) ack({ success: false, error: 'INVALID_REPLY_TARGET' });
            return;
          }
        }

        // Disappearing messages: if the conversation has a timer, set expiry.
        const conv = await prisma.conversation.findUnique({
          where: { id: conversationId },
          select: { disappearingDuration: true },
        });
        const expiresAt = conv?.disappearingDuration
          ? new Date(Date.now() + conv.disappearingDuration * 1000)
          : null;

        // Count links the sender shared in the last 10 minutes.
        // Frianzo's own links are NEVER spam — only external links count.
        const URL_RE = /https?:\/\/[^\s]+|www\.[^\s]+/gi;
        // Frianzo's own links are NEVER spam: frianzo.online (site + user
        // post/reel links) and the official Play Store app link.
        const OWN_DOMAINS = ['frianzo.online', 'www.frianzo.online'];
        const OWN_APP_LINK = 'play.google.com/store/apps/details?id=com.frianzo.app';
        const isOwnLink = (url: string) => {
          const lower = url.toLowerCase();
          return OWN_DOMAINS.some((d) => lower.includes(d)) || lower.includes(OWN_APP_LINK);
        };
        const externalLinksIn = (text: string) => {
          const all = (text || '').match(URL_RE) || [];
          return all.filter((l) => !isOwnLink(l));
        };
        if (externalLinksIn(trimmed).length > 0) {
          const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000);
          const recent = await prisma.message.findMany({
            where: { senderId: userId, createdAt: { gte: tenMinAgo } },
            select: { content: true },
            take: 50,
            orderBy: { createdAt: 'desc' },
          });
          let linkCount = 0;
          const seenLinks = new Map<string, number>();
          for (const m of recent) {
            const links = externalLinksIn(m.content || '');
            for (const l of links) {
              linkCount++;
              const key = l.toLowerCase().replace(/\/$/, '');
              seenLinks.set(key, (seenLinks.get(key) || 0) + 1);
            }
          }
          const sameLinkMax = Math.max(0, ...seenLinks.values());
          // 5+ link messages in 10 min, or the same link 3+ times -> 1-hour messaging restriction
          if (linkCount >= 4 || sameLinkMax >= 2) {
            const until = new Date(Date.now() + 60 * 60 * 1000);
            await prisma.user.update({ where: { id: userId }, data: { messageRestrictedUntil: until } });
            console.log(`[spam] restricted messaging for ${userId} until ${until.toISOString()} (linkCount=${linkCount}, sameLinkMax=${sameLinkMax})`);
            if (ack) ack({ success: false, error: 'LINK_SPAM_RESTRICTED', restrictedUntil: until.toISOString() });
            return;
          }
        }

        const message = await prisma.message.create({
          data: {
            conversationId,
            senderId: userId,
            content: trimmed,
            mediaUrl: mediaUrl || null,
            mediaType: mediaUrl ? mediaType || 'image' : null,
            voiceDuration: mediaType === 'voice' ? voiceDuration || null : null,
            replyToId: replyToId || null,
            isForwarded: isForwarded === true,
            expiresAt,
          },
          include: {
            sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
            replyTo: { include: { sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } } },
            reactions: { select: { userId: true, emoji: true } },
          },
        });

        // Background abuse check on text content (delayed action handled inside)
        if (message.content?.trim()) {
          setImmediate(() => { moderateChatMessage(message.id).catch((err) => console.error('[moderation] background chat check failed', err)); });
        }

        await prisma.conversation.update({ where: { id: conversationId }, data: { updatedAt: new Date() } });
        // Rooms are joined at connection time, so a conversation created
        // AFTER either side connected sits in no room at all and the live
        // emit below would reach nobody (first-time chats looked dead until
        // an app restart). Pull both users' currently connected sockets
        // into the room first — this heals new conversations for clients
        // that are already connected, no client update needed.
        socket.join(`conversation:${conversationId}`);
        io.in(`user:${userId}`).socketsJoin(`conversation:${conversationId}`);
        if (otherParticipant) {
          io.in(`user:${otherParticipant.userId}`).socketsJoin(`conversation:${conversationId}`);
        }
        io.to(`conversation:${conversationId}`).emit('message:new', message);

        let delivered = false;
        if (otherParticipant && isUserOnline(otherParticipant.userId)) {
          await prisma.conversationParticipant.update({ where: { id: otherParticipant.id }, data: { lastDeliveredAt: new Date() } });
          delivered = true;
        }

        if (otherParticipant) {
          pushNewMessage(message, otherParticipant, userId).catch((err) => console.error('[push] chat push failed', err));
        }

        if (ack) ack({ success: true, data: message, delivered });
      } catch {
        if (ack) ack({ success: false, error: 'SEND_FAILED' });
      }
    });

    socket.on('message:edit', async ({ messageId, content }: { messageId: string; content: string }, ack?: (res: { success: boolean; data?: unknown; error?: string }) => void) => {
      try {
        const message = await prisma.message.findUnique({ where: { id: messageId } });
        if (!message || message.senderId !== userId || message.deletedAt) { if (ack) ack({ success: false, error: 'EDIT_FORBIDDEN' }); return; }
        if (!(await isParticipant(message.conversationId, userId))) { if (ack) ack({ success: false, error: 'NOT_A_PARTICIPANT' }); return; }
        const value = (content || '').trim();
        if (!value) { if (ack) ack({ success: false, error: 'EMPTY_MESSAGE' }); return; }
        const updated = await prisma.message.update({
          where: { id: messageId },
          data: { content: value, editedAt: new Date() },
          include: {
            sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
            replyTo: { include: { sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } } },
            reactions: { select: { userId: true, emoji: true } },
          },
        });
        io.to('conversation:' + message.conversationId).emit('message:edited', updated);
        if (ack) ack({ success: true, data: updated });
      } catch { if (ack) ack({ success: false, error: 'EDIT_FAILED' }); }
    });

    socket.on('message:reaction', async ({ messageId, emoji }: { messageId: string; emoji: string }, ack?: (res: { success: boolean; data?: unknown; error?: string }) => void) => {
      try {
        if (!checkSocketRateLimit(socket.id, 'message:reaction', 20, 10000)) {
          if (ack) ack({ success: false, error: 'RATE_LIMITED' });
          return;
        }
        const message = await prisma.message.findUnique({ where: { id: messageId } });
        if (!message || !(await isParticipant(message.conversationId, userId))) { if (ack) ack({ success: false, error: 'NOT_ALLOWED' }); return; }
        const allowed = ['❤️','😂','😮','😢','😡','👍','👎'];
        if (!allowed.includes(emoji)) { if (ack) ack({ success: false, error: 'INVALID_REACTION' }); return; }
        const existing = await prisma.messageReaction.findUnique({ where: { messageId_userId: { messageId, userId } } });
        if (existing && existing.emoji === emoji) await prisma.messageReaction.delete({ where: { id: existing.id } });
        else await prisma.messageReaction.upsert({ where: { messageId_userId: { messageId, userId } }, update: { emoji }, create: { messageId, userId, emoji } });
        const reactions = await prisma.messageReaction.findMany({ where: { messageId }, select: { userId: true, emoji: true } });
        io.to('conversation:' + message.conversationId).emit('message:reaction', { messageId, reactions });
        if (ack) ack({ success: true, data: reactions });
      } catch { if (ack) ack({ success: false, error: 'REACTION_FAILED' }); }
    });

    socket.on('message:pin', async ({ messageId }: { messageId: string }, ack?: (res: { success: boolean; data?: unknown; error?: string }) => void) => {
      try {
        const message = await prisma.message.findUnique({ where: { id: messageId } });
        if (!message || !(await isParticipant(message.conversationId, userId))) { if (ack) ack({ success: false, error: 'NOT_ALLOWED' }); return; }
        const pinnedAt = message.pinnedAt ? null : new Date();
        const updated = await prisma.message.update({ where: { id: messageId }, data: { pinnedAt, pinnedById: pinnedAt ? userId : null } });
        io.to('conversation:' + message.conversationId).emit('message:pinned', { messageId, pinnedAt: updated.pinnedAt, pinnedById: updated.pinnedById });
        if (ack) ack({ success: true, data: updated });
      } catch { if (ack) ack({ success: false, error: 'PIN_FAILED' }); }
    });

    socket.on('message:delete', async ({ messageId, mode }: { messageId: string; mode: 'me' | 'everyone' }, ack?: (res: { success: boolean; error?: string }) => void) => {
      try {
        if (!messageId) {
          if (ack) ack({ success: false, error: 'MISSING_ID' });
          return;
        }
        if (mode === 'everyone') {
          const { conversationId } = await deleteMessageForEveryone(userId, messageId);
          io.to(`conversation:${conversationId}`).emit('message:deleted', { messageId });
        } else {
          await deleteMessageForMe(userId, messageId);
        }
        if (ack) ack({ success: true });
      } catch {
        if (ack) ack({ success: false, error: 'DELETE_FAILED' });
      }
    });

    socket.on('typing:start', async ({ conversationId }: { conversationId: string }) => {
      if (!conversationId) return;
      if (!checkSocketRateLimit(socket.id, 'typing:start', 10, 10000)) return;
      if (!(await isParticipant(conversationId, userId))) return;
      socket.to(`conversation:${conversationId}`).emit('typing:start', { conversationId, userId });
    });

    socket.on('typing:stop', async ({ conversationId }: { conversationId: string }) => {
      if (!conversationId) return;
      if (!(await isParticipant(conversationId, userId))) return;
      socket.to(`conversation:${conversationId}`).emit('typing:stop', { conversationId, userId });
    });

    socket.on('conversation:join', async ({ conversationId }: { conversationId: string }) => {
      if (!conversationId) return;
      if (!(await isParticipant(conversationId, userId))) return;
      socket.join(`conversation:${conversationId}`);
      viewingBySocket.set(socket.id, conversationId);
    });

    socket.on('conversation:leave', ({ conversationId }: { conversationId: string }) => {
      if (!conversationId) return;
      if (viewingBySocket.get(socket.id) === conversationId) viewingBySocket.delete(socket.id);
    });

    socket.on('conversation:read', async ({ conversationId }: { conversationId: string }) => {
      if (!conversationId) return;
      const me = await prisma.conversationParticipant.findUnique({
        where: { conversationId_userId: { conversationId, userId } },
        select: { requestStatus: true },
      });
      if (!me) return;
      // An unaccepted message request is never marked read: opening it
      // must not move the recipient's watermark or tell the sender.
      if (me.requestStatus === 'pending') return;

      const readAt = new Date();
      await prisma.conversationParticipant.updateMany({ where: { conversationId, userId }, data: { lastReadAt: readAt, lastDeliveredAt: readAt } });

      // Read receipts off: the watermark still moves (the reader's own
      // unread counts depend on it) but the read is never broadcast, so
      // the other side's ticks stay at delivered.
      const meUser = await prisma.user.findUnique({
        where: { id: userId },
        select: { readReceiptsEnabled: true },
      });
      if (meUser?.readReceiptsEnabled !== false) {
        socket.to(`conversation:${conversationId}`).emit('conversation:read', { conversationId, userId, readAt });
      }
    });

    socket.on('disconnect', async () => {
      clearSocketRateLimits(socket.id);
      viewingBySocket.delete(socket.id);
      const set = onlineUsers.get(userId);
      if (!set) return;
      set.delete(socket.id);
      if (set.size === 0) {
        onlineUsers.delete(userId);
        await prisma.user.update({ where: { id: userId }, data: { lastActiveAt: new Date() } }).catch(() => {});
        if (!presenceHidden) {
          conversationIds.forEach((id) => {
            socket.to(`conversation:${id}`).emit('presence:offline', { userId, lastActiveAt: new Date() });
          });
        }
      }
    });
  });

  return io;
}
