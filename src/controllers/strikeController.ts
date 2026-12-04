import { Request, Response, NextFunction } from 'express';
import { sendSuccess } from '../utils/ApiResponse';
import { getStrikeStatus, getCoinBalance, claimStrike } from '../services/strikeService';
import { createCoinsBoost } from '../services/boostService';

// Strike (7-day daily streak) + Coins handlers. Thin wrappers over
// strikeService / boostService.createCoinsBoost — the same pattern as
// boostController.ts.

export async function getStrikeStatusHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const status = await getStrikeStatus(req.user!.id);
    sendSuccess(res, status);
  } catch (err) { next(err); }
}

export async function getCoinBalanceHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const balance = await getCoinBalance(req.user!.id);
    sendSuccess(res, balance);
  } catch (err) { next(err); }
}

export async function claimStrikeHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await claimStrike(req.user!.id);
    sendSuccess(res, result);
  } catch (err) { next(err); }
}

// Spend Coins on a Boost (POST /api/strike/boost). The boost starts
// immediately (approved, no admin wait) — see createCoinsBoost.
export async function createCoinsBoostHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const boost = await createCoinsBoost(req.user!.id, req.body ?? {});
    sendSuccess(res, { boost }, 201);
  } catch (err) { next(err); }
}
