import { Request, Response, NextFunction } from 'express';
import { sendSuccess } from '../utils/ApiResponse';
import { getFriendSuggestions, matchContacts, matchContactsV2, getContactSalt, getContactPrivacy, updateContactPrivacy } from '../services/suggestionService';

export async function getFriendSuggestionsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const page = Number(req.query.page ?? 1);
    const limit = Number(req.query.limit ?? 10);
    // Daily Feed six (owner 2026-12-15): ?daily=1 returns today's 6.
    // exclude carries only ids the client already showed / removed /
    // added, so the next person backfills. Ids are shape-checked and
    // capped; they can only hide people, never add or reorder anyone.
    const daily = req.query.daily === '1' || req.query.daily === 'true';
    const excludeIds = typeof req.query.exclude === 'string'
      ? req.query.exclude.split(',').filter((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id)).slice(0, 200)
      : [];
    // Contact matches come from the server-side store written by POST
    // /api/suggestions/contacts. Client-supplied contact IDs are ignored
    // entirely — they are never read from the query string.
    const result = await getFriendSuggestions(req.user!.id, page, limit, { daily, excludeIds });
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
    // v2 grouped hashes (name/email/phone per contact); v1 flat phone
    // hashes from older app versions keep working unchanged.
    const result = Array.isArray(req.body?.contacts)
      ? await matchContactsV2(req.user!.id, req.body.contacts)
      : await matchContacts(req.user!.id, Array.isArray(req.body?.hashes) ? req.body.hashes : []);
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}


export async function getContactPrivacyHandler(req: Request, res: Response, next: NextFunction) {
  try {
    sendSuccess(res, await getContactPrivacy(req.user!.id));
  } catch (err) {
    next(err);
  }
}

export async function updateContactPrivacyHandler(req: Request, res: Response, next: NextFunction) {
  try {
    sendSuccess(res, await updateContactPrivacy(req.user!.id, req.body ?? {}));
  } catch (err) {
    next(err);
  }
}
