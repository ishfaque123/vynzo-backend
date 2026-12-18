import { env } from '../config/env';
import { uploadBufferToKey } from '../config/r2';
import {
  compressNotificationAvatarBuffer,
  notificationAvatarKeyForUrl,
} from './imageCompressService';

// Resolves the avatar URL sent in a phone push to the small square
// notification copy (192x192 center crop) instead of the full-size
// original. The Android large-icon slot expects a small square bitmap;
// the raw portrait original was clipped to a thin strip on some phones
// and its 45-258KB download also delayed the notification.
//
// New avatar uploads create the square copy at upload time. Avatars
// uploaded before this fix have no copy yet, so the first push that
// needs one generates it on demand from the original and stores it
// under the same derived key; later pushes reuse it. Every failure
// falls back to the original URL, so a push is never blocked or lost
// because of the photo.

const HEAD_TIMEOUT_MS = 3000;
const FETCH_TIMEOUT_MS = 5000;
const MAX_ORIGINAL_BYTES = 6 * 1024 * 1024;
// A failed generation is not retried for this long, so a broken avatar
// cannot add a download + ffmpeg run to every push.
const FAILURE_RETRY_MS = 10 * 60 * 1000;
// Bound the in-memory caches; avatar URLs are immutable, so entries
// never go stale, they only need eviction to cap memory.
const MAX_CACHE_ENTRIES = 2000;

const resolvedCache = new Map<string, string>();
const failedAt = new Map<string, number>();
const inFlight = new Map<string, Promise<string>>();

function remember(cache: Map<string, unknown>, key: string, value: unknown) {
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

async function squareCopyExists(notifUrl: string): Promise<boolean> {
  try {
    const res = await fetch(notifUrl, {
      method: 'HEAD',
      signal: AbortSignal.timeout(HEAD_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function generateSquareCopy(originalUrl: string, notifKey: string): Promise<string> {
  const res = await fetch(originalUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`avatar download failed: ${res.status}`);
  const contentType = (res.headers.get('content-type') || '').split(';')[0].trim();
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_ORIGINAL_BYTES) throw new Error('avatar too large');
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length === 0 || buffer.length > MAX_ORIGINAL_BYTES) {
    throw new Error('avatar size out of range');
  }
  const square = await compressNotificationAvatarBuffer(buffer, contentType);
  if (!square) throw new Error('notification avatar compression failed');
  return uploadBufferToKey(square, notifKey, 'image/jpeg');
}

/**
 * Return the square notification-avatar URL for a profile picture URL,
 * or the original URL when no square copy can be produced (external
 * photo, missing file, any error). Never throws.
 */
export async function resolveNotificationAvatarUrl(
  avatarUrl: string | null | undefined,
): Promise<string | undefined> {
  if (!avatarUrl) return undefined;
  const notifKey = notificationAvatarKeyForUrl(avatarUrl, env.r2PublicUrl);
  if (!notifKey) return avatarUrl;

  const cached = resolvedCache.get(avatarUrl);
  if (cached) return cached;

  const pending = inFlight.get(avatarUrl);
  if (pending) return pending;

  const lastFailure = failedAt.get(avatarUrl);
  if (lastFailure && Date.now() - lastFailure < FAILURE_RETRY_MS) return avatarUrl;

  const task = (async (): Promise<string> => {
    try {
      const notifUrl = `${env.r2PublicUrl}/${notifKey}`;
      const resolved = (await squareCopyExists(notifUrl))
        ? notifUrl
        : await generateSquareCopy(avatarUrl, notifKey);
      remember(resolvedCache as Map<string, unknown>, avatarUrl, resolved);
      failedAt.delete(avatarUrl);
      return resolved;
    } catch (err) {
      console.error('[push] notification avatar resolve failed, using original', err);
      remember(failedAt as Map<string, unknown>, avatarUrl, Date.now());
      return avatarUrl;
    } finally {
      inFlight.delete(avatarUrl);
    }
  })();
  inFlight.set(avatarUrl, task);
  return task;
}
