/**
 * One-time reel thumbnail backfill — DO NOT RUN against live production
 * data without a separate owner check.
 *
 * Reels whose auto-thumbnail extraction failed at upload time have
 * thumbnailUrl = null; the feed then shows a black box with the native
 * oversized play overlay. This generates the missing poster from the
 * actual video frame (0.5s, with the service's timestamp/filter
 * retries) and stores it on the reel row. Idempotent: only null
 * thumbnails are touched, so a re-run skips finished reels.
 *
 * Usage (on the server, from the backend repo root, after backing up):
 *   npx ts-node scripts/backfill-reel-thumbnails.ts --dry-run
 *   npx ts-node scripts/backfill-reel-thumbnails.ts --limit=200
 */
import { prisma } from '../src/config/prisma';
import { extractVideoFrameToR2 } from '../src/services/videoThumbnailService';

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const limitArg = args.find((a) => a.startsWith('--limit='));
  const limit = limitArg ? parseInt(limitArg.split('=')[1], 10) : 200;

  const reels = await prisma.reel.findMany({
    where: { thumbnailUrl: null },
    select: { id: true, videoUrl: true },
    take: limit,
    orderBy: { createdAt: 'desc' },
  });
  console.log(`reels missing thumbnail: ${reels.length} (limit ${limit})${dryRun ? ' [dry-run]' : ''}`);
  if (dryRun) return;

  let done = 0;
  let failed = 0;
  for (const reel of reels) {
    try {
      // ffmpeg accepts the public R2 URL as input directly.
      const thumbnailUrl = await extractVideoFrameToR2(reel.videoUrl, 0.5, 'reel-covers');
      await prisma.reel.update({ where: { id: reel.id }, data: { thumbnailUrl } });
      done++;
    } catch (err) {
      failed++;
      console.error(`reel ${reel.id} thumbnail failed`, err);
    }
    if ((done + failed) % 25 === 0) console.log(`progress ${done + failed}/${reels.length} done=${done} failed=${failed}`);
  }
  console.log(`finished done=${done} failed=${failed}`);
}

main()
  .catch((err) => { console.error(err); process.exit(1); })
  .finally(() => prisma.$disconnect());
