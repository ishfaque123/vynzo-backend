import { createWriteStream } from 'fs';
import { mkdtemp, rm, stat, statfs, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { execFile } from 'child_process';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { ApiError } from '../middleware/errorHandler';
import { FRIANZO_ENDING_MP4_BASE64 } from './frianzoEndingAsset';

const execFileAsync = promisify(execFile);

// Owner order 2026-12-16: every reel download ends with the Likee-style
// Frianzo ending, so a downloaded video clearly comes from Frianzo.
// Safety rules (deep-risk review 2026-12-16, owner condition: the app must
// never go down because of downloads):
//  - At most ONE ffmpeg encode runs at a time. One x264 encode already uses
//    multiple threads, so on the small EC2 a second parallel encode mostly
//    steals CPU from the API/feed. Extra requests wait in a short bounded
//    queue; anything beyond that gets a clean 429 "try again" instead of
//    piling ffmpeg processes onto the server.
//  - One total deadline covers queue wait + source fetch + encode +
//    fallback. On timeout there is NO second fallback encode (that used to
//    allow 180s + 180s). A fast normal failure may still fall back to the
//    old watermark-only download, but only if enough deadline remains.
//  - The finished file is streamed to the client from disk, never loaded
//    into RAM. The encode slot is released before streaming starts.
//  - The source fetch has a timeout and a hard size cap, streamed to disk
//    with backpressure. Canvas is capped at 720x1280 to halve encode cost.

const MAX_CONCURRENT_ENCODES = 1;
const MAX_QUEUED_DOWNLOADS = 3;
const QUEUE_TIMEOUT_MS = 60_000;
const TOTAL_DEADLINE_MS = 180_000;
const SOURCE_TIMEOUT_MS = 30_000;
const MAX_SOURCE_BYTES = 100 * 1024 * 1024;
const MIN_FALLBACK_REMAINING_MS = 15_000;
const MAX_WIDTH = 720;
const MAX_HEIGHT = 1280;
// Refuse to start when the temp filesystem is nearly full, so a download
// can never be the thing that fills the disk under the running server.
const MIN_FREE_BYTES_BEFORE_FETCH = 192 * 1024 * 1024;
const MIN_FREE_BYTES_BEFORE_ENCODE = 96 * 1024 * 1024;

export interface ReelDownloadOptions {
  // Aborted when the client disconnects; kills fetch/ffmpeg promptly.
  signal?: AbortSignal;
  // Overrides exist for tests only; HTTP callers use the safe defaults.
  totalDeadlineMs?: number;
  queueTimeoutMs?: number;
  sourceTimeoutMs?: number;
  maxSourceBytes?: number;
}

export interface ReelDownloadFile {
  filePath: string;
  size: number;
  // Removes the temp directory. Idempotent; call when streaming ends,
  // errors, or the client disconnects.
  cleanup: () => Promise<void>;
}

class DownloadTimeoutError extends Error {}
class DownloadCancelledError extends Error {}

// ---------------------------------------------------------------------------
// Encode semaphore: bounded concurrency + bounded FIFO queue.
// The returned release function is idempotent, so a slot can never be
// double-freed, and every code path releases through a finally block.
// ---------------------------------------------------------------------------

interface QueueWaiter {
  grant: () => void;
  fail: (err: Error) => void;
  settled: boolean;
}

let activeEncodes = 0;
const encodeQueue: QueueWaiter[] = [];

export function getReelDownloadQueueStats() {
  return {
    active: activeEncodes,
    waiting: encodeQueue.length,
    maxConcurrent: MAX_CONCURRENT_ENCODES,
    maxQueued: MAX_QUEUED_DOWNLOADS,
  };
}

function busyError() {
  return new ApiError(
    429,
    'REEL_DOWNLOAD_BUSY',
    'Many downloads are running right now. Please try again in a minute.',
  );
}

function acquireEncodeSlot(queueTimeoutMs: number, signal: AbortSignal): Promise<() => void> {
  return new Promise<() => void>((resolve, reject) => {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeEncodes = Math.max(0, activeEncodes - 1);
      // Hand the slot to the next live waiter, if any.
      while (encodeQueue.length > 0) {
        const next = encodeQueue.shift()!;
        if (!next.settled) {
          next.settled = true;
          activeEncodes += 1;
          next.grant();
          break;
        }
      }
    };

    if (signal.aborted) {
      reject(new DownloadCancelledError('Client disconnected while waiting'));
      return;
    }
    if (activeEncodes < MAX_CONCURRENT_ENCODES && encodeQueue.length === 0) {
      activeEncodes += 1;
      resolve(release);
      return;
    }
    if (encodeQueue.length >= MAX_QUEUED_DOWNLOADS) {
      reject(busyError());
      return;
    }

    const waiter: QueueWaiter = {
      settled: false,
      grant: () => {
        cleanup();
        resolve(release);
      },
      fail: (err: Error) => {
        cleanup();
        reject(err);
      },
    };
    const timer = setTimeout(() => {
      if (waiter.settled) return;
      waiter.settled = true;
      const idx = encodeQueue.indexOf(waiter);
      if (idx >= 0) encodeQueue.splice(idx, 1);
      waiter.fail(busyError());
    }, Math.max(1, queueTimeoutMs));
    const onAbort = () => {
      if (waiter.settled) return;
      waiter.settled = true;
      const idx = encodeQueue.indexOf(waiter);
      if (idx >= 0) encodeQueue.splice(idx, 1);
      waiter.fail(new DownloadCancelledError('Client disconnected while waiting'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    encodeQueue.push(waiter);
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function watermarkText(username: string) {
  // Written to a text file and drawn with expansion=none, so quotes,
  // colons, '%' or backslashes in a username can never break the
  // filtergraph or trigger drawtext expansion (a quote in the name used
  // to fail the ending encode silently — guards-test 2026-12-16).
  // Control characters are stripped because they would break the line.
  const safe = username.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 60).trim();
  return `Frianzo  @${safe || 'user'}`;
}

function escapeFilterPath(filePath: string) {
  // The path is our own temp path, but escape filtergraph specials anyway
  // so an unusual TMPDIR cannot break the filter.
  return filePath
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

async function assertFreeDiskSpace(minFreeBytes: number) {
  try {
    const fsStats = await statfs(os.tmpdir());
    const freeBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
    if (freeBytes < minFreeBytes) {
      throw new ApiError(
        503,
        'REEL_DOWNLOAD_STORAGE_LOW',
        'Downloads are temporarily unavailable. Please try again later.',
      );
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    // If free space cannot be measured, do not block downloads on it.
  }
}

async function downloadOriginal(
  url: string,
  outputPath: string,
  maxBytes: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<number> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  if (signal.aborted) controller.abort(signal.reason);
  else signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('source fetch timeout')), timeoutMs);

  try {
    let response: Response;
    try {
      response = await fetch(url, { signal: controller.signal });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new ApiError(502, 'REEL_DOWNLOAD_SOURCE_ERROR', 'Unable to fetch the reel video.');
    }
    if (!response.ok || !response.body) {
      throw new ApiError(502, 'REEL_DOWNLOAD_SOURCE_ERROR', 'Unable to fetch the reel video.');
    }
    const declaredLength = Number(response.headers.get('content-length') || 0);
    if (declaredLength > maxBytes) {
      controller.abort();
      throw new ApiError(413, 'REEL_DOWNLOAD_SOURCE_TOO_LARGE', 'This reel is too large to download.');
    }

    let received = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > maxBytes) {
          callback(new ApiError(413, 'REEL_DOWNLOAD_SOURCE_TOO_LARGE', 'This reel is too large to download.'));
          controller.abort();
          return;
        }
        callback(null, chunk);
      },
    });
    // pipeline() applies backpressure, so a fast source cannot balloon RAM
    // while the disk write catches up, and it destroys every stream on error.
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      counter,
      createWriteStream(outputPath),
    );
    return received;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (signal.aborted) throw err;
    throw new ApiError(502, 'REEL_DOWNLOAD_SOURCE_ERROR', 'Unable to fetch the reel video.');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

interface ProbeResult {
  width: number;
  height: number;
  durationSec: number;
  hasAudio: boolean;
}

async function probeInput(inputPath: string, deadlineAt: number, signal: AbortSignal): Promise<ProbeResult> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new DownloadTimeoutError('Deadline exceeded before probe');
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,width,height,duration:stream_side_data=rotation:stream_tags=rotate',
    '-show_entries', 'format=duration',
    '-of', 'json',
    inputPath,
  ], { maxBuffer: 1024 * 1024 * 4, timeout: Math.min(15_000, remaining), signal, killSignal: 'SIGKILL' });
  const parsed = JSON.parse(stdout) as {
    streams?: Array<{
      codec_type?: string;
      width?: number;
      height?: number;
      duration?: string;
      side_data_list?: Array<{ rotation?: number }>;
      tags?: { rotate?: string };
    }>;
    format?: { duration?: string };
  };
  const video = (parsed.streams || []).find((s) => s.codec_type === 'video');
  if (!video?.width || !video?.height) throw new Error('No video stream found');

  // ffmpeg auto-rotates on decode, so a 90/270-degree video comes out with
  // width and height swapped. The canvas must be computed from the
  // displayed dimensions, not the stored ones.
  const rotation = Math.abs(
    video.side_data_list?.find((d) => typeof d.rotation === 'number')?.rotation
      ?? Number(video.tags?.rotate || 0),
  ) % 180;
  const rotated = rotation === 90;
  // Prefer the video stream duration: container duration can be the audio
  // track's length, which would make the silent/padded audio wrong.
  const durationSec = Number(video.duration) || Number(parsed.format?.duration) || 0;
  return {
    width: rotated ? video.height : video.width,
    height: rotated ? video.width : video.height,
    durationSec,
    hasAudio: (parsed.streams || []).some((s) => s.codec_type === 'audio'),
  };
}

