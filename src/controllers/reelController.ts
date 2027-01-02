import { Request, Response, NextFunction } from 'express';
import { createReadStream } from 'fs';
import { unlink } from 'fs/promises';
import path from 'path';
import { sendSuccess } from '../utils/ApiResponse';
import { ApiError } from '../middleware/errorHandler';
import { createReel, getReelFeed, toggleReelLike, toggleReelFavorite, getMyFavoriteReels, deleteReel, getReelsConfig, getMyDailyReelStatus, addReelComment, getReelComments, toggleReelCommentReaction, deleteReelComment, getReelsByUsername, getReelById, getPublicReelById, getPublicReels } from '../services/reelService';
import { editReelComment } from '../services/reelCommentEditService';
import { reportReelComment } from '../services/reelCommentReportService';
import { reportReel, recordReelView } from '../services/reelAnalyticsService';
import { uploadStreamToR2, deleteFromR2 } from '../config/r2';
import { z } from 'zod';
import { REPORT_DETAILS_REQUIRED_MESSAGE } from '../services/moderationService';
import { env } from '../config/env';
import { createWatermarkedReelDownload } from '../services/reelDownloadService';
import { createTrimmedReel, compressVideoForUpload } from '../services/reelTrimService';
import { extractVideoFrameToR2, getVideoDurationSec } from '../services/videoThumbnailService';
import { detectVideoCategory, REEL_CATEGORIES } from '../services/videoCategoryService';
import { resolveViewerCountry } from '../utils/viewerCountry';

export async function getReelsConfigHandler(req: Request, res: Response, next: NextFunction) { try { sendSuccess(res, await getReelsConfig()); } catch (err) { next(err); } }

