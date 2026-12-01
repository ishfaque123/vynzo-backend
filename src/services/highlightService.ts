import { prisma } from '../config/prisma';
import { ApiError } from '../middleware/errorHandler';
import { getFriendStatus } from './followService';

function toHighlightDTO(h: any) {
  // If no cover was stored, serve the current first item instead of a
  // blank cover. A stored (but dead) cover is handled client-side by
  // falling back to the first item, then to a placeholder — never by
  // deleting the highlight.
  const firstItemUrl = (h.items || []).find((i: any) => i?.mediaUrl)?.mediaUrl;
  return {
    id: h.id,
    title: h.title,
    coverUrl: h.coverUrl || firstItemUrl || null,
    createdAt: h.createdAt,
    itemCount: h._count?.items ?? h.items?.length ?? 0,
    items: (h.items || []).map((i: any) => ({
      id: i.id,
      mediaUrl: i.mediaUrl,
      mediaType: i.mediaType,
      createdAt: i.createdAt,
    })),
  };
}

export async function getUserHighlights(username: string, currentUserId?: string | null) {
  const user = await prisma.user.findUnique({ where: { username } });
  if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');
  // Public preview (2026-12-01): same account-state rule as the profile
  // endpoint — a suspended author's highlights are served to nobody, and
  // a deactivated account reads as deleted.
  if (user.accountStatus === 'suspended') throw new ApiError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended.');
  if (user.accountStatus === 'deactivated') throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');
  // Highlights are the author's stories: a private author shares them
  // only with the owner and followers. A guest is never a follower, so
  // a private author's highlights are empty for guests (same rule as
  // their posts and reels).
  if (user.isPrivate && currentUserId !== user.id) {
    const friendStatus = await getFriendStatus(currentUserId ?? undefined, user.id);
    if (friendStatus !== 'following' && friendStatus !== 'friends') return [];
  }
  const highlights = await prisma.highlight.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: 'asc' },
    include: { items: { orderBy: { createdAt: 'asc' } }, _count: { select: { items: true } } },
  });
  return highlights.map(toHighlightDTO);
}

export async function createHighlight(userId: string, title: string, statusIds: string[]) {
  if (!title.trim()) throw new ApiError(400, 'TITLE_REQUIRED', 'Title is required.');
  // Only allow adding own non-expired statuses
  const statuses = await prisma.status.findMany({
    where: { id: { in: statusIds }, userId, expiresAt: { gt: new Date() } },
  });
  if (statuses.length === 0) throw new ApiError(400, 'NO_STATUSES', 'No valid statuses to add.');
  const firstWithMedia = statuses.find((s) => s.mediaUrl);
  const highlight = await prisma.highlight.create({
    data: {
      userId,
      title: title.trim().slice(0, 30),
      coverUrl: firstWithMedia?.mediaUrl || null,
      items: {
        create: statuses.map((s) => ({ mediaUrl: s.mediaUrl || '', mediaType: s.mediaType })),
      },
    },
    include: { items: { orderBy: { createdAt: 'asc' } }, _count: { select: { items: true } } },
  });
  return toHighlightDTO(highlight);
}

export async function deleteHighlight(userId: string, highlightId: string) {
  const highlight = await prisma.highlight.findUnique({ where: { id: highlightId } });
  if (!highlight) throw new ApiError(404, 'HIGHLIGHT_NOT_FOUND', 'Highlight not found.');
  if (highlight.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'Not your highlight.');
  await prisma.highlight.delete({ where: { id: highlightId } });
  return { deleted: true };
}

export async function addToHighlight(userId: string, highlightId: string, statusIds: string[]) {
  const highlight = await prisma.highlight.findUnique({ where: { id: highlightId } });
  if (!highlight) throw new ApiError(404, 'HIGHLIGHT_NOT_FOUND', 'Highlight not found.');
  if (highlight.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'Not your highlight.');
  const statuses = await prisma.status.findMany({
    where: { id: { in: statusIds }, userId, expiresAt: { gt: new Date() } },
  });
  if (statuses.length === 0) throw new ApiError(400, 'NO_STATUSES', 'No valid statuses to add.');
  await prisma.highlightItem.createMany({
    data: statuses.map((s) => ({ highlightId, mediaUrl: s.mediaUrl || '', mediaType: s.mediaType })),
  });
  const updated = await prisma.highlight.findUnique({
    where: { id: highlightId },
    include: { items: { orderBy: { createdAt: 'asc' } }, _count: { select: { items: true } } },
  });
  return toHighlightDTO(updated);
}

export async function removeFromHighlight(userId: string, highlightId: string, itemId: string) {
  const highlight = await prisma.highlight.findUnique({ where: { id: highlightId } });
  if (!highlight) throw new ApiError(404, 'HIGHLIGHT_NOT_FOUND', 'Highlight not found.');
  if (highlight.userId !== userId) throw new ApiError(403, 'FORBIDDEN', 'Not your highlight.');
  await prisma.highlightItem.deleteMany({ where: { id: itemId, highlightId } });
  return { removed: true };
}
