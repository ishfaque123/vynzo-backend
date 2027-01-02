import { Router } from 'express';
import {
  googleLoginStart,
  googleCallback,
  googleNativeConfig,
  googleNativeLogin,
  requestEmailCode,
  verifyEmailCode,
  getMe,
  getAccounts,
  switchSavedAccount,
  logout,
  savePublicKeyHandler,
  stopImpersonation,
  getImpersonationMe,
} from '../controllers/authController';
import { authMiddleware } from '../middleware/authMiddleware';
import { authLimiter } from '../middleware/rateLimiter';

const router = Router();
router.get('/google/start', googleLoginStart);
router.get('/google/callback', googleCallback);
router.get('/google/native-config', googleNativeConfig);
router.post('/google/native', authLimiter, googleNativeLogin);
router.post('/email/request-code', authLimiter, requestEmailCode);
router.post('/email/verify-code', authLimiter, verifyEmailCode);
router.get('/me', authMiddleware, getMe);
router.get('/accounts', getAccounts);
router.post('/switch', switchSavedAccount);
router.post('/logout', logout);
// End an admin impersonation and restore the admin session. Not behind
// adminMiddleware: while impersonating, the session role is the target
// user's role, so an admin check would reject it. The handler itself is
// gated by the stashed admin token cookie.
router.get('/impersonation/me', getImpersonationMe);
router.post('/impersonate/stop', stopImpersonation);
router.post('/public-key', authMiddleware, savePublicKeyHandler);

export default router;
