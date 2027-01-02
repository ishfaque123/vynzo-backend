import { Request, Response, NextFunction } from 'express';
import { sendSuccess } from '../utils/ApiResponse';
import { switchAccountSchema } from '../utils/validators/authValidators';
import {
  loginWithGoogleCode,
  loginWithGoogleIdToken,
  getSavedAccounts,
  switchAccount,
  loginWithEmail,
} from '../services/authService';
import { requestEmailVerification, consumeEmailVerification } from '../services/emailVerificationService';
import { extractRequestMeta } from '../services/deviceSessionService';
import { getGoogleAuthUrl } from '../config/googleAuth';
import { toPrivateProfile, maskPrivateProfileForView } from '../services/userService';
import { prisma } from '../config/prisma';
import { env } from '../config/env';
import { ApiError } from '../middleware/errorHandler';
import { logAuthFailure } from '../services/authFailureLogService';
import { validateImpersonationSession, revokeImpersonationSession, revokeAdminImpersonations } from '../services/impersonationSessionService';
import { verifyToken, verifyTokenAllowExpired } from '../utils/jwt';
import { ADMIN_RESTORE_COOKIE_NAME, isImpersonationExitNoOp } from '../config/impersonation';

// The API now runs on the custom api.frianzo.online domain, so the auth
// cookies can safely be scoped to the Frianzo parent domain. This keeps the
// browser on one consistent cookie scope instead of mixing old host-only and
// domain-scoped session cookies.
export const AUTH_COOKIE_NAME = 'vynzo_auth_token';
const LEGACY_AUTH_COOKIE_NAME = 'vynzo_token';

export const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  domain: '.frianzo.online',
  path: '/',
  maxAge: 7 * 24 * 60 * 60 * 1000,
};

const DEVICE_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  domain: '.frianzo.online',
  path: '/',
  maxAge: 30 * 24 * 60 * 60 * 1000,
};

function clearAuthCookies(res: Response) {
  // Clear the current host-only cookie, the current explicit API-host cookie,
  // and the older parent-domain cookie variants before issuing the fresh
  // session. This prevents duplicate vynzo_token cookies from making the
  // browser send an older account session after Google account selection.
  for (const domain of [undefined, 'api.frianzo.online', '.frianzo.online']) {
    const options = {
      secure: true,
      sameSite: 'none' as const,
      path: '/',
      ...(domain ? { domain } : {}),
    };
    res.clearCookie(AUTH_COOKIE_NAME, options);
    res.clearCookie(LEGACY_AUTH_COOKIE_NAME, options);
    res.clearCookie('vynzo_device', options);
  }
}

export async function googleLoginStart(req: Request, res: Response) {
  const forceSelect = req.query.switch === '1';
  const mobileApp = req.query.app === '1';
  res.redirect(getGoogleAuthUrl(forceSelect, mobileApp));
}

