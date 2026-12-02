import rateLimit from 'express-rate-limit';

export const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  // BEST: Key by user ID for logged-in users, IP for guests.
  // Mobile carriers share public IPs (CGNAT) - per-IP limits block innocent users.
  // User-ID keying means each person gets their own limit, no matter the network.
  max: 5000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => req.user?.id ?? req.ip ?? 'unknown',
});

export const postCreateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  // Key by user ID (not IP): auth runs before this limiter, and mobile
  // carriers share IPs (CGNAT) so per-IP caps would block innocent users.
  keyGenerator: (req: any) => req.user?.id ?? req.ip ?? 'unknown',
  message: { success: false, error: { code: 'TOO_MANY_POSTS', message: 'You are posting too fast. Please try again later.' } },
});

export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: { code: 'TOO_MANY_REQUESTS', message: 'Too many attempts. Please wait a minute and try again.' } },
});

// Public top-reels list (sitemap + crawlers): cheap read-only GET, but
// unauthenticated, so it gets its own tighter per-IP cap on top of the
// global limiter. Keyed by IP only — no user is ever attached on this
// route. 300 requests per 15 minutes per IP is far above what a sitemap
// fetch needs (the frontend sitemap calls it a few times a day) while
// still capping abusive paging.
export const publicReelsLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => req.ip ?? 'unknown',
  message: { success: false, error: { code: 'TOO_MANY_REQUESTS', message: 'Too many requests. Please try again later.' } },
});

// Contact matching (POST /api/suggestions/contacts): each call can probe
// up to 1000 hashes, so the per-user cap is deliberately tight — 5 calls
// per hour is far above what onboarding needs (one import per session)
// while capping hash-probing abuse. Keyed by user ID (not IP): auth runs
// before this limiter, and mobile carriers share IPs (CGNAT).
export const suggestionContactLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => req.user?.id ?? req.ip ?? 'unknown',
  message: { success: false, error: { code: 'TOO_MANY_CONTACT_MATCHES', message: 'Too many contact checks. Please try again later.' } },
});

// Friend-request sends (POST /api/friend-requests): a request is a
// social action, not a bulk operation — 20 per hour per user is far
// above what onboarding or normal use needs (a handful of private
// accounts per session) while capping request spam. Keyed by user ID
// (not IP): auth runs before this limiter, and mobile carriers share
// IPs (CGNAT).
export const friendRequestSendLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => req.user?.id ?? req.ip ?? 'unknown',
  message: { success: false, error: { code: 'TOO_MANY_FRIEND_REQUESTS', message: 'You are sending friend requests too fast. Please try again later.' } },
});

// Friend-request actions (POST /:id/accept, POST /:id/decline,
// DELETE /:id): accepting or declining is a single tap per request,
// so 60 per hour per user is far above what any human does (even
// clearing a large inbox) while capping floods that would cause DB
// row-lock contention or spam the accept-notification path. Same
// per-user keying as the send limiter (auth runs first; CGNAT).
export const friendRequestActionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => req.user?.id ?? req.ip ?? 'unknown',
  message: { success: false, error: { code: 'TOO_MANY_FRIEND_ACTIONS', message: 'You are acting on friend requests too fast. Please try again later.' } },
});

// Guest-only cap on the main reel feed (Gemini review, 2026-11-29): GET
// /api/reels is now public, so it needs its own per-IP ceiling on top of
// the global limiter. 120 requests per minute per IP is far above what a
// human scrolling reels needs, while still capping abusive paging and
// scraping. Signed-in users SKIP this limiter entirely (it runs after
// optionalAuth, so req.user is set for them) — mobile users behind shared
// carrier NAT are never throttled by it; they still have the global
// limiter (5000 per 15 minutes, keyed by user id).
export const guestReelsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => req.ip ?? 'unknown',
  skip: (req: any) => !!req.user,
  message: { success: false, error: { code: 'TOO_MANY_REQUESTS', message: 'Too many requests. Please try again later.' } },
});
