import { Router } from 'express';
import { authMiddleware } from '../middleware/authMiddleware';
import {
  getStrikeStatusHandler,
  getCoinBalanceHandler,
  claimStrikeHandler,
  createCoinsBoostHandler,
  getWeeklyTasksHandler,
  claimWeeklyTaskHandler,
  getWelcomeBackHandler,
  claimWelcomeBackHandler,
} from '../controllers/strikeController';

// Strike (7-day daily streak) + Coins (owner order 2026-12-04).
// All four endpoints need a signed-in user; the claim and the Coins
// Boost are guarded by the business rules in strikeService /
// boostService (one claim per day, balance never negative), not by
// rate limits alone.
const router = Router();

router.get('/status', authMiddleware, getStrikeStatusHandler);
router.get('/balance', authMiddleware, getCoinBalanceHandler);
router.post('/claim', authMiddleware, claimStrikeHandler);
router.post('/boost', authMiddleware, createCoinsBoostHandler);
router.get('/tasks', authMiddleware, getWeeklyTasksHandler);
router.post('/tasks/:key/claim', authMiddleware, claimWeeklyTaskHandler);
router.get('/welcome-back', authMiddleware, getWelcomeBackHandler);
router.post('/welcome-back/claim', authMiddleware, claimWelcomeBackHandler);

export default router;
