// Admin impersonation ("Login as user") constants.
//
// The session cookie is httpOnly, so JavaScript cannot read the admin's own
// token to stash it aside. Instead, when an impersonation starts, the server
// keeps the admin token in a second httpOnly cookie under this name; the
// stop endpoint restores it as the session cookie. Both the impersonation
// token and the stashed admin token live at most ten minutes.
export const ADMIN_RESTORE_COOKIE_NAME = 'vynzo_admin_token';

// Impersonation tokens are deliberately short-lived: ten minutes, no refresh.
// After expiry the admin simply signs in again.
export const IMPERSONATION_TOKEN_TTL_MS = 10 * 60 * 1000;
export const IMPERSONATION_TOKEN_TTL = '10m';
// Cookies outlive the token/session by a grace window so an expired view
// still reaches /impersonation/me and Exit (needsExit + restore) instead of
// the browser silently dropping both cookies at the same instant. The
// token and server session still end at ten minutes; grace grants no read.
export const IMPERSONATION_COOKIE_TTL_MS = IMPERSONATION_TOKEN_TTL_MS + 5 * 60 * 1000;

// Second-Exit guard (Claude B1): cookies are shared across tabs, so after
// Tab A exits, the restore cookie is gone and the session cookie already
// holds the restored admin token. A second Exit from Tab B must then be a
// no-op; without this check it fell into the "no admin to restore" branch
// and cleared the restored admin session (forced logout). Only proceed
// when there is a restore cookie to act on, or the session cookie really
// is an impersonation token that must be revoked and cleared.
export function isImpersonationExitNoOp(
  adminRestoreToken: string | undefined | null,
  viewPayload: { isImpersonation?: unknown } | null | undefined,
): boolean {
  return !adminRestoreToken && !viewPayload?.isImpersonation;
}