// AI auto-detects reel category from video frames (user-ordered 2026-10-16:
// manual category picker removed, AI watches the video instead)
const detectCategorySchema = z.object({
  frames: z.array(z.string().max(500000)).min(1).max(3),
  caption: z.string().max(200, 'Reel description must be 200 characters or less.').optional(),
});
export async function detectCategoryHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { frames, caption } = detectCategorySchema.parse(req.body);
    const category = await detectVideoCategory(frames, caption);
    sendSuccess(res, { category, categories: REEL_CATEGORIES });
  } catch (err) { next(err); }
}
const createReelSchema = z.object({ caption: z.string().max(200, 'Reel description must be 200 characters or less.').optional(), category: z.string().max(50).optional(), durationSec: z.coerce.number().int().positive().optional(), trimStartSec: z.coerce.number().min(0).optional(), trimEndSec: z.coerce.number().positive().optional(), filter: z.enum(['normal', 'warm', 'cool', 'bw', 'vintage', 'vivid', 'beauty']).optional(), textOverlay: z.string().max(100).optional(), textPosition: z.enum(['top', 'middle', 'bottom']).optional(), speed: z.enum(['0.5', '1', '1.5', '2']).optional(), letterbox: z.string().optional(), flip: z.string().optional(), rotate: z.string().optional(), crop: z.enum(['square', 'portrait']).optional() });
export async function createReelHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const files = req.files as { video?: Express.Multer.File[]; cover?: Express.Multer.File[] } | undefined;
    const videoFile = files?.video?.[0];
    const coverFile = files?.cover?.[0];
    if (!videoFile) throw new ApiError(400, 'NO_VIDEO', 'Please select a video to upload.');
    if (coverFile && coverFile.size > 10 * 1024 * 1024) throw new ApiError(400, 'COVER_TOO_LARGE', 'Cover image must be smaller than 10MB.');
    const { caption, category, durationSec: clientDurationSec, trimStartSec = 0, trimEndSec, filter, textOverlay, textPosition, speed, letterbox, flip, rotate, crop } = createReelSchema.parse(req.body);
    const probedDuration = await getVideoDurationSec(videoFile.path);
    const durationSec = Math.round(probedDuration || clientDurationSec || 0);
    if (!durationSec) throw new ApiError(400, 'INVALID_VIDEO', 'Could not read this video. Please choose another video.');
    if (durationSec > env.reelMaxDurationSec) throw new ApiError(400, 'INVALID_DURATION', `Reel duration must be between 1 and ${env.reelMaxDurationSec} seconds.`);
    if (trimEndSec != null && trimEndSec <= trimStartSec) throw new ApiError(400, 'INVALID_TRIM', 'Trim end must be after trim start.');
    if (trimEndSec != null && trimEndSec - trimStartSec < 1) throw new ApiError(400, 'INVALID_TRIM', 'Trimmed reel must be at least 1 second long.');
    // Daily limit pre-check (owner order 2026-11-30): reject before the
    // video is compressed, thumbnailed and uploaded to R2, so a blocked
    // user burns no storage or upload time. The service re-checks inside
    // the create transaction, which is the authoritative enforcement.
    const reelStatus = await getMyDailyReelStatus(req.user!.id, req.get('x-timezone'));
    if (reelStatus.remaining <= 0) throw new ApiError(429, 'DAILY_LIMIT_REACHED', `You can only post ${env.reelDailyLimit} reel${env.reelDailyLimit === 1 ? '' : 's'} per day. Try again later.`);
    const videoFilter = filter && filter !== 'normal' ? filter : undefined;
    const overlayText = typeof textOverlay === 'string' ? textOverlay.trim().slice(0, 100) : '';
    const playbackSpeed = speed && speed !== '1' ? speed : undefined;
    const useLetterbox = letterbox === 'true';
    const useFlip = flip === 'true';
    const rotateDeg = rotate === '90' ? 90 : rotate === '180' ? 180 : rotate === '270' ? 270 : 0;
    const needsProcessing = trimEndSec != null || videoFilter || overlayText || playbackSpeed || useLetterbox || useFlip || rotateDeg !== 0 || crop;
    const tempPath = videoFile.path;
    const coverTempPath = coverFile?.path;
    let videoUrl: string | undefined;
    let thumbnailUrl: string | undefined;
    try {
      if (coverFile && coverTempPath) {
        thumbnailUrl = await uploadStreamToR2(createReadStream(coverTempPath), coverFile.mimetype, 'reel-covers', 'jpg');
      } else {
        // No cover selected: auto-generate thumbnail from a video frame
        // (Instagram/FB pattern). Seek to trimStart so the frame matches
        // the trimmed output.
        try {
          thumbnailUrl = await extractVideoFrameToR2(tempPath, trimStartSec + 0.5, 'reel-covers');
        } catch (err) {
          console.error('[reel] auto thumbnail extraction failed', err);
        }
      }
      if (needsProcessing) {
        const originalUrl = await uploadStreamToR2(createReadStream(tempPath), videoFile.mimetype, 'reels', path.extname(videoFile.originalname).slice(1).toLowerCase() || 'mp4');
        try {
          videoUrl = await createTrimmedReel(originalUrl, trimStartSec, trimEndSec ?? 0, videoFilter, { filter: videoFilter, textOverlay: overlayText || undefined, textPosition: textPosition || 'top', speed: playbackSpeed, letterbox: useLetterbox, flip: useFlip, rotate: rotateDeg, crop });
          await deleteFromR2(originalUrl).catch(() => {});
        } catch (err) {
          await deleteFromR2(originalUrl).catch(() => {});
          throw err;
        }
      } else {
        // Compress video before upload (Facebook-style: 720p max, smaller size, good quality)
        const compressedPath = await compressVideoForUpload(tempPath);
        const finalPath = compressedPath !== tempPath ? compressedPath : tempPath;
        try {
          videoUrl = await uploadStreamToR2(createReadStream(finalPath), 'video/mp4', 'reels', 'mp4');
        } finally {
          // Clean up compressed temp file if created
          if (finalPath !== tempPath) {
            await unlink(finalPath).catch(() => {});
          }
        }
      }
      sendSuccess(res, { reel: await createReel(req.user!.id, { videoUrl, caption, durationSec, thumbnailUrl, category, clientTimezone: req.get('x-timezone') }) }, 201);
    } catch (err) {
      if (videoUrl) await deleteFromR2(videoUrl).catch(() => {});
      if (thumbnailUrl) await deleteFromR2(thumbnailUrl).catch(() => {});
      throw err;
    } finally {
      await unlink(tempPath).catch(() => {});
      if (coverTempPath) await unlink(coverTempPath).catch(() => {});
    }
  } catch (err) { next(err); }
}
export async function getReelFeedHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const rawOffset = parseInt(String(req.query.offset ?? '0'), 10); const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0; const feed = req.query.feed === 'following' ? 'following' : 'foryou'; const excludeIds = String(req.query.exclude ?? '').split(',').map((s) => s.trim()).filter((s) => /^[A-Za-z0-9-]+$/.test(s)).slice(0, 400);
    // Personalised per viewer (guest vs signed-in, seen rules, boosts):
    // never let a CDN/proxy cache it and serve one viewer's feed to
    // another. (Gemini review, 2026-11-29.)
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await getReelFeed(req.user?.id ?? null, 10, offset, feed, excludeIds, resolveViewerCountry(req)));
  } catch (err) { next(err); }
}
export async function toggleReelLikeHandler(req: Request, res: Response, next: NextFunction) { try { sendSuccess(res, await toggleReelLike(req.user!.id, req.params.id)); } catch (err) { next(err); } }
export async function toggleReelFavoriteHandler(req: Request, res: Response, next: NextFunction) { try { sendSuccess(res, await toggleReelFavorite(req.user!.id, req.params.id)); } catch (err) { next(err); } }
export async function getMyFavoriteReelsHandler(req: Request, res: Response, next: NextFunction) { try { sendSuccess(res, { reels: await getMyFavoriteReels(req.user!.id) }); } catch (err) { next(err); } }
export async function getReelsByUsernameHandler(req: Request, res: Response, next: NextFunction) { try { sendSuccess(res, { reels: await getReelsByUsername(req.params.username, req.user?.id ?? null) }); } catch (err) { next(err); } }
export async function getReelByIdHandler(req: Request, res: Response, next: NextFunction) {
  try {
    // Personalised per viewer (guest 404 gate, liked/favorited flags):
    // never cacheable by a shared cache. (Gemini review, 2026-11-29.)
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, { reel: await getReelById(req.params.id, req.user?.id ?? null) });
  } catch (err) { next(err); }
}
export async function getPublicReelByIdHandler(req: Request, res: Response, next: NextFunction) { try { sendSuccess(res, { reel: await getPublicReelById(req.params.id) }); } catch (err) { next(err); } }

