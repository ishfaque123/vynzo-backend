import { Router } from 'express';
import { authMiddleware } from '../middleware/authMiddleware';
import { optionalAuth } from '../middleware/optionalAuth';
import { publicReelsLimiter, guestReelsLimiter } from '../middleware/rateLimiter';
import { reelUpload } from '../middleware/reelUpload';
import {
  getReelsConfigHandler,
  createReelHandler,
  getReelFeedHandler,
  toggleReelLikeHandler,
  toggleReelFavoriteHandler,
  getMyFavoriteReelsHandler,
  getReelsByUsernameHandler,
  getReelByIdHandler,
  getPublicReelByIdHandler,
  getPublicReelsHandler,
  deleteReelHandler,
  getMyReelStatusHandler,
  addReelCommentHandler,
  getReelCommentsHandler,
  toggleReelCommentReactionHandler,
  editReelCommentHandler,
  reportReelCommentHandler,
  deleteReelCommentHandler,
  reportReelHandler,
  recordReelViewHandler,
  downloadReelHandler,
  detectCategoryHandler,
} from '../controllers/reelController';

const router = Router();
router.get('/config', getReelsConfigHandler);
router.get('/public', publicReelsLimiter, getPublicReelsHandler);
router.post('/detect-category', authMiddleware, detectCategoryHandler);
router.get('/', optionalAuth, guestReelsLimiter, getReelFeedHandler);
router.get('/me/status', authMiddleware, getMyReelStatusHandler);
router.get('/me/favorites', authMiddleware, getMyFavoriteReelsHandler);
router.get('/user/:username', authMiddleware, getReelsByUsernameHandler);
router.get('/:id/public', getPublicReelByIdHandler);
router.get('/:id', optionalAuth, getReelByIdHandler);
router.post('/', authMiddleware, reelUpload.fields([{ name: 'video', maxCount: 1 }, { name: 'cover', maxCount: 1 }]), createReelHandler);
router.post('/:id/like', authMiddleware, toggleReelLikeHandler);
router.post('/:id/favorite', authMiddleware, toggleReelFavoriteHandler);
router.post('/:id/view', authMiddleware, recordReelViewHandler);
router.get('/:id/download', authMiddleware, downloadReelHandler);
router.post('/:id/report', authMiddleware, reportReelHandler);
router.delete('/:id', authMiddleware, deleteReelHandler);
router.get('/:id/comments', optionalAuth, getReelCommentsHandler);
router.post('/:id/comments', authMiddleware, addReelCommentHandler);
router.post('/comments/:commentId/reaction', authMiddleware, toggleReelCommentReactionHandler);
router.put('/comments/:commentId', authMiddleware, editReelCommentHandler);
router.post('/comments/:commentId/report', authMiddleware, reportReelCommentHandler);
router.delete('/comments/:commentId', authMiddleware, deleteReelCommentHandler);

export default router;
