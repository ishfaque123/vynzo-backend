import { Router } from 'express';
import { optionalAuth } from '../middleware/optionalAuth';
import { getFeedHouseAdHandler, recordHouseAdViewHandler, recordHouseAdClickHandler } from '../controllers/houseAdController';

const router = Router();

// GET /api/house-ads/feed - the active Sponsored banner for this
// viewer, or null when the viewer is outside the target country or
// the campaign has reached its view cap.
router.get('/feed', optionalAuth, getFeedHouseAdHandler);

// POST /api/house-ads/:id/view - count one honest view (max one per
// viewer per hour). Stops counting at the view cap.
router.post('/:id/view', optionalAuth, recordHouseAdViewHandler);

// POST /api/house-ads/:id/click - count one honest click (max one
// per viewer per hour). The ad stops at the click cap (50) or the
// view cap (1000), whichever comes first.
router.post('/:id/click', optionalAuth, recordHouseAdClickHandler);

export default router;
