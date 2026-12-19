import { uploadToR2, uploadBufferToKey } from '../config/r2';
import { env } from '../config/env';
import {
  compressImageBuffer,
  compressThumbnailBuffer,
  avatarThumbKeyForUrl,
  compressNotificationAvatarBuffer,
  notificationAvatarKeyForUrl,
} from './imageCompressService';

// One shared avatar upload for every route (Settings, profile/setup,
// admin). Before this, only the Settings route created the small
// copies, so profile/setup avatars had no thumbnail and phones had
// to download the full photo into a tiny circle (2026-12-19).
// Copies are best-effort: a failed copy never fails the upload.
export async function uploadAvatarWithCopies(buffer: Buffer, mimetype: string) {
  const avatarImg = await compressImageBuffer(buffer, mimetype);
  const url = await uploadToR2(avatarImg.buffer, avatarImg.mimeType, 'avatars');

  try {
    const thumb = await compressThumbnailBuffer(buffer, mimetype);
    const thumbKey = thumb ? avatarThumbKeyForUrl(url, env.r2PublicUrl) : null;
    if (thumb && thumbKey) await uploadBufferToKey(thumb, thumbKey, 'image/jpeg');
  } catch (err) {
    console.error('[avatar] thumbnail upload failed, keeping full avatar only', err);
  }

  try {
    const notif = await compressNotificationAvatarBuffer(buffer, mimetype);
    const notifKey = notif ? notificationAvatarKeyForUrl(url, env.r2PublicUrl) : null;
    if (notif && notifKey) await uploadBufferToKey(notif, notifKey, 'image/jpeg');
  } catch (err) {
    console.error('[avatar] notification avatar upload failed, keeping full avatar only', err);
  }

  return { url, width: avatarImg.width, height: avatarImg.height };
}