export async function googleCallback(req: Request, res: Response) {
  const code = req.query.code as string | undefined;
  const mobileApp = req.query.state === 'frianzo_mobile';

  if (!code) {
    console.error('[google_callback] no code; google error:', req.query.error || 'none');
    if (mobileApp) {
      return res.redirect('frianzo://oauth/callback?error=google_auth_failed');
    }
    return res.redirect(`${env.frontendUrl}/login?error=google_auth_failed`);
  }

  try {
    const meta = extractRequestMeta(req);
    const result = await loginWithGoogleCode(code, req.cookies?.vynzo_device, meta);

    if (mobileApp) {
      const params = new URLSearchParams({
        token: result.token,
        device: result.deviceToken,
        newUser: result.isNewUser ? '1' : '0',
      });
      return res.redirect(`frianzo://oauth/callback?${params.toString()}`);
    }

    clearAuthCookies(res);
    res.cookie(AUTH_COOKIE_NAME, result.token, COOKIE_OPTIONS);
    res.cookie('vynzo_device', result.deviceToken, DEVICE_COOKIE_OPTIONS);

    res.redirect(`${env.frontendUrl}${result.isNewUser ? '/profile-setup' : '/'}`);
  } catch (err) {
    const reason =
      err instanceof ApiError
        ? `${err.code}: ${err.message}`
        : err instanceof Error
          ? err.message
          : String(err);
    console.error('[google_callback] failed:', reason);
    await logAuthFailure({
      platform: mobileApp ? 'webview' : 'web',
      stage: 'google_callback',
      code: err instanceof ApiError ? err.code : 'GOOGLE_AUTH_FAILED',
      message: err instanceof Error ? err.message : 'Google authentication failed.',
      userAgent: req.get('user-agent'),
      ipAddress: req.ip,
    });
    if (mobileApp) {
      // Suspended-account gate (2026-12-01): distinct error so the app can
      // show the suspended screen instead of the generic login failure.
      const error = err instanceof ApiError && err.code === 'ACCOUNT_SUSPENDED' ? 'account_suspended' : 'google_auth_failed';
      return res.redirect(`frianzo://oauth/callback?error=${error}`);
    }
    // Suspended-account gate (2026-12-01): distinct error so the frontend
    // can show the suspended screen instead of the generic login failure.
    const error = err instanceof ApiError && err.code === 'ACCOUNT_SUSPENDED' ? 'account_suspended' : 'google_auth_failed';
    res.redirect(`${env.frontendUrl}/login?error=${error}`);
  }
}

export function googleNativeConfig(_req: Request, res: Response) {
  return sendSuccess(res, { clientId: env.googleClientId });
}

export async function googleNativeLogin(req: Request, res: Response, next: NextFunction) {
  try {
    const { idToken, nonce, deviceToken } = req.body as {
      idToken?: string;
      nonce?: string;
      deviceToken?: string;
    };

    if (!idToken || !nonce) {
      throw new ApiError(400, 'GOOGLE_CREDENTIAL_REQUIRED', 'Google credential is required.');
    }

    const meta = extractRequestMeta(req);
    const result = await loginWithGoogleIdToken(
      idToken,
      nonce,
      deviceToken,
      meta,
    );

    // Google native login previously returned { token } but set NO auth
    // cookie and stripped the user, so the cookie-only native app's
    // follow-up GET /api/auth/me ran unauthenticated and bounced straight
    // back to the login screen. Mirror verifyEmailCode exactly: clear stale
    // cookies, set vynzo_auth_token + vynzo_device, and return the user.
    // The token is still returned as a fallback for clients that can store it.
    clearAuthCookies(res);
    res.cookie(AUTH_COOKIE_NAME, result.token, COOKIE_OPTIONS);
    res.cookie('vynzo_device', result.deviceToken, DEVICE_COOKIE_OPTIONS);

    return sendSuccess(res, {
      user: toPrivateProfile(result.user),
      token: result.token,
      deviceToken: result.deviceToken,
      isNewUser: result.isNewUser,
    });
  } catch (err) {
    await logAuthFailure({
      platform: 'android',
      stage: 'google_native_login',
      code: err instanceof ApiError ? err.code : 'GOOGLE_NATIVE_LOGIN_FAILED',
      message: err instanceof Error ? err.message : 'Google native authentication failed.',
      email: typeof req.body?.email === 'string' ? req.body.email : undefined,
      appVersion: req.get('x-app-version'),
      userAgent: req.get('user-agent'),
      ipAddress: req.ip,
    });
    next(err);
  }
}


export async function requestEmailCode(req: Request, res: Response, next: NextFunction) {
  try {
    const { email } = req.body as { email?: string };
    if (!email) throw new ApiError(400, 'EMAIL_REQUIRED', 'Email is required.');
    await requestEmailVerification(email);
    return sendSuccess(res, { sent: true });
  } catch (err) {
    next(err);
  }
}

