import { createWriteStream, existsSync } from 'fs';
import { mkdtemp, readFile, rm } from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { execFile } from 'child_process';
import { createReadStream } from 'fs';
import { ApiError } from '../middleware/errorHandler';
import { uploadStreamToR2 } from '../config/r2';

const execFileAsync = promisify(execFile);

async function downloadOriginal(url: string, outputPath: string) {
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new ApiError(502, 'REEL_TRIM_SOURCE_ERROR', 'Unable to fetch the reel video for trimming.');
  const file = createWriteStream(outputPath);
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      file.write(Buffer.from(value));
    }
  } finally {
    await new Promise<void>((resolve, reject) => file.end((err: NodeJS.ErrnoException | null) => err ? reject(err) : resolve()));
  }
}

const FILTER_FFMPEG: Record<string, string> = {
  warm: 'eq=brightness=0.03:saturation=1.25:contrast=1.05,colorbalance=rs=0.15:gs=0.05:bs=-0.1',
  cool: 'eq=brightness=0.02:saturation=1.15:contrast=1.05,colorbalance=rs=-0.1:gs=0.02:bs=0.12',
  bw: 'hue=s=0,eq=contrast=1.1',
  vintage: 'eq=brightness=0.02:saturation=0.75:contrast=0.95,colorbalance=rs=0.12:gs=0.06:bs=-0.08',
  vivid: 'eq=saturation=1.5:contrast=1.12:brightness=1.01',
  beauty: 'hqdn3d=2:2:6:6,eq=brightness=0.03:saturation=1.15:contrast=1.02',
};

const FONT_PATHS = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
];

function escapeDrawtext(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'").replace(/\n/g, ' ');
}

export interface ReelProcessingOptions {
  filter?: string;
  textOverlay?: string;
  textPosition?: 'top' | 'middle' | 'bottom';
  speed?: string;
  letterbox?: boolean;
  flip?: boolean;
  rotate?: number;
  crop?: string;
}

