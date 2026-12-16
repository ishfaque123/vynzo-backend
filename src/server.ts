import http from 'http';
import { app } from './app';
import { env } from './config/env';
import { prisma } from './config/prisma';
import { initSocketServer } from './socket/socketServer';
import { cleanupExpiredStatuses } from './services/statusService';
import { cleanupExpiredMessages } from './services/messageCleanupService';
import { runDataRetention } from './services/dataRetentionService';
import { ensureModerationSchema } from './services/moderationService';
import { ensureViralPostSchema, checkViralPosts } from './services/viralPostService';
import { seedPosterAgents, runPosterCycle, POSTER_CYCLE_MS, runLikeCycle, LIKE_CYCLE_MS } from './services/aiPosterService';
import { seedEngagerAgents, runEngagerCycle, runFollowBackCycle, runEngagerPostCycle, runEngagerReelCycle, runEngagerStoryCycle, runNewUserWelcomeCycle, seedViewerAgents, seedViewerAvatars, runViewerReelCycle, runViewerPostCycle, runViewerCreatePostCycle } from './services/aiEngagerService';
import { seedOutreachAgents, runOutreachCycle, OUTREACH_CYCLE_MS, seedOfficialFollows, backfillOfficialFollows } from './services/aiOutreachService';
import { ensureDisappearingDefaultMigration, ensureDisappearing24hMigration } from './services/messageService';
import { runStrikeReminderCycle } from './services/strikeReminderService';
import { runWelcomeBackStampCycle } from './services/welcomeBackService';