export async function verifyEmailCode(req: Request, res: Response, next: NextFunction) {
  try {
    const { email, code, deviceToken } = req.body as {
      email?: string;
      code?: string;
      deviceToken?: string;
    };
    if (!email || !code) {
      throw new ApiError(400, 'VERIFICATION_REQUIRED', 'Email and verification code are required.');
    }

    const verifiedEmail = await consumeEmailVerification(email, code);
    const meta = extractRequestMeta(req);
    const result = await loginWithEmail(verifiedEmail, deviceToken || req.cookies?.vynzo_device, meta);

    clearAuthCookies(res);
    res.cookie(AUTH_COOKIE_NAME, result.token, COOKIE_OPTIONS);
    res.cookie('vynzo_device', result.deviceToken, DEVICE_COOKIE_OPTIONS);

    return sendSuccess(res, {
      user: toPrivateProfile(result.user),
      isNewUser: result.isNewUser,
      deviceToken: result.deviceToken,
    });
  } catch (err) {
    next(err);
  }
}

export async function getMe(req: Request, res: Response, next: NextFunction) {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    const profile = toPrivateProfile(user);
    sendSuccess(res, { user: req.user!.isImpersonation ? maskPrivateProfileForView(profile) : profile });
  } catch (err) {
    next(err);
  }
}

export async function getAccounts(req: Request, res: Response, next: NextFunction) {
  try {
    const accounts = await getSavedAccounts(req.cookies?.vynzo_device);
    sendSuccess(res, { accounts });
  } catch (err) {
    next(err);
  }
}

export async function switchSavedAccount(req: Request, res: Response, next: NextFunction) {
  try {
    const { accountId } = switchAccountSchema.parse(req.body);
    const result = await switchAccount(accountId, req.cookies?.vynzo_device);

    clearAuthCookies(res);
    res.cookie(AUTH_COOKIE_NAME, result.token, COOKIE_OPTIONS);
    // Re-set the device cookie: clearAuthCookies() wipes it, and without it
    // the next /accounts call returns [] ("No saved accounts yet").
    if (req.cookies?.vynzo_device) {
      res.cookie('vynzo_device', req.cookies.vynzo_device, DEVICE_COOKIE_OPTIONS);
    }
    sendSuccess(res, { user: toPrivateProfile(result.user) });
  } catch (err) {
    next(err);
  }
}

export async function savePublicKeyHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { publicKey } = req.body as { publicKey?: string };
    if (!publicKey) throw new ApiError(400, 'NO_KEY', 'publicKey is required.');
    await prisma.user.update({ where: { id: req.user!.id }, data: { publicKey } });
    sendSuccess(res, { saved: true });
  } catch (err) {
    next(err);
  }
}

function clearRestoreCookie(res: Response) {
  for (const domain of [undefined, 'api.frianzo.online', '.frianzo.online']) {
    res.clearCookie(ADMIN_RESTORE_COOKIE_NAME, { secure: true, sameSite: 'none' as const, path: '/', ...(domain ? { domain } : {}) });
  }
}

export async function getImpersonationMe(req: Request, res: Response) {
  const token = req.cookies?.vynzo_auth_token || req.cookies?.vynzo_token;
  try {
    if (!token) return sendSuccess(res, { active: !!req.cookies?.[ADMIN_RESTORE_COOKIE_NAME], needsExit: !!req.cookies?.[ADMIN_RESTORE_COOKIE_NAME], username: null, expiresAt: null });
    const payload = verifyTokenAllowExpired(token);
    if (!payload.isImpersonation) return sendSuccess(res, { active: false });
    const valid = await validateImpersonationSession(payload.impersonationSessionId, payload.impersonatedBy, payload.userId, payload.impersonatedBySessionId);
    if (!valid) return sendSuccess(res, { active: true, needsExit: true, username: null, expiresAt: null });
    return sendSuccess(res, { active: true, needsExit: false, username: valid.target.username, displayName: valid.target.displayName, expiresAt: valid.session.expiresAt.toISOString() });
  } catch {
    // Expired view token but a restore cookie may remain: keep the banner
    // and Exit visible instead of silently dropping into a dead session.
    return sendSuccess(res, { active: !!req.cookies?.[ADMIN_RESTORE_COOKIE_NAME], needsExit: true, username: null, expiresAt: null });
  }
}

