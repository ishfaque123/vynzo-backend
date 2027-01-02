import { Request, Response, NextFunction } from 'express';
import { verifyToken, verifyTokenAllowExpired } from '../utils/jwt';
import { ApiError } from './errorHandler';
import { logAdminAction } from '../services/adminAuditLogService';
import { validateImpersonationSession } from '../services/impersonationSessionService';

// Deny-by-default read-only guard. Only audited side-effect-free GET routes
// are allowed. HEAD is denied (Express would run the GET handler), as are
// messages/settings/devices/accounts/payout-methods/share/achievements/
// usage/geo/admin and every write except Exit/logout. Notifications,
// issue-reports and settings/seo are also blocked: their GET handlers
// write (mark-read, schema DDL, singleton settings-row create).
// Dashboard is allowed: its two writes (referral activity, weekly
// achievement) are gated off in view mode in getMyDashboard, so the
// monetization page can load read-only.
const ALLOWED_READ_PATTERNS: RegExp[] = [
  /^\/api\/health$/,
  /^\/api\/auth\/me$/,
  /^\/api\/auth\/impersonation\/me$/,
  /^\/api\/users\/(me|me\/dashboard|me\/referral|me\/verification-request|me\/strikes|leaderboard|interests|search)$/,
  /^\/api\/users\/(?!(?:me|search|leaderboard|interests|achievements|settings|devices|accounts|admin|auth|messages|payout|methods|preferences|contacts|muted|notifications|blocks|close-friends|statuses|highlights|boosts|strike|tags|geo|usage|share|upload|welcome-back)$)[^/]+$/,
  /^\/api\/posts(\/content-mix|\/me\/favorites|\/me\/status|\/user\/[^/]+|\/(?!(?:content-mix|me|user)$)[^/]+)?$/,
  /^\/api\/comments\/[^/]+$/,
  /^\/api\/reels(\/config|\/public|\/me\/status|\/me\/favorites|\/user\/[^/]+|\/[^/]+\/public|\/[^/]+\/comments|\/(?!(?:config|public|me|user|download)$)[^/]+)?$/,
  /^\/api\/follows\/[^/]+\/(counts|status|followers|following)$/,
  /^\/api\/blocks(\/[^/]+\/status)?$/,
  /^\/api\/close-friends$/,
  /^\/api\/statuses$/,
  /^\/api\/highlights\/user\/[^/]+$/,
  /^\/api\/payout\/(earnings|earnings\/by-content|referrals|history)$/,
  /^\/api\/boosts\/(config|mine)$/,
  /^\/api\/strike\/(status|balance|tasks)$/,
  /^\/api\/tags\/[^/]+$/,
  /^\/api\/search$/,
  /^\/api\/suggestions\/friends$/,
  /^\/api\/friend-requests\/(incoming|outgoing|pending-count)$/,
  /^\/api\/house-ads\/feed$/,
];

// Normalize exactly once, safely. Malformed percent-encoding, backslashes,
// duplicate slashes, dot segments and matrix parameters can never turn a
// blocked route into an allowed-looking path: malformed input returns null
// and the guard denies it (Exit/logout exact paths excepted below).
export function normalizeGuardPath(rawPath: string): string | null {
  // Encoded separators can make Express and the guard disagree on segment
  // boundaries; never let them normalize into an allowed-looking path.
  if (/%2f|%5c/i.test(rawPath) || rawPath.includes('\\')) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(rawPath); } catch { return null; }
  if (decoded.includes('\0')) return null;
  const segments: string[] = [];
  for (const segment of decoded.replace(/\\/g, '/').split('/')) {
    const clean = segment.split(';')[0].toLowerCase();
    if (!clean) continue;
    // Dot segments are denied outright, never resolved: resolution is
    // exactly where guard/router disagreement hides a blocked route.
    if (clean === '.' || clean === '..') return null;
    segments.push(clean);
  }
  return '/' + segments.join('/');
}

export function isAllowedViewRead(method: string, rawPath: string): boolean {
  if (method !== 'GET') return false;
  const path = normalizeGuardPath(rawPath);
  return !!path && ALLOWED_READ_PATTERNS.some((p) => p.test(path));
}

export async function impersonationReadOnly(req: Request, _res: Response, next: NextFunction) {
  const token = req.cookies?.vynzo_auth_token || req.cookies?.vynzo_token;
  if (!token) return next();
  let payload;
  try { payload = verifyTokenAllowExpired(token); } catch { return next(); }
  if (!payload.isImpersonation) return next();

  const path = normalizeGuardPath(req.path);
  const isExit = req.method === 'POST' && path === '/api/auth/impersonate/stop';
  const isLogout = req.method === 'POST' && path === '/api/auth/logout';
  // Banner status must answer needsExit even when the session is revoked
  // or expired; blocking it here would hide the banner and Exit button.
  const isBannerMe = req.method === 'GET' && path === '/api/auth/impersonation/me';
  if (isExit || isLogout || isBannerMe) return next();
  if (!path) return next(new ApiError(400, 'MALFORMED_PATH', 'Malformed request path.'));

  // Expired signature-valid view tokens are treated as ended view sessions,
  // never as a normal/guest session.
  let expired = false;
  try { verifyToken(token); } catch { expired = true; }
  const valid = expired ? null : await validateImpersonationSession(payload.impersonationSessionId, payload.impersonatedBy, payload.userId, payload.impersonatedBySessionId).catch(() => null);
  if (!valid) return next(new ApiError(401, 'IMPERSONATION_REVOKED', 'This view session has ended. Exit or log in again.'));

  if (isAllowedViewRead(req.method, req.path)) return next();

  logAdminAction({ adminId: payload.impersonatedBy || 'unknown', action: 'user_impersonate_denied', targetUserId: payload.userId, details: `Blocked ${req.method} ${path} in read-only view mode.`, ipAddress: req.ip }).catch(() => {});
  return next(new ApiError(403, 'READ_ONLY_VIEW', 'Not available in view mode. This is a read-only admin view.'));
}
