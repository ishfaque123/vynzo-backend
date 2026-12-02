import { Router } from 'express';
import { authMiddleware } from '../middleware/authMiddleware';
import { friendRequestSendLimiter, friendRequestActionLimiter } from '../middleware/rateLimiter';
import {
  sendFriendRequestHandler,
  listIncomingHandler,
  listOutgoingHandler,
  pendingCountHandler,
  acceptFriendRequestHandler,
  declineFriendRequestHandler,
  cancelFriendRequestHandler,
} from '../controllers/friendRequestController';

const router = Router();

router.post('/', authMiddleware, friendRequestSendLimiter, sendFriendRequestHandler);
router.get('/incoming', authMiddleware, listIncomingHandler);
router.get('/outgoing', authMiddleware, listOutgoingHandler);
router.get('/pending-count', authMiddleware, pendingCountHandler);
router.post('/:id/accept', authMiddleware, friendRequestActionLimiter, acceptFriendRequestHandler);
router.post('/:id/decline', authMiddleware, friendRequestActionLimiter, declineFriendRequestHandler);
router.delete('/:id', authMiddleware, friendRequestActionLimiter, cancelFriendRequestHandler);

export default router;
