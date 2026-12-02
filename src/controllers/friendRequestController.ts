import { Request, Response, NextFunction } from 'express';
import { sendSuccess } from '../utils/ApiResponse';
import {
  sendRequest,
  listIncoming,
  listOutgoing,
  getPendingRequestCount,
  acceptRequest,
  declineRequest,
  cancelRequest,
} from '../services/friendRequestService';
import { ApiError } from '../middleware/errorHandler';

export async function sendFriendRequestHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const receiverId = typeof req.body?.receiverId === 'string' ? req.body.receiverId.trim() : '';
    if (!receiverId) throw new ApiError(400, 'INVALID_REQUEST', 'receiverId is required.');
    const result = await sendRequest(req.user!.id, receiverId);
    sendSuccess(res, result);
  } catch (err) { next(err); }
}

export async function listIncomingHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const requests = await listIncoming(req.user!.id);
    sendSuccess(res, { requests });
  } catch (err) { next(err); }
}

export async function listOutgoingHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const requests = await listOutgoing(req.user!.id);
    sendSuccess(res, { requests });
  } catch (err) { next(err); }
}

export async function pendingCountHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const count = await getPendingRequestCount(req.user!.id);
    sendSuccess(res, { count });
  } catch (err) { next(err); }
}

export async function acceptFriendRequestHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const request = await acceptRequest(req.params.id, req.user!.id);
    sendSuccess(res, { request });
  } catch (err) { next(err); }
}

export async function declineFriendRequestHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const request = await declineRequest(req.params.id, req.user!.id);
    sendSuccess(res, { request });
  } catch (err) { next(err); }
}

export async function cancelFriendRequestHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const request = await cancelRequest(req.params.id, req.user!.id);
    sendSuccess(res, { request });
  } catch (err) { next(err); }
}
