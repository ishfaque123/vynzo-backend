import { Request, Response, NextFunction } from 'express';
import { sendSuccess } from '../utils/ApiResponse';
import {
  createPost, getFeed, deletePost, sharePost, getPostById, getPostsByUsername,
  updatePost, reportPost, hidePost, togglePinPost, getContentMix,
  togglePostFavorite, getMyFavoritePosts, getMyDailyPostStatus,
} from '../services/postService';
import { setReaction } from '../services/likeService';
import { recordPostView, getPostAnalysis } from '../services/postAnalyticsService';
import { uploadToR2, uploadBufferToKey } from '../config/r2';
import { compressImageBuffer, compressPostThumbBuffer, thumbKeyForUrl, compressPostMediumBuffer, mediumKeyForUrl } from '../services/imageCompressService';
import { env } from '../config/env';
import { z } from 'zod';
import { ApiError } from '../middleware/errorHandler';
import { REPORT_DETAILS_REQUIRED_MESSAGE } from '../services/moderationService';
import { resolveViewerCountry } from '../utils/viewerCountry';

const createPostSchema = z.object({
  content: z.string().max(200, 'Post description must be 200 characters or less.').optional().default(''),
  visibility: z.enum(['public', 'private']).optional(),
  taggedUserIds: z.string().optional(),
  commentAudience: z.enum(['everyone', 'followers', 'only_me']).optional(),
  backgroundStyle: z.enum(['sunset', 'ocean', 'violet', 'mint', 'peach', 'night', 'rose', 'sky']).optional(),
  location: z.string().max(200).optional(),
});

export async function createPostHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { content, visibility, taggedUserIds, commentAudience, backgroundStyle, location } = createPostSchema.parse(req.body);
    if (backgroundStyle && req.file) throw new ApiError(400, 'POST_BACKGROUND_WITH_IMAGE', 'Text post backgrounds cannot be used with a photo.');
    // Daily limit pre-check (owner order 2026-11-30): reject before the
    // photo is compressed and uploaded to R2, so a blocked user burns no
    // storage or upload time. The service re-checks inside the create
    // transaction, which is the authoritative enforcement.
    const postStatus = await getMyDailyPostStatus(req.user!.id, req.get('x-timezone'));
    if (postStatus.remaining <= 0) throw new ApiError(429, 'DAILY_LIMIT_REACHED', `You can only post ${env.postDailyLimit} post${env.postDailyLimit === 1 ? '' : 's'} per day. Try again later.`);
    let imageUrl: string | undefined;
    let imageDimensions: { width: number; height: number } | null = null;
    if (req.file) {
      const postImg = await compressImageBuffer(req.file.buffer, req.file.mimetype);
      imageUrl = await uploadToR2(postImg.buffer, postImg.mimeType, 'posts');
      // Dimensions of the stored photo (2026-11-30, Facebook-style
      // dynamic box): the feed sizes the photo box from these before
      // the image loads. Null when the probe failed — the post is
      // still created and the feed falls back to the 4:3 box.
      if (postImg.width && postImg.height) imageDimensions = { width: postImg.width, height: postImg.height };
      // Best-effort ~320px thumb (posts/<uuid>-thumb.jpg) for blur-up
      // loading (FB/Instagram style). Never fails the post itself.
      try {
        const thumb = await compressPostThumbBuffer(req.file.buffer, req.file.mimetype);
        const thumbKey = thumb ? thumbKeyForUrl(imageUrl, env.r2PublicUrl) : null;
        if (thumb && thumbKey) await uploadBufferToKey(thumb, thumbKey, 'image/jpeg');
      } catch (err) {
        console.error('[post] thumbnail upload failed, keeping full photo only', err);
      }
      // Best-effort ~720px medium (posts/<uuid>-medium.jpg) so the feed
      // can load a sharp-but-light copy instead of the full photo.
      // Never fails the post itself.
      try {
        const medium = await compressPostMediumBuffer(req.file.buffer, req.file.mimetype);
        const mediumKey = medium ? mediumKeyForUrl(imageUrl, env.r2PublicUrl) : null;
        if (medium && mediumKey) await uploadBufferToKey(medium, mediumKey, 'image/jpeg');
      } catch (err) {
        console.error('[post] medium upload failed, keeping full photo only', err);
      }
    }
    if (!content.trim() && !imageUrl) throw new ApiError(400, 'POST_CONTENT_REQUIRED', 'Post must contain text or an image.');
    let tagIds: string[] = [];
    if (taggedUserIds) {
      try {
        tagIds = z.array(z.string().min(1).max(64)).parse(JSON.parse(taggedUserIds));
      } catch {
        throw new ApiError(400, 'INVALID_TAG_IDS', 'Tagged users must be a JSON array of user IDs.');
      }
    }
    const post = await createPost(req.user!.id, content.trim(), imageUrl, visibility || 'public', tagIds, commentAudience || 'everyone', backgroundStyle, location, { imageDimensions, clientTimezone: req.get('x-timezone') });
    sendSuccess(res, { post }, 201);
  } catch (err) { next(err); }
}

export async function getMyPostStatusHandler(req: Request, res: Response, next: NextFunction) {
  try { sendSuccess(res, await getMyDailyPostStatus(req.user!.id, req.get('x-timezone'))); } catch (err) { next(err); }
}