export async function logout(req: Request, res: Response) {
  const token = req.cookies?.vynzo_auth_token || req.cookies?.vynzo_token;
  try {
    if (token) {
      const payload = verifyTokenAllowExpired(token);
      if (payload.isImpersonation && payload.impersonatedBy) {
        await revokeImpersonationSession({ sessionId: payload.impersonationSessionId, adminId: payload.impersonatedBy, targetUserId: payload.userId, ipAddress: req.ip, action: 'user_impersonate_logout_revoke' });
      } else {
        // Admin logout ends every live view session that admin started.
        await revokeAdminImpersonations(payload.userId, req.ip);
      }
    }
  } catch { /* Logout must always clear cookies, even if revocation storage is down; validation also fails closed then. */ }
  clearAuthCookies(res);
  clearRestoreCookie(res);
  res.setHeader('Clear-Site-Data', '"cookies", "storage"');
  sendSuccess(res, { loggedOut: true });
}

// Exit is deliberately reachable without authMiddleware: an expired or
// revoked view token must never trap the admin. It revokes the server-side
// session first, then restores the admin cookie only if that token still
// belongs to an active superadmin. Otherwise all cookies are cleared and
// the client sends the admin to login.
export async function stopImpersonation(req: Request, res: Response, next: NextFunction) {
  try {
    const viewToken = req.cookies?.vynzo_auth_token || req.cookies?.vynzo_token;
    const adminToken = req.cookies?.[ADMIN_RESTORE_COOKIE_NAME];
    let viewPayload: any = null;
    try { if (viewToken) viewPayload = verifyTokenAllowExpired(viewToken); } catch { viewPayload = null; }

    // Second Exit (another tab already exited, or expiry raced in two
    // tabs): no restore cookie and the session cookie is not a view
    // token, so there is nothing to revoke or restore. Touch no cookies;
    // clearing here would log out the just-restored admin session.
    if (isImpersonationExitNoOp(adminToken, viewPayload)) {
      return sendSuccess(res, { restored: false, loggedOut: false });
    }

    let admin: any = null;
    if (adminToken) {
      try {
        const payload = verifyToken(adminToken);
        if (!payload.isImpersonation) {
          const row = await prisma.user.findUnique({ where: { id: payload.userId } });
          // A remotely logged-out admin session must not be restored.
          const loginAlive = !payload.accountSessionId || !!(await prisma.accountSession.findUnique({ where: { id: payload.accountSessionId }, select: { id: true, userId: true } }).then((s:any)=>s && s.userId===payload.userId).catch(()=>false));
          if (row && row.accountStatus === 'active' && row.role === 'superadmin' && loginAlive) admin = row;
        }
      } catch { admin = null; }
    }

    if (viewPayload?.isImpersonation && viewPayload.impersonatedBy) {
      try {
        await revokeImpersonationSession({ sessionId: viewPayload.impersonationSessionId, adminId: viewPayload.impersonatedBy, adminUsername: admin?.username || undefined, targetUserId: viewPayload.userId, ipAddress: req.ip });
      } catch { /* DB down also makes validation fail closed; Exit still proceeds. */ }
    }

    clearRestoreCookie(res);
    if (!admin || !adminToken) {
      clearAuthCookies(res);
      return sendSuccess(res, { restored: false, loggedOut: true });
    }
    res.cookie(AUTH_COOKIE_NAME, adminToken, COOKIE_OPTIONS);
    return sendSuccess(res, { restored: true, user: { id: admin.id, username: admin.username, displayName: admin.displayName } });
  } catch (err) { next(err); }
}
