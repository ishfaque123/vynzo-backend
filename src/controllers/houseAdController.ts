import { Request, Response, NextFunction } from 'express';
import { sendSuccess } from '../utils/ApiResponse';
import { getFeedHouseAd, recordHouseAdView, recordHouseAdClick } from '../services/houseAdService';

// House ad handlers (owner order 2026-12-26). Both endpoints use
// optional auth: guests can see and count the ad, signed-in users
// are keyed by account id for view dedup.

export async function getFeedHouseAdHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const ad = await getFeedHouseAd(req);
    sendSuccess(res, { ad });
  } catch (err) { next(err); }
}

export async function recordHouseAdViewHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await recordHouseAdView(req, req.params.id);
    sendSuccess(res, result);
  } catch (err) { next(err); }
}

export async function recordHouseAdClickHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await recordHouseAdClick(req, req.params.id);
    sendSuccess(res, result);
  } catch (err) { next(err); }
}
