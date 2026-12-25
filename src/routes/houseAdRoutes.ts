import { Router } from 'express';
import { optionalAuth } from '../middleware/optionalAuth';
import { getFeedHouseAdHandler, recordHouseAdViewHandler } from '../controllers/houseAdController';

const router = Router();

// GET /api/house-ads/feed - the active Sponsored banner for this
// viewer, or null when the viewer is outside the target country or
// the campaign has reached its view cap.
router.get('/feed', optionalAuth, getFeedHouseAdHandler);

// POST /api/house-ads/:id/view - count one honest view (max one per
// viewer per hour). Stops counting at the view cap.
router.post('/:id/view', optionalAuth, recordHouseAdViewHandler);

export default router;
