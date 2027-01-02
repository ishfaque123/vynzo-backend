import { Request, Response, NextFunction } from 'express';
import { verifyToken } from '../utils/jwt';
import { prisma } from '../config/prisma';
import { validateImpersonationSession } from '../services/impersonationSessionService';

export async function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    const token = req.cookies?.vynzo_auth_token || req.cookies?.vynzo_token;
    if (!token) return next();
    const payload = verifyToken(token);
    if (payload.isImpersonation) {
      const valid = await validateImpersonationSession(payload.impersonationSessionId, payload.impersonatedBy, payload.userId, payload.impersonatedBySessionId);
      if (!valid) return next();
    }
    const user = await prisma.user.findUnique({ where: { id: payload.userId }, select: { id: true, role: true, accountStatus: true } });
    if (user && user.accountStatus === 'active') {
      req.user = { id: user.id, role: user.role, isImpersonation: payload.isImpersonation, impersonatedBy: payload.impersonatedBy, impersonationSessionId: payload.impersonationSessionId };
    }
    next();
  } catch { next(); }
}
