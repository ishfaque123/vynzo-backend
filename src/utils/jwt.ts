import jwt from 'jsonwebtoken';
import { env } from '../config/env';

export interface VynzoTokenPayload {
  userId: string;
  accountSessionId?: string;
  // Admin impersonation ("Login as user"): present only on the short-lived
  // tokens minted by POST /api/admin/users/:userId/impersonate. The role is
  // never carried in the token — authMiddleware always reads it from the
  // database — so an impersonation token can never grant more than the
  // target user's own role.
  isImpersonation?: boolean;
  impersonatedBy?: string;
  impersonationSessionId?: string;
  // Admin's own login (account) session at start; remote logout of that
  // session ends the view too.
  impersonatedBySessionId?: string;
}

export function signToken(payload: VynzoTokenPayload, expiresIn: string = env.jwtExpiresIn): string {
  const sign: any = jwt.sign;
  return sign(payload, env.jwtSecret, { expiresIn });
}

export function verifyToken(token: string): VynzoTokenPayload {
  return jwt.verify(token, env.jwtSecret) as VynzoTokenPayload;
}

// Signature is still verified; only expiry is ignored. Used solely to
// identify and revoke an expired view session during Exit/logout/banner.
export function verifyTokenAllowExpired(token: string): VynzoTokenPayload {
  return jwt.verify(token, env.jwtSecret, { ignoreExpiration: true }) as VynzoTokenPayload;
}