// Even dimensions (H.264 requirement), capped at 720x1280 so a 4K reel does
// not make every download a heavy encode. Aspect ratio is preserved.
export function downloadCanvasSize(width: number, height: number) {
  const scale = Math.min(1, MAX_WIDTH / width, MAX_HEIGHT / height);
  const even = (v: number) => Math.max(2, Math.floor((v * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
}

function watermarkFilter(watermarkTextPath: string) {
  return [
    "drawtext=font='Sans':fontcolor=white@0.85:fontsize=h*0.022:box=0",
    'shadowcolor=black@0.6:shadowx=2:shadowy=2',
    `textfile='${escapeFilterPath(watermarkTextPath)}'`,
    'expansion=none',
    "x='w-tw-24'",
    "y='h-th-28'",
  ].join(':');
}

async function runFfmpeg(args: string[], deadlineAt: number, signal: AbortSignal) {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new DownloadTimeoutError('Deadline exceeded before encode');
  // Cap ffmpeg threads to cores-1 (bounded 2..4) so one encode always
  // leaves CPU headroom for the API/feed on the small EC2.
  const threads = Math.max(2, Math.min(4, os.cpus().length - 1));
  await execFileAsync('ffmpeg', ['-threads', String(threads), ...args], {
    maxBuffer: 1024 * 1024 * 8,
    timeout: remaining,
    signal,
    killSignal: 'SIGKILL',
  });
  if (Date.now() >= deadlineAt) throw new DownloadTimeoutError('Deadline exceeded during encode');
}

async function encodeWithEnding(
  inputPath: string,
  endingPath: string,
  outputPath: string,
  watermarkTextPath: string,
  probe: ProbeResult,
  deadlineAt: number,
  signal: AbortSignal,
) {
  if (!(probe.durationSec > 0)) throw new Error('Could not determine reel duration');
  const { width: w, height: h } = downloadCanvasSize(probe.width, probe.height);
  const duration = probe.durationSec.toFixed(3);

  // apad + atrim pins the main audio to exactly the video length whether
  // the reel has short audio, long audio, or no audio at all, so the
  // concat with the ending can never drift or hang waiting for audio.
  const mainAudio = probe.hasAudio
    ? `[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=0:${duration},asetpts=PTS-STARTPTS[a0]`
    : `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${duration},asetpts=PTS-STARTPTS[a0]`;

  const filter = [
    `[0:v]scale=${w}:${h},setsar=1,fps=30,format=yuv420p,${watermarkFilter(watermarkTextPath)}[v0]`,
    // Ending fitted into the reel canvas without cropping the logo;
    // black bars only appear for landscape or square reels.
    `[1:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30,format=yuv420p[v1]`,
    mainAudio,
    '[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[a1]',
    '[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]',
  ].join(';');

  await runFfmpeg([
    '-hide_banner',
    '-loglevel', 'error',
    '-y',
    '-i', inputPath,
    '-i', endingPath,
    '-filter_complex', filter,
    '-map', '[v]',
    '-map', '[a]',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '23',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-movflags', '+faststart',
    outputPath,
  ], deadlineAt, signal);
}

async function encodeWatermarkOnly(
  inputPath: string,
  outputPath: string,
  watermarkTextPath: string,
  probe: ProbeResult | null,
  deadlineAt: number,
  signal: AbortSignal,
) {
  // Same 720x1280 cap as the ending encode when dimensions are known, so
  // the fallback is never the heavy path.
  const scale = probe
    ? (() => {
        const { width: w, height: h } = downloadCanvasSize(probe.width, probe.height);
        return `scale=${w}:${h},setsar=1,`;
      })()
    : '';
  await runFfmpeg([
    '-hide_banner',
    '-loglevel', 'error',
    '-y',
    '-i', inputPath,
    '-vf', `${scale}${watermarkFilter(watermarkTextPath)}`,
    '-map', '0:v:0',
    '-map', '0:a?',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '23',
    '-c:a', 'aac',
    '-movflags', '+faststart',
    outputPath,
  ], deadlineAt, signal);
}

export async function createWatermarkedReelDownload(
  videoUrl: string,
  username: string,
  options: ReelDownloadOptions = {},
): Promise<ReelDownloadFile> {
  const totalDeadlineMs = options.totalDeadlineMs ?? TOTAL_DEADLINE_MS;
  const deadlineAt = Date.now() + totalDeadlineMs;

  // One controller for the whole request: fires on total deadline or when
  // the client disconnects, and kills fetch/ffmpeg through their signals.
  const controller = new AbortController();
  const deadlineTimer = setTimeout(
    () => controller.abort(new DownloadTimeoutError('Total download deadline exceeded')),
    totalDeadlineMs,
  );
  const onClientAbort = () => controller.abort(new DownloadCancelledError('Client disconnected'));
  if (options.signal) {
    if (options.signal.aborted) onClientAbort();
    else options.signal.addEventListener('abort', onClientAbort, { once: true });
  }
  const signal = controller.signal;

  let releaseSlot: (() => void) | null = null;
  let tempDir: string | null = null;
  let handedOff = false;

  try {
    const queueTimeoutMs = Math.min(
      options.queueTimeoutMs ?? QUEUE_TIMEOUT_MS,
      Math.max(1, deadlineAt - Date.now()),
    );
    releaseSlot = await acquireEncodeSlot(queueTimeoutMs, signal);

    await assertFreeDiskSpace(MIN_FREE_BYTES_BEFORE_FETCH);
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'frianzo-reel-'));
    const inputPath = path.join(tempDir, 'input.mp4');
    const endingPath = path.join(tempDir, 'frianzo-ending.mp4');
    const watermarkTextPath = path.join(tempDir, 'watermark.txt');
    const outputPath = path.join(tempDir, 'frianzo-watermarked.mp4');

    const sourceBytes = await downloadOriginal(
      videoUrl,
      inputPath,
      options.maxSourceBytes ?? MAX_SOURCE_BYTES,
      Math.min(options.sourceTimeoutMs ?? SOURCE_TIMEOUT_MS, Math.max(1, deadlineAt - Date.now())),
      signal,
    );
    await assertFreeDiskSpace(Math.max(MIN_FREE_BYTES_BEFORE_ENCODE, sourceBytes));

    await writeFile(watermarkTextPath, watermarkText(username), 'utf8');
    let probe: ProbeResult | null = null;
    try {
      probe = await probeInput(inputPath, deadlineAt, signal);
      await writeFile(endingPath, Buffer.from(FRIANZO_ENDING_MP4_BASE64, 'base64'));
      await encodeWithEnding(inputPath, endingPath, outputPath, watermarkTextPath, probe, deadlineAt, signal);
    } catch (endingErr) {
      // Timeout or client disconnect: never start a second encode. That is
      // the double-180s trap from the deep-risk review.
      if (signal.aborted || endingErr instanceof DownloadTimeoutError || Date.now() >= deadlineAt) {
        throw endingErr;
      }
      if (deadlineAt - Date.now() < MIN_FALLBACK_REMAINING_MS) {
        throw new DownloadTimeoutError('Not enough deadline left for fallback encode');
      }
      // Branding must never break a download: serve the old
      // watermark-only file instead.
      console.error('[reel-download] ending append failed, watermark-only fallback', endingErr);
      await encodeWatermarkOnly(inputPath, outputPath, watermarkTextPath, probe, deadlineAt, signal);
    }

    const outputStat = await stat(outputPath);
    if (!outputStat.isFile() || outputStat.size === 0) {
      throw new Error('Encoded download is empty');
    }
    // Free the input/ending copies before streaming; only the output file
    // stays on disk while the client downloads it.
    await rm(inputPath, { force: true }).catch(() => {});
    await rm(endingPath, { force: true }).catch(() => {});
    await rm(watermarkTextPath, { force: true }).catch(() => {});

    const dirToClean = tempDir;
    let cleaned = false;
    handedOff = true;
    return {
      filePath: outputPath,
      size: outputStat.size,
      cleanup: async () => {
        if (cleaned) return;
        cleaned = true;
        await rm(dirToClean, { recursive: true, force: true }).catch(() => {});
      },
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (options.signal?.aborted || err instanceof DownloadCancelledError) {
      throw new ApiError(499, 'REEL_DOWNLOAD_CANCELLED', 'Download cancelled.');
    }
    if (err instanceof DownloadTimeoutError || Date.now() >= deadlineAt) {
      throw new ApiError(
        504,
        'REEL_DOWNLOAD_TIMEOUT',
        'This download took too long. Please try again.',
      );
    }
    console.error('[reel-download] ffmpeg processing failed', err);
    throw new ApiError(500, 'REEL_DOWNLOAD_PROCESSING_FAILED', 'Unable to create the watermarked video.');
  } finally {
    clearTimeout(deadlineTimer);
    if (options.signal) options.signal.removeEventListener('abort', onClientAbort);
    // Release before the caller streams the file: streaming is cheap I/O
    // and must not block the next encode.
    if (releaseSlot) releaseSlot();
    if (!handedOff && tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