async function start() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    console.log('Database connection successful.');

    // Ensure moderation tables/columns exist (safe, idempotent)
    await ensureModerationSchema();

    // Ensure viral_post notification type exists (safe, idempotent)
    await ensureViralPostSchema();

    // Ensure monetization_forced column exists (safe, idempotent)
    try {
      const exists = await prisma.$queryRawUnsafe<Array<{ cnt: bigint }>>(
        'SELECT COUNT(*) as cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        'users', 'monetization_forced'
      );
      if (Number(exists[0]?.cnt || 0) === 0) {
        await prisma.$executeRawUnsafe('ALTER TABLE `users` ADD COLUMN `monetization_forced` BOOLEAN NOT NULL DEFAULT FALSE');
        console.log('[monetization] added column users.monetization_forced');
      }
    } catch (e) {
      console.error('[monetization] ensure column failed', e);
    }

    // Ensure video_gen_forced column exists (safe, idempotent)
    try {
      const exists = await prisma.$queryRawUnsafe<Array<{ cnt: bigint }>>(
        'SELECT COUNT(*) as cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        'users', 'video_gen_forced'
      );
      if (Number(exists[0]?.cnt || 0) === 0) {
        await prisma.$executeRawUnsafe('ALTER TABLE `users` ADD COLUMN `video_gen_forced` BOOLEAN NOT NULL DEFAULT FALSE');
        console.log('[video-gen] added column users.video_gen_forced');
      }
    } catch (e) {
      console.error('[video-gen] ensure column failed', e);
    }

    // One-time migration (owner decision 2026-10-23): existing conversations
    // with no disappearing timer get the new 1-hour default. Guarded by a
    // persistent marker row — runs exactly once, never re-flips chats a user
    // later turns OFF. Existing messages are not touched.
    await ensureDisappearingDefaultMigration();

    // One-time migration (owner decision 2026-11-22): the 1-hour timer is
    // removed — every conversation still on 1 hour moves to 24 hours.
    // Guarded by its own marker row; runs exactly once.
    await ensureDisappearing24hMigration();

    // AI fake-engagement agents (poster / outreach / engager / viewer
    // accounts) are DISABLED unless AI_AGENTS_ENABLED=true. They fabricate
    // views, likes, comments, follows and posts, which Google treats as
    // invalid traffic — they must stay off before AdMob ads are enabled.
    const aiAgentsEnabled = process.env.AI_AGENTS_ENABLED === 'true';
    if (!aiAgentsEnabled) {
      console.log('[ai-agents] AI agents DISABLED — agent seeding and activity cycles skipped (set AI_AGENTS_ENABLED=true to enable).');
    }

    if (aiAgentsEnabled) {
      // Seed the 10 AI poster accounts (safe, idempotent)
      await seedPosterAgents();

      // Seed the 4 AI outreach accounts (safe, idempotent)
      await seedOutreachAgents();

      // Seed the 10 AI engager accounts (safe, idempotent)
      await seedEngagerAgents();

      // Seed the 100 AI viewer accounts (safe, idempotent)
      await seedViewerAgents();

      // Set viewer avatars from TikTok (one-time)
      await seedViewerAvatars();

      // Official @frianzo follows all AI accounts (safe, idempotent)
      await seedOfficialFollows();
    }

    // Official auto-follow backfill (NOT AI-gated): every active account
    // follows @frienzo. Bots stay off — this is only the @frienzo follow:
    // no AI seeding, no AI mesh, no activity cycles. Idempotent.
    await backfillOfficialFollows();

    const httpServer = http.createServer(app);
    initSocketServer(httpServer);

    httpServer.listen(env.port, () => {
      console.log(`Vynzo backend running on port ${env.port} (${env.nodeEnv})`);
    });

    const STATUS_CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // hourly
    async function runStatusCleanup() {
      try {
        const result = await cleanupExpiredStatuses();
        if (result.deleted) console.log(`Cleaned up ${result.deleted} expired status(es).`);
      } catch (err) {
        console.error('Status cleanup failed:', err);
      }
    }
    runStatusCleanup();
    setInterval(runStatusCleanup, STATUS_CLEANUP_INTERVAL_MS);

    // Verified-tick expiry: a paid or free tick ends when verifiedUntil
    // passes. Clearing the stored flag hourly keeps every badge surface
    // (feed, profiles, search) honest without touching their queries.
    // Every grant (admin, free month, paid) carries a verifiedUntil,
    // so every tick ends — there are no permanent ticks.
    const VERIFIED_EXPIRY_INTERVAL_MS = 60 * 60 * 1000; // hourly
    async function runVerifiedExpirySweep() {
      try {
        const result = await prisma.user.updateMany({
          where: { isVerified: true, verifiedUntil: { not: null, lt: new Date() } },
          data: { isVerified: false },
        });
        if (result.count) console.log(`Expired ${result.count} verified tick(s).`);
      } catch (err) {
        console.error('Verified expiry sweep failed:', err);
      }
    }
    runVerifiedExpirySweep();
    setInterval(runVerifiedExpirySweep, VERIFIED_EXPIRY_INTERVAL_MS);

    const VIRAL_CHECK_INTERVAL_MS = 15 * 60 * 1000; // every 15 minutes
    async function runViralCheck() {
      try {
        await checkViralPosts();
      } catch (err) {
        console.error('Viral post check failed:', err);
      }
    }
    runViralCheck();
    setInterval(runViralCheck, VIRAL_CHECK_INTERVAL_MS);

    // Daily Strike reminder (owner order 2026-12-16): every 15
    // minutes, users whose last claim was 22-30h ago and who have not
    // claimed today get one push. First run is delayed so a deploy
    // never fires reminders during startup; the per-day marker makes
    // restarts safe. STRIKE_REMINDER_ENABLED=false is the kill switch.
    const STRIKE_REMINDER_INTERVAL_MS = 15 * 60 * 1000;
    async function runStrikeReminder() {
      try {
        await runStrikeReminderCycle();
      } catch (err) {
        console.error('Strike reminder cycle failed:', err);
      }
    }
    setTimeout(runStrikeReminder, 2 * 60 * 1000);
    setInterval(runStrikeReminder, STRIKE_REMINDER_INTERVAL_MS);

    // Welcome Back 100 Coins (owner order 2026-12-16): stamp users
    // inactive 7+ days as eligible for the one-time gift, in bounded
    // batches. WELCOME_BACK_ENABLED=false is the kill switch.
    async function runWelcomeBackStamp() {
      try {
        await runWelcomeBackStampCycle();
      } catch (err) {
        console.error('Welcome Back stamp cycle failed:', err);
      }
    }
    setTimeout(runWelcomeBackStamp, 3 * 60 * 1000);
    setInterval(runWelcomeBackStamp, STRIKE_REMINDER_INTERVAL_MS);

    if (aiAgentsEnabled) {
      // AI poster accounts: posting DISABLED by owner order 2026-12-01
      // (bots never post); the cycle still runs on a timer but no-ops.
      async function runPoster() {
        try {
          await runPosterCycle();
        } catch (err) {
          console.error('AI poster cycle failed:', err);
        }
      }
      // Small delay so startup isn't blocked, then every 4 hours
      setTimeout(runPoster, 2 * 60 * 1000);
      setInterval(runPoster, POSTER_CYCLE_MS);

      // AI agents like posts too (like real active users)
      async function runLikes() {
        try {
          await runLikeCycle();
        } catch (err) {
          console.error('AI like cycle failed:', err);
        }
      }
      setTimeout(runLikes, 10 * 60 * 1000);
      setInterval(runLikes, LIKE_CYCLE_MS);

      // AI outreach accounts — DISABLED by owner order 2026-12-01
      // (bots never message anyone); the cycle still runs but no-ops.
      async function runOutreach() {
        try {
          await runOutreachCycle();
        } catch (err) {
          console.error('AI outreach cycle failed:', err);
        }
      }
      setTimeout(runOutreach, 5 * 60 * 1000);
      setInterval(runOutreach, OUTREACH_CYCLE_MS);

      // AI engager accounts: like + comment + view only (owner order 2026-12-01,
      // no follows) like real users (every 3 hours)
      async function runEngagers() {
        try {
          await runEngagerCycle();
        } catch (err) {
          console.error('AI engager cycle failed:', err);
        }
      }
      setTimeout(runEngagers, 15 * 60 * 1000);
      setInterval(runEngagers, 3 * 60 * 60 * 1000);

      // AI engagers follow back — DISABLED by owner order 2026-12-01
      // (bots never follow); the cycle still runs but no-ops.
      async function runFollowBacks() {
        try {
          await runFollowBackCycle();
        } catch (err) {
          console.error('AI follow-back cycle failed:', err);
        }
      }
      setTimeout(runFollowBacks, 20 * 60 * 1000);
      setInterval(runFollowBacks, 60 * 60 * 1000);

      // AI engagers post original content — DISABLED by owner order
      // 2026-12-01 (bots never post); the cycle still runs but no-ops.
      async function runEngagerPosts() {
        try {
          await runEngagerPostCycle();
        } catch (err) {
          console.error('AI engager post cycle failed:', err);
        }
      }
      setTimeout(runEngagerPosts, 30 * 60 * 1000);
      setInterval(runEngagerPosts, 6 * 60 * 60 * 1000);

      // AI engagers watch reels + like/comment like real viewers (every 2 hours)
      async function runEngagerReels() {
        try {
          await runEngagerReelCycle();
        } catch (err) {
          console.error('AI engager reel cycle failed:', err);
        }
      }
      setTimeout(runEngagerReels, 45 * 60 * 1000);
      setInterval(runEngagerReels, 2 * 60 * 60 * 1000);

      // AI viewers watch reels: 100% view, 75% like, 25% comment (every 30 minutes)
      let viewerReelsRunning = false;
      async function runViewerReels() {
        if (viewerReelsRunning) return;
        viewerReelsRunning = true;
        try {
          await runViewerReelCycle();
        } catch (err) {
          console.error('AI viewer reel cycle failed:', err);
        } finally {
          viewerReelsRunning = false;
        }
      }
      setTimeout(runViewerReels, 20 * 60 * 1000);
      setInterval(runViewerReels, 30 * 60 * 1000);

      // AI viewers engage posts: 90% like, 35% comment (every 2 hours)
      async function runViewerPosts() {
        try {
          await runViewerPostCycle();
        } catch (err) {
          console.error('AI viewer post cycle failed:', err);
        }
      }
      setTimeout(runViewerPosts, 35 * 60 * 1000);
      setInterval(runViewerPosts, 2 * 60 * 60 * 1000);

      // AI viewers create daily posts — DISABLED by owner order 2026-12-01
      // (bots never post); the cycle still runs but no-ops.
      async function runViewerCreates() {
        try {
          await runViewerCreatePostCycle();
        } catch (err) {
          console.error('AI viewer create post cycle failed:', err);
        }
      }
      setTimeout(runViewerCreates, 50 * 60 * 1000);
      setInterval(runViewerCreates, 6 * 60 * 60 * 1000);

      // AI engagers post daily stories — DISABLED by owner order 2026-12-01
      // (bots never create stories); the cycle still runs but no-ops.
      async function runEngagerStories() {
        try {
          await runEngagerStoryCycle();
        } catch (err) {
          console.error('AI engager story cycle failed:', err);
        }
      }
      setTimeout(runEngagerStories, 60 * 60 * 1000);
      setInterval(runEngagerStories, 8 * 60 * 60 * 1000);

      // Welcome new users — DISABLED by owner order 2026-12-01
      // (bots never follow); the cycle still runs but no-ops.
      async function runWelcomeNewUsers() {
        try {
          await runNewUserWelcomeCycle();
        } catch (err) {
          console.error('AI engager welcome cycle failed:', err);
        }
      }
      setTimeout(runWelcomeNewUsers, 15 * 60 * 1000);
      setInterval(runWelcomeNewUsers, 30 * 60 * 1000);
    }

    const MESSAGE_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000; // daily
    async function runMessageCleanup() {
      try {
        const result = await cleanupExpiredMessages();
        if (result.deleted) console.log(`Cleaned up ${result.deleted} Messenger message(s) older than 30 days.`);
      } catch (err) {
        console.error('Messenger message cleanup failed:', err);
      }
    }
    runMessageCleanup();
    setInterval(runMessageCleanup, MESSAGE_CLEANUP_INTERVAL_MS);

    // Permanent data retention (owner-ordered 2026-10-21): daily sweep of
    // stale counting/log rows only — pings >7d, notifications >30d, expired
    // login codes, auth-failure logs >30d. Real content is never touched.
    // First run 5 minutes after start, then every 24 hours.
    const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000; // daily
    async function runRetention() {
      try {
        await runDataRetention();
      } catch (err) {
        console.error('Data retention cleanup failed:', err);
      }
    }
    setTimeout(runRetention, 5 * 60 * 1000);
    setInterval(runRetention, RETENTION_INTERVAL_MS);
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

start();
