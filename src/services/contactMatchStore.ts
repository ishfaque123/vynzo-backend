// Server-side store for matched contact user IDs (Find Friends
// onboarding step). When POST /api/suggestions/contacts matches hashed
// phone numbers, the matched user IDs are kept here, keyed by the
// authenticated user, for one hour. GET /api/suggestions/friends reads
// the stored set — client-supplied contact IDs are never trusted, so a
// forged ID list cannot push arbitrary accounts to the top of a user's
// suggestions. In-memory only: never persisted, never logged. Entries
// expire lazily on read, so an expired set simply reads as empty.
const CONTACT_MATCH_TTL_MS = 60 * 60 * 1000;

type StoredMatch = { ids: string[]; expiresAt: number };

const store = new Map<string, StoredMatch>();

export function storeContactMatches(userId: string, ids: string[]): void {
  store.set(userId, { ids: [...ids], expiresAt: Date.now() + CONTACT_MATCH_TTL_MS });
}

export function getContactMatches(userId: string): string[] {
  const entry = store.get(userId);
  if (!entry) return [];
  if (Date.now() > entry.expiresAt) {
    store.delete(userId);
    return [];
  }
  return [...entry.ids];
}

export function clearContactMatches(userId: string): void {
  store.delete(userId);
}
