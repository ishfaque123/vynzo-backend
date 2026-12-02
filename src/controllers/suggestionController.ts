import { Request, Response, NextFunction } from 'express';
import { sendSuccess } from '../utils/ApiResponse';
import { getFriendSuggestions, matchContacts, getContactSalt } from '../services/suggestionService';

export async function getFriendSuggestionsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const page = Number(req.query.page ?? 1);
    const limit = Number(req.query.limit ?? 10);
    // Contact matches come from the server-side store written by POST
    // /api/suggestions/contacts. Client-supplied contact IDs are ignored
    // entirely — they are never read from the query string.
    const result = await getFriendSuggestions(req.user!.id, page, limit);
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}

export async function getContactSaltHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const salt = getContactSalt(req.user!.id);
    sendSuccess(res, { salt });
  } catch (err) {
    next(err);
  }
}

export async function matchContactsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const hashes = Array.isArray(req.body?.hashes) ? req.body.hashes : [];
    const result = await matchContacts(req.user!.id, hashes);
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}
