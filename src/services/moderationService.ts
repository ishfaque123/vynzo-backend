import { prisma } from '../config/prisma';
import { ApiError } from '../middleware/errorHandler';
import { createNotification } from './notificationService';

// ---------------------------------------------------------------------------
// Comment auto-moderation (Cloudflare Workers AI — Llama Guard 3)
// ---------------------------------------------------------------------------
// Flow: comment posts normally -> this runs in the background a few seconds
// later -> if the comment is toxic/spam, it is deleted and the author gets a
// notification explaining why. Fail-open: if the AI call fails for any reason,
// the comment stays (we never delete on an error).
// ---------------------------------------------------------------------------

const CF_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID ?? '';
const CF_AI_TOKEN = process.env.CLOUDFLARE_AI_TOKEN ?? '';
const MODEL = '@cf/meta/llama-3.1-8b-instruct';

// Fast local pre-check: ONLY links count as spam (user-ordered 2026-10-16).
// No action on profanity, abuse, or any other text — only URLs trigger.
// Frianzo's own links are stripped before checking (never spam).
const BLOCKED_PATTERNS: RegExp[] = [
  // spam links (Frianzo's own links are stripped before this check)
  /https?:\/\/\S+/i,
];



function localCheck(content: string): string | null {
  // Frianzo's own links are NEVER spam — strip them before checking.
  // Allowed: frianzo.online (site + user post/reel links), and the official
  // Frianzo Play Store app link. Links to well-known platforms (YouTube,
  // Facebook, Instagram, TikTok, X, WhatsApp, Telegram) are also stripped
  // below — only links to other/unknown sites count as spam.
  const OWN_LINK_RE = /https?:\/\/(www\.)?frianzo\.online[^\s]*|https?:\/\/play\.google\.com\/store\/apps\/details\?id=com\.frianzo\.app[^\s]*/gi;
  // Whitelisted platform links are also NEVER spam — strip them too.
  // Optional subdomains (www., m., music., chat., ...) are allowed, but the
  // domain itself must be followed by /, ?, #, whitespace, or end-of-text,
  // so lookalikes (youtube.com.evil.com, fakeyoutube.com) are NOT stripped.
  const PLATFORM_LINK_RE = /https?:\/\/(?:(?:[a-z0-9-]+\.)*(?:youtube\.com|youtu\.be|facebook\.com|fb\.watch|instagram\.com|tiktok\.com|twitter\.com|x\.com|wa\.me|whatsapp\.com|t\.me)(?:[/?#]\S*)?|play\.google\.com\/store\/apps\/details(?:\?\S*)?)(?=\s|$)/gi;
  const contentWithoutOwnLinks = content.replace(OWN_LINK_RE, '').replace(PLATFORM_LINK_RE, '');
  for (const re of BLOCKED_PATTERNS) {
    if (re.test(contentWithoutOwnLinks)) {
      const m = contentWithoutOwnLinks.match(re);
      const hit = (m?.[0] ?? '').toLowerCase();
      if (/https?:\/\//i.test(hit)) {
        return 'spam or promotional links';
      }
      return 'abusive language';
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Promotion ranking demotion (owner order 2026-12-14)
// ---------------------------------------------------------------------------
// Posts/reels whose main purpose is promoting ANOTHER platform or app
// (Telegram / Instagram / Facebook / WhatsApp channels, third-party apps)
// or an investment / earning scheme must not get high Feed/Reels ranking.
// This is a RANKING factor only: nothing is deleted, hidden or blocked —
// the post stays on the profile, in search and at its direct link, it
// just scores lower in Feed/Reels. Normal business promotion (own shop,
// price, order, delivery) must NOT be demoted by mistake, so business
// signals guard the platform-link rules below. Scam/investment signals
// are never guarded: a "shop" that promises daily profit is a scheme.
//
// Returns a multiplier for the ranking score:
//   1    normal content (incl. normal business promotion)
//   0.85 other-platform link inside a long, substantive post, no CTA
//   0.75 mild third-party promotion (platform mention + call to action)
//   0.65 other-platform link with no business context
//   0.6  third-party site/app link + register/download call
//   0.55 other-platform link + explicit join/follow/download call
//   0.15 investment / earning-scheme promotion (strong demotion)
// Third-party platform promotion is only MILDLY demoted (owner rule,
// Claude false-positive advice 2026-12-14): a creator sharing their
// other-platform link still ranks, just below equivalent native posts.
// Only investment/scam promotion is strongly demoted. False-positive
// guards: scam-awareness/news/education posts that warn about schemes
// (instead of promoting them), local business/services, community and
// job posts, and mere platform mentions with no link/CTA are protected.
const PROMO_PLATFORM_LINK_RE =
  /(?:https?:\/\/)?(?:www\.|m\.)?(?:t\.me|telegram\.me|instagram\.com|facebook\.com|fb\.watch|fb\.com|wa\.me|whatsapp\.com|tiktok\.com|snapchat\.com|discord\.gg|youtube\.com\/(?:@|channel\/|c\/)|x\.com|twitter\.com)\b|tg:\/\/|play\.google\.com\/store\/apps\/details\?id=(?!com\.frianzo\.app\b)/i;
const PROMO_PLATFORM_MENTION_RE =
  /\b(?:telegram|instagram|insta\s?id|facebook|fb\s?page|whatsapp\s?(?:channel|group)|tiktok\s?id|snapchat)\b/i;
const PROMO_CTA_RE =
  /\b(?:join|follow|subscribe|visit|check\s?out|link\s?in\s?bio|download|install|register|sign\s?up|signup|dm\s?me|message\s?me|click\s?(?:the\s?)?link|join\s?karo|follow\s?karo|subscribe\s?karo|channel\s?join|group\s?join)\b/i;
// Strong scheme phrases, incl. Roman-Urdu spelling variants and the
// scheme brands that flooded Frianzo (2026-12-15 AdSense cleanup: the
// old patterns caught only 20/122 known scheme posts — "Dollars Kumain"
// and brand-only posts slipped through). Brand names alone are strong:
// nobody posts Nexifay/MegaAds except to promote the scheme, and the
// awareness guard above still protects warning posts about them.
const PROMO_SCAM_STRONG_RE =
  /(?:double\s?(?:your\s?)?money|guaranteed\s?(?:profit|income|return)|100%\s?profit|daily\s?(?:profit|earning|income)|earn\s?(?:money\s?)?(?:daily|online)|online\s?earning|ghar\s?(?:baithe|bethy|beth)\w*\s?(?:kama|kumain|kamain)|dollars?\s?(?:kumain|kamain|kamao)|paisa\s?kama|rozana\s?kama|investment\s?plan|invest\s?(?:and|&)\s?earn|deposit\s?bonus|sign\s?up\s?bonus|signup\s?bonus|referral\s?bonus|withdraw(?:al)?\s?(?:proof|received)|withdraw\s?received|payment\s?proof|trading\s?signals?|forex\s?signals?|crypto\s?profit|usdt\s?earning|color\s?trading|aviator\s?(?:game|hack|signal)|betting|casino|mlm\b|network\s?marketing\s?earning|task\s?(?:complete|kar)\w*\s?kama|nexifay|mega\s?ads|sogosocial|friendline|firedrops|drop\s?pk\b|free\s?earning|earning\s?app|earning\s?group|without\s?investment|zero\s?investment|no\s?investment\s?(?:work|earning)|earn\s?(?:unlim\w+\s?)?(?:dollars|rewards)|earn\s?from\s?binance|forex\s?trading\s?(?:vip|group|account)|ads\s?watch\w*\s?(?:kr|kar|karke)?\s?(?:dollars|earning|kumain|kamain)|نیکسیفائے|ارننگ کریں|روزانہ ودڈرال|com\.sogo\.social|com\.friend\.line|frindline|friend\s?line\s?erning|erning\s?app|online\s?(?:real\s?)?work\s?available|free\s?online\s?work|ads\s?earning|no\s?investment|ইনকাম)/i;
const PROMO_MONEY_WORDS: RegExp[] = [
  /\binvest(?:ment|ing)?\b/i, /\bprofit\b/i, /\bearn(?:ing|s)?\b/i,
  /\bdeposit\b/i, /\bwithdraw(?:al)?\b/i, /\btrading\b/i, /\bforex\b/i,
  /\bcrypto\b/i, /\busdt\b/i, /\bbinance\b/i, /\breferral\b/i,
  /\bbonus\b/i, /\bincome\b/i, /\bkama(?:o|ye|ein|na)\b/i, /\bpaisa\b/i,
];
const PROMO_BUSINESS_GUARD_RE =
  /\b(?:shop|store|restaurant|menu|price|order|delivery|sale|discount|available|booking|repair|service|biryani|burger|pizza|clothes|shoes|mobile\s?shop|clinic|doctor|salon|tailor|mechanic|plumber|electrician|tuition|academy|school|admission|bakery|grocery|pharmacy|photography|printing|hotel|transport|charity|donation|blood|missing|janaza|masjid|hiring|vacancy|naukri|salary)\b|\brs\.?\s?\d/i;
const PROMO_EXTERNAL_LINK_RE = /https?:\/\/\S+|www\.\S+\.\S+/i;
// Scam-awareness / news / education context: warning ABOUT a scheme is
// not promoting it. Only protects when there is no positive promotion
// call (join/download/register...) pushing the reader into it.
const PROMO_AWARENESS_RE =
  /\b(?:scam|fraud|dhoka|beware|alert|warning|bacho|bachao|bach\s?ke|mat\s?join|join\s?mat|don'?t\s?join|do\s?not\s?join|news|khabar|awareness|guide|tutorial|explained|seekho|learn|risk\s?warning|not\s?financial\s?advice|fake\s?app|fraud\s?app)\b/i;
// Positive promotion calls (stronger than a bare visit/check-out/dm).
const PROMO_STRONG_CTA_RE =
  /\b(?:join|follow|subscribe|download|install|register|sign\s?up|signup|link\s?in\s?bio|click\s?(?:the\s?)?link|join\s?karo|follow\s?karo|subscribe\s?karo|download\s?karo|channel\s?join|group\s?join)\b/i;

export function promotionDemotionFactor(rawText: string | null | undefined): number {
  if (!rawText) return 1;
  // Frianzo's own links are never promotion of another platform.
  const text = rawText
    .replace(/https?:\/\/(www\.)?frianzo\.online[^\s]*/gi, ' ')
    .replace(/https?:\/\/play\.google\.com\/store\/apps\/details\?id=com\.frianzo\.app[^\s]*/gi, ' ');
  if (!text.trim()) return 1;

  const platformLink = PROMO_PLATFORM_LINK_RE.test(text);
  const platformMention = PROMO_PLATFORM_MENTION_RE.test(text);
  // Negated calls ("join mat karo", "mat download karo") are warnings,
  // not promotion — strip them before CTA detection.
  const ctaText = text
    .replace(/\b(?:join|follow|subscribe|download|install|register)\s+(?:mat|na|nahi)\b/gi, ' ')
    .replace(/\b(?:mat|na)\s+(?:join|follow|subscribe|download|install|register)\b/gi, ' ');
  const cta = PROMO_CTA_RE.test(ctaText);
  const strongCta = PROMO_STRONG_CTA_RE.test(ctaText);
  const awareness = PROMO_AWARENESS_RE.test(text);
  // Business guard reads words only: URLs contain words like "store"
  // (play.google.com/store/...) that must not trigger the guard.
  const business = PROMO_BUSINESS_GUARD_RE.test(text.replace(/\S+\.\S+/g, ' '));
  const moneyCount = PROMO_MONEY_WORDS.filter((re) => re.test(text)).length;
  // A long, substantive post that merely references an other-platform
  // link (article, story, discussion) is not mainly promotion.
  const substantive = text.trim().split(/\s+/).length >= 40;

  // Warning about a scheme / reporting news / teaching with risk
  // context is protected, unless it also pushes a join/download/
  // register call (a promotion dressed as a warning still demotes).
  if (awareness && !strongCta) return 1;

  // Frianzo's own monetization announcements are not a third-party
  // scheme. Only when no outside platform/link is being pushed — a
  // scam borrowing the Frianzo name with a Telegram link still counts.
  if (/\bfrianzo\b/i.test(text) && !platformLink && !PROMO_EXTERNAL_LINK_RE.test(text)) return 1;

  // Investment / earning schemes: strongest demotion, business guard
  // does not apply (a scheme dressed as a shop is still a scheme).
  if (PROMO_SCAM_STRONG_RE.test(text)) return 0.15;
  // Money-word counting alone can hit honest business copy ("bonus",
  // "deposit", "profit" in a shop post) and finance news/education, so
  // business-guarded and awareness-context posts are only demoted by
  // the strong scheme phrases above.
  if (!business && !awareness && moneyCount >= 2 && (platformLink || cta || PROMO_EXTERNAL_LINK_RE.test(text))) return 0.15;
  if (!business && !awareness && moneyCount >= 3) return 0.15;

  // Normal business / local service / community promotion is protected
  // from here on. A mere platform mention with no link and no call to
  // action ("Facebook down hai") is discussion, never demoted.
  if (business) return 1;

  // Third-party platform promotion: mild demotion only.
  if (platformLink && cta) return 0.55;
  if (platformLink) return substantive ? 0.85 : 0.65;
  if (platformMention && cta) return 0.75;
  // Third-party site/app promotion without a named platform.
  if (PROMO_EXTERNAL_LINK_RE.test(text) && /\b(?:join|register|sign\s?up|signup|download|install)\b/i.test(text)) return 0.6;
  return 1;
}

// A followed author gets a 0.85 floor ONLY for the mild categories
// (platform link alone 0.65, mention + CTA 0.75, substantive post
// 0.85): the viewer chose to follow them, so a passing reference to
// another platform should barely demote. Explicit platform promotion
// with a strong call to action (0.55) and third-party signup/download
// promotion (0.6) keep their full demotion even from followed authors,
// and investment/scam promotion (0.15) is never floored.
// Owner order 2026-12-15 (final): strong scheme content (factor 0.15)
// is hidden from EVERYONE, including its owner — as if deleted. Mild
// promotion (0.55-0.85), normal business and scam-awareness content
// are unaffected. Read paths filter with this; nothing is hard-deleted
// from the database, so a false positive can be restored by policy.
export function isStrongSchemeContent(rawText: string | null | undefined): boolean {
  return promotionDemotionFactor(rawText) === 0.15;
}

export function followedPromotionFactor(rawFactor: number, followed: boolean): number {
  if (!followed) return rawFactor;
  return rawFactor === 0.65 || rawFactor === 0.75 || rawFactor === 0.85
    ? Math.max(rawFactor, 0.85)
    : rawFactor;
}

async function aiCheck(content: string): Promise<ToxicityResult> {
  if (!CF_ACCOUNT_ID || !CF_AI_TOKEN) {
    console.warn('[moderation] Cloudflare AI not configured, skipping AI check');
    return { toxic: false };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/${MODEL}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${CF_AI_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: [
            { role: 'system', content:
                'You are a content moderator for a social media app (like Facebook/Instagram). Classify the user comment as VIOLATION or OK. ' +
                'Mark VIOLATION ONLY for CLEAR cases of: severe profanity/swear words, slurs, hate speech (targeting race/religion/gender), sexual/explicit language, ' +
                'threats of violence, harassment/bullying. ' +
                'NEVER mark a comment as spam for its TEXT — only links/URLs count as spam, and those are handled separately. Normal text comments are NEVER spam. ' +
                'When in doubt, mark OK — do NOT flag borderline or mild content. ' +
                'Links to frianzo.online (our own site) and play.google.com/store/apps/details?id=com.frianzo.app are ALWAYS OK, never a violation. ' +
                'Mark OK for: mild words like idiot/stupid/dumb, disagreements, criticism, sarcasm, normal conversation, emojis, short reactions like "nice", "wow", "haha". ' +
                'Reply with OK if fine, or VIOLATION followed by a 2-4 word reason and severity, like "VIOLATION: profanity | SEVERITY: medium". ' +
                'Severity guide: critical = threats of violence, child-safety issues, violent extremism; ' +
                'high = hate speech, explicit sexual content; medium = severe profanity, harassment/bullying; low = mild/borderline (will be ignored). ' +
                'Reply with ONLY that, nothing else.' },
            { role: 'user', content: content.slice(0, 500) },
          ],
        }),
        signal: controller.signal,
      }
    );
    if (!res.ok) { console.error('[moderation] Workers AI error', res.status); return { toxic: false }; }
    const data: any = await res.json();
    const text: string = (data?.result?.response ?? '').trim();
    if (/^violation/i.test(text)) {
      const afterColon = text.split(':').slice(1).join(':');
      const parts = afterColon.split('|').map((x) => x.trim());
      const reason = (parts[0]?.toLowerCase() || 'community guidelines violation').slice(0, 60);
      const sevMatch = /severity\s*:\s*(low|medium|high|critical)/i.exec(text);
      const severity = (sevMatch?.[1]?.toLowerCase() || 'medium') as 'low' | 'medium' | 'high' | 'critical';
      return { toxic: true, reason, severity };
    }
    return { toxic: false };
  } catch (err) { console.error('[moderation] AI check failed (fail-open)', err); return { toxic: false }; }
  finally { clearTimeout(timer); }
}

export type Severity = 'low' | 'medium' | 'high' | 'critical';
export interface ToxicityResult { toxic: boolean; reason?: string; severity?: Severity }

function severityFromReason(reason: string): Severity {
  const r = reason.toLowerCase();
  if (/threat|kill|die|murder|bomb|terror|child|rape/.test(r)) return 'critical';
  if (/hate|slur|racist|sexual|nude|porn/.test(r)) return 'high';
  return 'medium';
}

export async function checkCommentToxicity(content: string): Promise<ToxicityResult> {
  // User-ordered 2026-10-16: ONLY links are spam. No AI check, no profanity check.
  // Text like "fuck you" etc. gets NO action.
  const localReason = localCheck(content);
  if (localReason) return { toxic: true, reason: localReason, severity: severityFromReason(localReason) };
  return { toxic: false };
}

// Removal is delayed 5-10 minutes (not instant) so it doesn't feel like instant censorship.
function removalDelayMs(): number {
  return 5 * 60 * 1000 + Math.random() * 5 * 60 * 1000;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Ensure moderation enum values exist on notifications.type + the restriction column.
// Safe + idempotent: only ADDs, never removes/alters.
let enumReady = false;
async function ensureCommentRemovedType() {
  if (enumReady) return;
  try {
    const rows: any[] = await prisma.$queryRawUnsafe(
      `SELECT COLUMN_TYPE AS columnType FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'notifications' AND COLUMN_NAME = 'type'`
    );
    const columnType: string = rows[0]?.columnType ?? '';
    if (columnType && (!columnType.includes("'comment_removed'") || !columnType.includes("'post_removed'") || !columnType.includes("'reel_removed'") || !columnType.includes("'messaging_restricted'"))) {
      const values: string[] = columnType.match(/'[^']+'/g) ?? [];
      for (const v of ["'comment_removed'", "'post_removed'", "'reel_removed'", "'messaging_restricted'"]) {
        if (!values.includes(v)) values.push(v);
      }
      await prisma.$executeRawUnsafe(`ALTER TABLE notifications MODIFY COLUMN type ENUM(${values.join(',')}) NOT NULL`);
      console.log('[moderation] ensured removal notification types');
    }
  } catch (err) {
    console.error('[moderation] enum ensure failed', err);
  }
  enumReady = true;
}

/**
 * Background moderation for a freshly created post.
 * Deletes the post + notifies the author if it violates guidelines. Never throws.
 */
export async function moderatePost(postId: string): Promise<void> {
  try {
    const post = await prisma.post.findUnique({ where: { id: postId }, select: { id: true, userId: true, content: true } });
    if (!post || !post.content?.trim()) return;
    const { toxic, reason } = await checkCommentToxicity(post.content);
    if (!toxic) return;
    await sleep(removalDelayMs()); // delayed removal, not instant
    const stillThere = await prisma.post.findUnique({ where: { id: postId }, select: { id: true } });
    if (!stillThere) return;
    await prisma.post.delete({ where: { id: postId } });
    console.log(`[moderation] deleted violating post ${postId} (${reason})`);
    await ensureCommentRemovedType();
    await createNotification({ userId: post.userId, type: 'post_removed' as any, postId: post.id, detail: reason, reaction: reason });
  } catch (err) { console.error('[moderation] moderatePost failed', err); }
}

/**
 * Background moderation for a freshly published reel (caption check).
 * Deletes the reel + notifies the author if it violates guidelines. Never throws.
 */
export async function moderateReel(reelId: string): Promise<void> {
  try {
    const reel = await prisma.reel.findUnique({ where: { id: reelId }, select: { id: true, userId: true, caption: true } });
    if (!reel || !reel.caption?.trim()) return;
    const { toxic, reason } = await checkCommentToxicity(reel.caption);
    if (!toxic) return;
    await sleep(removalDelayMs()); // delayed removal, not instant
    const stillThere = await prisma.reel.findUnique({ where: { id: reelId }, select: { id: true } });
    if (!stillThere) return;
    await prisma.reel.delete({ where: { id: reelId } });
    console.log(`[moderation] deleted violating reel ${reelId} (${reason})`);
    await ensureCommentRemovedType();
    await createNotification({ userId: reel.userId, type: 'reel_removed' as any, detail: reason, reaction: reason });
  } catch (err) { console.error('[moderation] moderateReel failed', err); }
}

/**
 * Ensure all moderation schema objects exist (safe CREATE/ADD only).
 * Called on server startup.
 */
export async function ensureModerationSchema() {
  try {
    // 1. message_restricted_until column on users
    await ensureRestrictColumn();
    // 2. chat_abuse_strikes table - already exists in production, skip creation
    // (FK type mismatch on some DBs caused crashes; table is managed separately)
    console.log('[moderation] skipping chat_abuse_strikes creation (exists)');

    // 3. interests columns for reels personalization (robust: check information_schema first)
    const ensureColumn = async (table: string, column: string, definition: string) => {
      const exists = await prisma.$queryRawUnsafe<Array<{ cnt: bigint }>>(
        'SELECT COUNT(*) as cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        table, column
      );
      if (Number(exists[0]?.cnt || 0) === 0) {
        await prisma.$executeRawUnsafe(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
        console.log(`[moderation] added column ${table}.${column}`);
      }
    };
    await ensureColumn('reels', 'category', 'VARCHAR(50) NULL');
    await ensureColumn('users', 'interests', 'JSON NULL');
    await ensureColumn('users', 'not_interested', 'JSON NULL');
    await ensureColumn('reels', 'category', 'VARCHAR(50) NULL');
    await ensureColumn('post_views', 'watch_sec', 'INT NOT NULL DEFAULT 0');

    // Verify interests columns (fail fast only for these - they're critical for app)
    const critical = [
      ['users', 'interests'],
      ['users', 'not_interested'],
      ['reels', 'category'],
    ] as const;
    for (const [table, column] of critical) {
      const check = await prisma.$queryRawUnsafe<Array<{ cnt: bigint }>>(
        'SELECT COUNT(*) as cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        table, column
      );
      if (Number(check[0]?.cnt || 0) === 0) {
        throw new Error(`FATAL: Required column ${table}.${column} could not be created. Refusing to start.`);
      }
    }
    // 4. ai_agents table for AI commenter agents
    try {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS \`ai_agents\` (
        \`id\` VARCHAR(36) NOT NULL PRIMARY KEY,
        \`name\` VARCHAR(255) NOT NULL,
        \`username\` VARCHAR(255) NOT NULL UNIQUE,
        \`user_id\` VARCHAR(36) NULL UNIQUE,
        \`gender\` VARCHAR(50) NOT NULL DEFAULT 'neutral',
        \`personality\` TEXT NOT NULL,
        \`system_prompt\` TEXT NOT NULL,
        \`is_active\` BOOLEAN NOT NULL DEFAULT TRUE,
        \`created_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
      )`);
    } catch (e: any) {
      console.error('[moderation] ai_agents table skipped:', e.message?.substring(0, 100));
    }
    // Seed AI agents — only when AI agents are enabled (default off).
    // These are fake commenter accounts; see AI_AGENTS_ENABLED in server.ts.
    if (process.env.AI_AGENTS_ENABLED === 'true') {
      // Seed AI agents (links to existing @Fazeela and @mrbeast accounts)
      try {
        const { seedAIAgents } = await import('./aiAgentService');
        await seedAIAgents();
      } catch (e: any) {
        console.error('[moderation] AI seed skipped:', e.message?.substring(0, 100));
      }

      // Seed additional commenter agents (idempotent upsert — Phase 1: @sameer)
      try {
        const { seedCommenterAgents } = await import('./aiAgentService');
        await seedCommenterAgents();
      } catch (e: any) {
        console.error('[moderation] AI commenter seed skipped:', e.message?.substring(0, 100));
      }
    }

    console.log('[moderation] schema ensured and verified');
  } catch (err) {
    console.error('[moderation] schema ensure failed', err);
    throw err;
  }
}

/**
 * Ensure the message_restricted_until column exists on users (safe ADD only).
 */
let restrictColReady = false;
export async function ensureRestrictColumn() {
  if (restrictColReady) return;
  try {
    const rows: any[] = await prisma.$queryRawUnsafe(
      `SELECT COUNT(*) AS c FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'message_restricted_until'`
    );
    if (Number(rows[0]?.c ?? 0) === 0) {
      await prisma.$executeRawUnsafe(`ALTER TABLE users ADD COLUMN message_restricted_until DATETIME(3) NULL`);
      console.log('[moderation] added message_restricted_until column');
    }
  } catch (err) { console.error('[moderation] restrict column ensure failed', err); }
  restrictColReady = true;
}

/**
 * Background moderation for a freshly posted comment.
 * Deletes the comment + notifies the author if toxic. Never throws.
 */
export async function moderateComment(commentId: string): Promise<void> {
  try {
    const comment = await prisma.comment.findUnique({
      where: { id: commentId },
      select: { id: true, userId: true, content: true, postId: true },
    });
    if (!comment || !comment.content?.trim()) return; // already deleted or empty

    const { toxic, reason, severity } = await checkCommentToxicity(comment.content);
    if (!toxic) return;

    // Low severity (mild/borderline): don't delete, don't warn — too many false positives
    // (user-ordered 2026-10-16: normal comments were getting warnings)
    if (severity === 'low') {
      console.log(`[moderation] low-severity comment ${commentId} ignored (no action)`);
      return;
    }

    await sleep(removalDelayMs()); // delayed removal (5-10 min), not instant
    // Re-check existence (user may have deleted it meanwhile)
    const stillThere = await prisma.comment.findUnique({ where: { id: commentId }, select: { id: true } });
    if (!stillThere) return;

    await prisma.comment.delete({ where: { id: commentId } });
    console.log(`[moderation] deleted toxic comment ${commentId} (${reason})`);

    await ensureCommentRemovedType();
    await createNotification({
      userId: comment.userId,
      type: 'comment_removed',
      postId: comment.postId ?? undefined, // tap -> opens the post it was on
      detail: reason, // stored + shown in-app and in push
      reaction: reason, // push text slot
    });
  } catch (err) {
    console.error('[moderation] moderateComment failed', err);
  }
}

/**
 * Background moderation for a Messenger chat message.
 * Policy: abusive language -> escalating messaging restrictions with reason.
 *   1st offense: 48 hours messaging ban
 *   2nd offense: 7 days messaging ban
 *   serious (high severity): 30 days messaging ban
 *   very serious (critical: threats, child safety, extremism): permanent account suspension
 * On restriction: all of the offender's conversations are deleted.
 * Never throws.
 */
export async function moderateChatMessage(messageId: string): Promise<void> {
  try {
    const msg = await prisma.message.findUnique({
      where: { id: messageId },
      select: { id: true, senderId: true, content: true, conversationId: true },
    });
    if (!msg || !msg.content?.trim()) return;

    const { toxic, reason, severity } = await checkCommentToxicity(msg.content);
    if (!toxic) return;

    // Low severity (mild/borderline, incl. emojis): no action — too many false positives
    // (user-ordered 2026-10-16: emojis should never be spam in Messenger)
    if (severity === 'low') {
      console.log(`[moderation] low-severity chat message ${messageId} ignored (no action)`);
      return;
    }
    const sev: Severity = severity || 'medium';

    await ensureRestrictColumn();

    // Count prior strikes (last 180 days)
    const since = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000);
    const priorStrikes = await prisma.chatAbuseStrike.count({
      where: { userId: msg.senderId, createdAt: { gte: since } },
    });

    // Decide action
    let action: string;
    let restrictedUntil: Date | null = null;
    let suspend = false;
    if (sev === 'critical') {
      action = 'SUSPENDED';
      suspend = true;
    } else if (sev === 'high') {
      action = 'RESTRICTED_30D';
      restrictedUntil = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    } else if (priorStrikes === 0) {
      action = 'RESTRICTED_48H';
      restrictedUntil = new Date(Date.now() + 48 * 60 * 60 * 1000);
    } else if (priorStrikes === 1) {
      action = 'RESTRICTED_7D';
      restrictedUntil = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    } else {
      action = 'RESTRICTED_30D';
      restrictedUntil = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    }

    // Record the strike
    await prisma.chatAbuseStrike.create({
      data: { userId: msg.senderId, severity: sev, reason: reason || 'abusive language', messageId: msg.id, action },
    });

    // Apply restriction or suspension
    if (suspend) {
      await prisma.user.update({ where: { id: msg.senderId }, data: { accountStatus: 'suspended' } });
    } else {
      await prisma.user.update({ where: { id: msg.senderId }, data: { messageRestrictedUntil: restrictedUntil } });
    }
    console.log(`[moderation] chat abuse: ${action} for user ${msg.senderId} (${reason}, severity=${sev})`);

    // Delete all conversations of the offender
    const participations = await prisma.conversationParticipant.findMany({
      where: { userId: msg.senderId },
      select: { conversationId: true },
    });
    for (const part of participations) {
      try {
        await prisma.conversation.delete({ where: { id: part.conversationId } });
      } catch { /* already gone */ }
    }
    console.log(`[moderation] deleted ${participations.length} conversations for ${msg.senderId}`);

    // Notify with reason
    await ensureCommentRemovedType();
    const reasonText = reason || 'abusive language';
    const detail = suspend
      ? `permanent account suspension for ${reasonText}`
      : `messaging restricted for ${action === 'RESTRICTED_48H' ? '48 hours' : action === 'RESTRICTED_7D' ? '7 days' : '30 days'} for ${reasonText}`;
    await createNotification({
      userId: msg.senderId,
      type: 'messaging_restricted' as any,
      detail,
      reaction: detail,
    });
  } catch (err) {
    console.error('[moderation] moderateChatMessage failed', err);
  }
}

// ---------------------------------------------------------------------------
// Report limits (user-ordered 2026-11-26)
// ---------------------------------------------------------------------------
// One report per user per calendar month, counted across ALL five report
// tables (posts, users, comments, reels, reel comments). The window is the
// UTC calendar month. Re-reporting the same item never consumes quota: the
// duplicate check (or the upsert's existing-row path) runs before this
// helper in every report service, so this only runs when a genuinely new
// report row is about to be created. No strike system (owner order).
// ---------------------------------------------------------------------------

// Exact user-facing messages (professional English, verbatim everywhere):
// the monthly-limit message is thrown here; the details-required message is
// used by the report Zod schemas in the controllers.
export const REPORT_DETAILS_REQUIRED_MESSAGE = "Please describe the issue when you choose 'Other'.";
export const MONTHLY_REPORT_LIMIT_MESSAGE = 'You have already filed a report this month. You can file another report next month.';

export async function assertMonthlyReportAllowance(userId: string): Promise<void> {
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const nextMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const window = { gte: monthStart, lt: nextMonthStart };
  const [posts, users, comments, reels, reelComments] = await Promise.all([
    prisma.report.count({ where: { reporterId: userId, createdAt: window } }),
    prisma.userReport.count({ where: { reporterId: userId, createdAt: window } }),
    prisma.commentReport.count({ where: { reporterId: userId, createdAt: window } }),
    prisma.reelReport.count({ where: { reporterId: userId, createdAt: window } }),
    prisma.reelCommentReport.count({ where: { reporterId: userId, createdAt: window } }),
  ]);
  if (posts + users + comments + reels + reelComments >= 1) {
    throw new ApiError(429, 'MONTHLY_REPORT_LIMIT', MONTHLY_REPORT_LIMIT_MESSAGE);
  }
}