export async function createTrimmedReel(
  videoUrl: string,
  startSec: number,
  endSec: number,
  filter?: string,
  options?: ReelProcessingOptions,
) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'frianzo-reel-trim-'));
  const inputPath = path.join(tempDir, 'input.mp4');
  const outputPath = path.join(tempDir, 'trimmed.mp4');
  try {
    await downloadOriginal(videoUrl, inputPath);

    // Support both old signature (filter as 4th arg) and new options object
    const opts: ReelProcessingOptions = options || {};
    const filterId = opts.filter || filter;
    const vf = filterId && FILTER_FFMPEG[filterId] ? FILTER_FFMPEG[filterId] : null;

    const vfChain: string[] = ['zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p'];
    if (vf) vfChain.push(vf);

    // Text overlay
    const overlayText = (opts.textOverlay || '').trim().slice(0, 100);
    if (overlayText) {
      const fontFile = FONT_PATHS.find((p) => existsSync(p));
      if (fontFile) {
        const pos = opts.textPosition || 'top';
        const yExpr = pos === 'bottom' ? 'h-th-60' : pos === 'middle' ? '(h-th)/2' : '60';
        vfChain.push(
          `drawtext=fontfile=${fontFile}:text='${escapeDrawtext(overlayText)}':fontsize=48:fontcolor=white:borderw=2:bordercolor=black@0.6:x=(w-text_w)/2:y=${yExpr}`,
        );
      }
    }

    // Letterbox (cinematic black bars)
    if (opts.letterbox) {
      vfChain.push('pad=iw:ih+ih*0.24:0:ih*0.12:black');
    }

    // Crop (aspect ratio)
    if (opts.crop === 'square') {
      vfChain.push("crop='min(iw,ih)':'min(iw,ih)'");
    } else if (opts.crop === 'portrait') {
      vfChain.push("crop=iw:'iw*5/4'");
    }

    // Flip (horizontal mirror)
    if (opts.flip) {
      vfChain.push('hflip');
    }

    // Rotate (90/180/270 clockwise)
    const rot = opts.rotate || 0;
    if (rot === 90) vfChain.push('transpose=1');
    else if (rot === 180) vfChain.push('transpose=1,transpose=1');
    else if (rot === 270) vfChain.push('transpose=2');

    // Speed (video)
    const speed = parseFloat(opts.speed || '1');
    const validSpeed = [0.5, 1, 1.5, 2].includes(speed) ? speed : 1;
    if (validSpeed !== 1) {
      vfChain.push(`setpts=${(1 / validSpeed).toFixed(4)}*PTS`);
    }

    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (startSec > 0) args.push('-ss', String(startSec));
    args.push('-i', inputPath);
    if (endSec > startSec) args.push('-t', String(endSec - startSec));
    if (vfChain.length > 0) args.push('-vf', vfChain.join(','));

    // Speed (audio) - atempo supports 0.5-100
    const audioFilters: string[] = [];
    if (validSpeed !== 1) {
      audioFilters.push(`atempo=${validSpeed}`);
    }
    if (audioFilters.length > 0) args.push('-filter:a', audioFilters.join(','));

    args.push(
      '-map', '0:v:0',
      '-map', '0:a?',
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-profile:v', 'high',
      '-preset', 'veryfast',
      '-crf', '23',
      '-c:a', 'aac',
      '-movflags', '+faststart',
      outputPath,
    );
    await execFileAsync('ffmpeg', args, { maxBuffer: 8 * 1024 * 1024 });
    return await uploadStreamToR2(createReadStream(outputPath), 'video/mp4', 'reels', 'mp4');
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error('[reel-trim] ffmpeg processing failed', err);
    throw new ApiError(500, 'REEL_TRIM_PROCESSING_FAILED', 'Unable to process the video. Please try again.');
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Compress a video for reel upload (Facebook-style).
 * - Max 720p resolution
 * - H.264, CRF 28 (good quality, small size)
 * - Fast preset for quick processing
 * Returns the path to the compressed file, or the original path if compression isn't needed/failed.
 */
async function encodeCompressedVideo(inputPath: string, outputPath: string, crf: number): Promise<void> {
  const args = [
    '-y',
    '-i', inputPath,
    '-vf', 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,scale=-2:min(720\\,ih),format=yuv420p',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-profile:v', 'high',
    '-preset', 'fast',
    '-crf', String(crf),
    '-c:a', 'aac',
    '-b:a', '128k',
    '-movflags', '+faststart',
    outputPath,
  ];
  try { await execFileAsync('ffmpeg', args, { maxBuffer: 8 * 1024 * 1024, timeout: 300000 }); }
  catch { const fallback=args.map(a=>a.includes('zscale=')?'scale=-2:min(720\\,ih),format=yuv420p':a); await execFileAsync('ffmpeg', fallback, { maxBuffer: 8 * 1024 * 1024, timeout: 300000 }); }
}

async function needsCompatibilityTranscode(inputPath: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('ffprobe', ['-hide_banner','-loglevel','error','-select_streams','v:0','-show_entries','stream=codec_name,pix_fmt,color_transfer,color_primaries','-of','json',inputPath], { maxBuffer: 1024*1024 });
    const stream = JSON.parse(String(stdout))?.streams?.[0] || {};
    return stream.codec_name !== 'h264' || stream.pix_fmt !== 'yuv420p' || ['smpte2084','arib-std-b67'].includes(stream.color_transfer) || stream.color_primaries === 'bt2020';
  } catch { return true; }
}
export async function compressVideoForUpload(inputPath: string): Promise<string> {
  // EVERY video is compressed on upload (user-ordered 2026-10-20) — the old
  // "only if larger than 15MB" rule let 5-14MB reels through untouched.
  const outputPath = inputPath + '.compressed.mp4';
  try {
    const { stat, unlink, rename } = await import('fs/promises');
    const inStats = await stat(inputPath);
    const forceTranscode = await needsCompatibilityTranscode(inputPath);
    await encodeCompressedVideo(inputPath, outputPath, 28);
    let outStats = await stat(outputPath);
    // BIG-VIDEO SMART SQUEEZE (user-ordered 2026-10-20): a video that arrived
    // over 10MB and is STILL over 10MB after the standard pass gets one
    // stronger pass (CRF 32, still up to 720p) — as light as possible without
    // visibly hurting quality on a phone screen.
    if (inStats.size > 10 * 1024 * 1024 && outStats.size > 10 * 1024 * 1024) {
      const secondPath = inputPath + '.compressed2.mp4';
      try {
        await encodeCompressedVideo(inputPath, secondPath, 32);
        const secondStats = await stat(secondPath);
        if (secondStats.size < outStats.size) {
          await unlink(outputPath).catch(() => {});
          await rename(secondPath, outputPath);
          outStats = secondStats;
        } else {
          await unlink(secondPath).catch(() => {});
        }
      } catch {
        // Second pass failed or timed out — the first-pass result stands.
      }
    }
    // Safety: compression must never make a file HEAVIER. A few clips are
    // already smaller than the re-encode — keep the original for those and
    // discard the larger compressed copy.
    if (!forceTranscode && outStats.size >= inStats.size) {
      await unlink(outputPath).catch(() => {});
      return inputPath;
    }
    return outputPath;
  } catch (err) {
    console.error('[reel] video compression failed, using original', err);
    return inputPath;
  }
}