export async function getFeedHandler(req: Request, res: Response, next: NextFunction) {
  try {
    // FB-style small batches (was 20, then 10): user-ordered 2026-10-20 —
    // total first-screen cards (posts + injected reels) should be ~10, so
    // posts batch is 5 and the frontend paginates with offset on scroll.
    const limit = 5;
    const rawOffset = parseInt(String(req.query.offset ?? '0'), 10);
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
    // SEEN ROTATION (2026-12-14): the client sends shown-post ids
    // (?exclude=id,id) — guest localStorage ids, plus the SSR/snapshot
    // page currently on screen for both guest and signed-in reloads
    // (snapshot posts below the fold have no recorded view yet, so the
    // server seen set alone returned the identical settled page).
    // Capped + charset-checked: ids are only ever compared against
    // post ids in memory, and only affect the caller's own feed.
    const guestSeenIds = typeof req.query.exclude === 'string'
      ? req.query.exclude.split(',').filter((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id)).slice(0, 200)
      : [];
    // Personalised per viewer (login country, seen rules, boosts):
    // never let a CDN/proxy cache it and serve one viewer's (or one
    // country's) feed to another. Same rule as the reels feed.
    res.set('Cache-Control', 'private, no-store');
    const { posts, hasMore } = await getFeed(req.user?.id, limit, offset, guestSeenIds, resolveViewerCountry(req));
    sendSuccess(res, { posts, hasMore, nextOffset: offset + posts.length });
  } catch (err) { next(err); }
}

export async function getContentMixHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await getContentMix(req.user!.id);
    sendSuccess(res, data);
  } catch (err) { next(err); }
}

export async function getPostHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const post = await getPostById(req.params.id, req.user?.id);
    sendSuccess(res, { post });
  } catch (err) { next(err); }
}

export async function getUserPostsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const posts = await getPostsByUsername(req.params.username, req.user?.id);
    sendSuccess(res, { posts });
  } catch (err) { next(err); }
}

const updatePostSchema = z.object({
  content: z.string().min(1).max(200, 'Post description must be 200 characters or less.').optional(),
  commentAudience: z.enum(['everyone', 'followers', 'only_me']).optional(),
});

export async function updatePostHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const data = updatePostSchema.parse(req.body);
    const post = await updatePost(req.user!.id, req.params.id, data);
    sendSuccess(res, { post });
  } catch (err) { next(err); }
}

export async function deletePostHandler(req: Request, res: Response, next: NextFunction) {
  try {
    await deletePost(req.user!.id, req.params.id);
    sendSuccess(res, { deleted: true });
  } catch (err) { next(err); }
}

export async function togglePinPostHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const post = await togglePinPost(req.user!.id, req.params.id);
    sendSuccess(res, { post });
  } catch (err) { next(err); }
}

const reactionSchema = z.object({
  type: z.enum(['like', 'love', 'haha', 'wow', 'sad', 'angry']),
});

export async function setReactionHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { type } = reactionSchema.parse(req.body);
    const result = await setReaction(req.user!.id, req.params.id, type);
    sendSuccess(res, result);
  } catch (err) { next(err); }
}

const sharePostSchema = z.object({ content: z.string().max(200, 'Post description must be 200 characters or less.').optional().default('') });

export async function sharePostHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { content } = sharePostSchema.parse(req.body);
    const post = await sharePost(req.user!.id, req.params.id, content);
    sendSuccess(res, { post }, 201);
  } catch (err) { next(err); }
}

const reportPostSchema = z.object({
  reason: z.enum(['spam', 'harassment', 'hate_speech', 'violence', 'nudity', 'misinformation', 'other']).default('other'),
  details: z.string().max(500).optional(),
}).superRefine((data, ctx) => {
  if (data.reason === 'other' && !data.details?.trim()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['details'], message: REPORT_DETAILS_REQUIRED_MESSAGE });
  }
});

export async function reportPostHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { reason, details } = reportPostSchema.parse(req.body ?? {});
    const result = await reportPost(req.user!.id, req.params.id, reason, details);
    sendSuccess(res, result);
  } catch (err) { next(err); }
}

export async function hidePostHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await hidePost(req.user!.id, req.params.id);
    sendSuccess(res, result);
  } catch (err) { next(err); }
}

export async function recordPostViewHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const watchSec = Number(req.body?.watchSec) || 0;
    sendSuccess(res, await recordPostView(req.user!.id, req.params.id, watchSec));
  } catch (err) { next(err); }
}

export async function togglePostFavoriteHandler(req: Request, res: Response, next: NextFunction) { try { sendSuccess(res, await togglePostFavorite(req.user!.id, req.params.id)); } catch (err) { next(err); } }
export async function getMyFavoritePostsHandler(req: Request, res: Response, next: NextFunction) { try { sendSuccess(res, { posts: await getMyFavoritePosts(req.user!.id) }); } catch (err) { next(err); } }

export async function getPostAnalysisHandler(req: Request, res: Response, next: NextFunction) {
  try { sendSuccess(res, await getPostAnalysis(req.user!.id, req.params.id)); } catch (err) { next(err); }
}
