import { Router } from 'express';
import { authMiddleware } from '../middleware/authMiddleware';
import { suggestionContactLimiter } from '../middleware/rateLimiter';
import { getFriendSuggestionsHandler, getContactSaltHandler, matchContactsHandler, getContactPrivacyHandler, updateContactPrivacyHandler } from '../controllers/suggestionController';

const router = Router();

// Mixed friend suggestions for the onboarding Find Friends step:
// contacts first, then same city, province, country, then world
// (nearby countries first). 10 per page.
router.get('/friends', authMiddleware, getFriendSuggestionsHandler);
// Per-user salt for hashing contact numbers client-side. The salt is
// derived from the server secret and rotates daily; it is handed to the
// client so raw numbers never reach the server.
router.get('/contacts/salt', authMiddleware, getContactSaltHandler);
// Hashed contact numbers in, matched Frianzo users out. Raw numbers are
// never sent, logged or stored. Strictly rate limited: each call can
// probe up to 1000 hashes.
router.post('/contacts', authMiddleware, suggestionContactLimiter, matchContactsHandler);

// Contact-discovery privacy: name matching opt-out, email opt-in.
router.get('/contacts/privacy', authMiddleware, getContactPrivacyHandler);
router.patch('/contacts/privacy', authMiddleware, updateContactPrivacyHandler);

export default router;