export async function getPublicReelsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const sort = req.query.sort === 'recent' ? 'recent' : 'top';
    const rawLimit = parseInt(String(req.query.limit ?? '50'), 10);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 50;
    const rawOffset = parseInt(String(req.query.offset ?? '0'), 10);
    const offset = Number.isFinite(rawOffset) ? rawOffset : 0;
    sendSuccess(res, await getPublicReels(sort, limit, offset));
  } catch (err) { next(err); }
}
export async function deleteReelHandler(req: Request, res: Response, next: NextFunction) { try { sendSuccess(res, await deleteReel(req.user!.id, req.params.id)); } catch (err) { next(err); } }
export async function getMyReelStatusHandler(req: Request, res: Response, next: NextFunction) { try { sendSuccess(res, await getMyDailyReelStatus(req.user!.id, req.get('x-timezone'))); } catch (err) { next(err); } }
export async function addReelCommentHandler(req: Request, res: Response, next: NextFunction) { try { const content = typeof req.body?.content === 'string' ? req.body.content : ''; const parentCommentId = typeof req.body?.parentCommentId === 'string' && req.body.parentCommentId.trim() ? req.body.parentCommentId.trim() : undefined; sendSuccess(res, { comment: await addReelComment(req.user!.id, req.params.id, content, parentCommentId) }, 201); } catch (err) { next(err); } }
export async function getReelCommentsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const cursor = typeof req.query.cursor === 'string' && req.query.cursor.trim() ? req.query.cursor.trim() : undefined;
    const rawLimit = parseInt(String(req.query.limit ?? '20'), 10);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 20;
    // Personalised per viewer (guest 404 gate, myReaction flags):
    // never cacheable by a shared cache. (Gemini review, 2026-11-29.)
    res.set('Cache-Control', 'private, no-store');
    sendSuccess(res, await getReelComments(req.params.id, req.user?.id ?? null, cursor, limit));
  } catch (err) { next(err); }
}
export async function toggleReelCommentReactionHandler(req: Request, res: Response, next: NextFunction) { try { const type = typeof req.body?.type === 'string' ? req.body.type : 'like'; sendSuccess(res, await toggleReelCommentReaction(req.user!.id, req.params.commentId, type)); } catch (err) { next(err); } }
export async function editReelCommentHandler(req: Request, res: Response, next: NextFunction) { try { const content = typeof req.body?.content === 'string' ? req.body.content : ''; sendSuccess(res, { comment: await editReelComment(req.user!.id, req.params.commentId, content) }); } catch (err) { next(err); } }
// Report schemas (parity with the post/comment/user report schemas): the
// same seven reasons, details capped at 500 chars, and details are mandatory
// when the reason is 'other' (user-ordered 2026-11-26). Previously these two
// handlers did no validation at all, so an invalid reason or over-long
// details reached the service (or the database) unchecked.
const reportReelSchema = z.object({
  reason: z.enum(['spam', 'harassment', 'hate_speech', 'violence', 'nudity', 'misinformation', 'other']).default('other'),
  details: z.string().max(500).optional(),
}).superRefine((data, ctx) => {
  if (data.reason === 'other' && !data.details?.trim()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['details'], message: REPORT_DETAILS_REQUIRED_MESSAGE });
  }
});
const reportReelCommentSchema = reportReelSchema;

