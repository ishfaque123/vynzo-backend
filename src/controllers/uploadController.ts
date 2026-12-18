import { Request, Response, NextFunction } from 'express';
import { sendSuccess } from '../utils/ApiResponse';
import { ApiError } from '../middleware/errorHandler';
import { uploadToR2, uploadBufferToKey } from '../config/r2';
import { compressImageBuffer, compressThumbnailBuffer, avatarThumbKeyForUrl, compressNotificationAvatarBuffer, notificationAvatarKeyForUrl } from '../services/imageCompressService';
import { env } from '../config/env';
import { prisma } from '../config/prisma';
import { createPost } from '../services/postService';

export async function uploadAvatarHandler(req: Request, res: Response, next: NextFunction) {
  try {
    if (!req.file) throw new ApiError(400, 'NO_FILE', 'No image uploaded.');
    const avatarImg = await compressImageBuffer(req.file.buffer, req.file.mimetype);
    const url = await uploadToR2(avatarImg.buffer, avatarImg.mimeType, 'avatars');
    // Best-effort thumbnail: a ~96px JPEG under the full avatar's key
    // (avatars/<uuid>-thumb.jpg). Never fails the avatar upload itself.
    try {
      const thumb = await compressThumbnailBuffer(req.file.buffer, req.file.mimetype);
      const thumbKey = thumb ? avatarThumbKeyForUrl(url, env.r2PublicUrl) : null;
      if (thumb && thumbKey) await uploadBufferToKey(thumb, thumbKey, 'image/jpeg');
    } catch (err) {
      console.error('[avatar] thumbnail upload failed, keeping full avatar only', err);
    }
    // Best-effort square 192x192 copy for phone notifications
    // (avatars/<uuid>-notif.jpg). The Android large-icon slot clips the
    // full-size portrait original to a thin strip; the square copy shows
    // the whole photo and downloads in ~8-15KB. Never fails the upload.
    try {
      const notif = await compressNotificationAvatarBuffer(req.file.buffer, req.file.mimetype);
      const notifKey = notif ? notificationAvatarKeyForUrl(url, env.r2PublicUrl) : null;
      if (notif && notifKey) await uploadBufferToKey(notif, notifKey, 'image/jpeg');
    } catch (err) {
      console.error('[avatar] notification avatar upload failed, keeping full avatar only', err);
    }
    const user = await prisma.user.update({
      where: { id: req.user!.id },
      data: { profilePictureUrl: url },
    });
    sendSuccess(res, { profilePictureUrl: user.profilePictureUrl });

    const displayName = user.displayName || user.username;
    // Only create the post if we have a name (skip "Someone" posts).
    // System-generated announcement, not a post the user composed, so
    // it uses the restricted systemAnnouncement bypass (owner order
    // 2026-11-30). This is the ONLY caller allowed to bypass the daily
    // post limit; AI/bot accounts never post at all (owner order 2026-12-01).
    if (displayName) {
      const imageDimensions = avatarImg.width && avatarImg.height ? { width: avatarImg.width, height: avatarImg.height } : null;
      createPost(req.user!.id, `${displayName} updated their profile picture`, url, 'public', undefined, undefined, undefined, undefined, { systemAnnouncement: true, imageDimensions }).catch(() => {});
    }
  } catch (err) { next(err); }
}

export async function uploadCoverHandler(req: Request, res: Response, next: NextFunction) {
  try {
    if (!req.file) throw new ApiError(400, 'NO_FILE', 'No image uploaded.');
    const coverImg = await compressImageBuffer(req.file.buffer, req.file.mimetype);
    const url = await uploadToR2(coverImg.buffer, coverImg.mimeType, 'covers');
    const user = await prisma.user.update({
      where: { id: req.user!.id },
      data: { coverPhotoUrl: url },
    });
    sendSuccess(res, { coverPhotoUrl: user.coverPhotoUrl });
  } catch (err) { next(err); }
}

export async function uploadChatMediaHandler(req: Request, res: Response, next: NextFunction) {
  try {
    if (!req.file) throw new ApiError(400, 'NO_FILE', 'No file uploaded.');
    const chatImg = await compressImageBuffer(req.file.buffer, req.file.mimetype);
    const url = await uploadToR2(chatImg.buffer, chatImg.mimeType, 'chat-media');
    const mediaType = req.file.mimetype.startsWith('audio/') ? 'voice' : 'image';
    sendSuccess(res, { url, mediaType });
  } catch (err) { next(err); }
}
