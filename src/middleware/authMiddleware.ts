import { Request, Response, NextFunction } from 'express';
import { verifyToken } from '../utils/jwt';
import { ApiError } from './errorHandler';
import { prisma } from '../config/prisma';
import { stampWelcomeBackIfEligible } from '../services/welcomeBackService';
import { validateImpersonationSession } from '../services/impersonationSessionService';

declare global {
  namespace Express {
    interface Request {
      user?: { id: string; role: string; deviceSessionId?: string | null; isImpersonation?: boolean; impersonatedBy?: string; impersonationSessionId?: string };
    }
  }
}

export async function authMiddleware(req: Request, _res: Response, next: NextFunction) {
  try {
    const token = req.cookies?.vynzo_auth_token || req.cookies?.vynzo_token;
    if (!token) {
      throw new ApiError(401, 'NOT_AUTHENTICATED', 'Login required.');
    }

    const payload = verifyToken(token);

    // Tokens issued after the Devices feature carry the account-session id
    // that created them. If that session was remotely logged out, the
    // session row is gone — reject the token even though it hasn't expired.
    let deviceSessionId: string | null = null;
    if (payload.accountSessionId) {
      const session = await prisma.accountSession.findUnique({ where: { id: payload.accountSessionId }, select: { id: true, deviceSessionId: true } });
      deviceSessionId = session?.deviceSessionId ?? null;
      if (!session) {
        throw new ApiError(401, 'SESSION_REVOKED', 'This session has been logged out.');
      }
    }

    if (payload.isImpersonation) {
      const valid = await validateImpersonationSession(payload.impersonationSessionId, payload.impersonatedBy, payload.userId, payload.impersonatedBySessionId);
      if (!valid) throw new ApiError(401, 'IMPERSONATION_REVOKED', 'This view session has ended.');
    }

    const user = await prisma.user.findUnique({ where: { id: payload.userId }, select: { id: true, role: true, accountStatus: true, lastLoginDate: true, loginStreak: true } });

    if (!user || user.accountStatus !== 'active') {
      // Suspended-account gate (2026-12-01): a suspended user gets a
      // distinct 403 ACCOUNT_SUSPENDED (frontend shows the suspended
      // screen). Deactivated users keep the existing 401.
      if (user?.accountStatus === 'suspended') {
        throw new ApiError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended.');
      }
      throw new ApiError(401, 'NOT_AUTHENTICATED', 'Login required.');
    }

    req.user = { id: user.id, role: user.role, deviceSessionId, isImpersonation: payload.isImpersonation, impersonatedBy: payload.impersonatedBy, impersonationSessionId: payload.impersonationSessionId };

    // Welcome Back gift: stamp eligibility from the PREVIOUS
    // activity gap before the login streak refresh below overwrites
    // lastLoginDate with today (fire-and-forget, never blocks).
    // Gated on the already-loaded lastLoginDate so the common case
    // (active today/yesterday) costs no extra query at all.
    if (!payload.isImpersonation && (!user.lastLoginDate || Date.now() - user.lastLoginDate.getTime() >= 7 * 24 * 60 * 60 * 1000)) {
      stampWelcomeBackIfEligible(user.id).catch(() => {});
    }

    // Update daily login streak (fire-and-forget, don't block the request)
    if (!payload.isImpersonation) updateLoginStreak(user.id, user.lastLoginDate, user.loginStreak).catch(() => {});

    next();
  } catch (err) {
    // Pass ApiErrors through untouched — the old catch-all converted every
    // throw above (including 403 ACCOUNT_SUSPENDED) back into 401
    // NOT_AUTHENTICATED. Only unexpected errors become 401.
    if (err instanceof ApiError) return next(err);
    next(new ApiError(401, 'NOT_AUTHENTICATED', 'Login required.'));
  }
}

/**
 * Update the user's daily login streak.
 * - First login ever, or last login was before yesterday: streak = 1
 * - Last login was yesterday: streak + 1
 * - Already logged in today: no change
 */
async function updateLoginStreak(userId: string, lastLoginDate: Date | null, currentStreak: number) {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  if (lastLoginDate) {
    const last = new Date(lastLoginDate.getFullYear(), lastLoginDate.getMonth(), lastLoginDate.getDate());
    const diffDays = Math.round((today.getTime() - last.getTime()) / (1000 * 60 * 60 * 24));
    if (diffDays === 0) return; // already counted today
    if (diffDays === 1) {
      await prisma.user.update({
        where: { id: userId },
        data: { loginStreak: currentStreak + 1, lastLoginDate: now },
      });
      return;
    }
  }
  // First ever login, or streak broken (missed a day)
  await prisma.user.update({
    where: { id: userId },
    data: { loginStreak: 1, lastLoginDate: now },
  });
}