export async function reportReelCommentHandler(req: Request, res: Response, next: NextFunction) { try { const { reason, details } = reportReelCommentSchema.parse(req.body ?? {}); sendSuccess(res, await reportReelComment(req.user!.id, req.params.commentId, reason, details)); } catch (err) { next(err); } }
export async function deleteReelCommentHandler(req: Request, res: Response, next: NextFunction) { try { sendSuccess(res, await deleteReelComment(req.user!.id, req.params.commentId)); } catch (err) { next(err); } }
export async function reportReelHandler(req: Request, res: Response, next: NextFunction) { try { const { reason, details } = reportReelSchema.parse(req.body ?? {}); sendSuccess(res, await reportReel(req.user!.id, req.params.id, reason, details)); } catch (err) { next(err); } }
export async function downloadReelHandler(req: Request, res: Response, next: NextFunction) {
  // If the client disconnects before the response finishes, abort the
  // encode/fetch immediately so CPU and the encode slot are freed.
  const clientAbort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) clientAbort.abort();
  });
  try {
    const reel = await getReelById(req.params.id, req.user!.id);
    const username = reel.author.username || 'user';
    const download = await createWatermarkedReelDownload(reel.videoUrl, username, {
      signal: clientAbort.signal,
    });
    res.status(200);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Length', String(download.size));
    res.setHeader('Content-Disposition', `attachment; filename="frianzo-reel-${reel.id}.mp4"`);
    // Stream from disk instead of holding the whole video in RAM. Temp
    // files are removed exactly once, however the stream ends.
    const stream = createReadStream(download.filePath);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      void download.cleanup();
    };
    stream.on('error', (err) => {
      cleanup();
      if (!res.headersSent) next(err);
      else res.destroy(err);
    });
    res.on('close', () => {
      stream.destroy();
      cleanup();
    });
    res.on('finish', cleanup);
    stream.pipe(res);
  } catch (err) {
    if (err instanceof ApiError && err.statusCode === 429) {
      res.setHeader('Retry-After', '30');
    }
    next(err);
  }
}

export async function recordReelViewHandler(req: Request, res: Response, next: NextFunction) { try { const watchSec = Math.max(0, Math.min(3600, Number(req.body?.watchSec) || 0)); sendSuccess(res, await recordReelView(req.user!.id, req.params.id, watchSec)); } catch (err) { next(err); } }
