import { createHmac } from 'node:crypto';
import { prisma } from '../config/prisma';
import { ApiError } from '../middleware/errorHandler';
import { regionOf, countriesInRegion } from '../config/regions';
import { env } from '../config/env';
import { storeContactMatches, getContactMatches } from './contactMatchStore';

const SUGGESTION_LIMIT = 10;
const SOURCE_CANDIDATE_CAP = 200;
const MAX_CONTACT_HASHES = 1000;

// Phone numbers are matched on their last 10 digits (the subscriber
// number). A local-format number ("03081373852") and its international
// form ("+92 308 1373852") then hash to the same value without a
// dial-code map. This function MUST stay identical to the frontend's
// normalizePhoneNumber in src/lib/api/suggestionApi.ts — both sides
// hash the same normalized value, or nothing ever matches.
export function normalizePhoneNumber(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  const withoutPrefix = digits.startsWith('00') ? digits.slice(2) : digits;
  return withoutPrefix.length > 10 ? withoutPrefix.slice(-10) : withoutPrefix;
}

// The contact-matching salt: a per-user, per-day value derived from the
// server-side secret (CONTACT_MATCH_SECRET). The client hashes its
// contacts with this salt; the server recomputes it to match. The salt
// rotates daily, so a leaked hash set is useless tomorrow, and the server
// never stores the hashes it receives. The secret itself never leaves
// the server.
function contactSaltFor(userId: string, dayOffset = 0): string {
  const day = new Date(Date.now() + dayOffset * 24 * 60 * 60 * 1000);
  const datePart = day.toISOString().slice(0, 10);
  return createHmac('sha256', env.contactMatchSecret)
    .update(`${userId}:${datePart}`)
    .digest('hex');
}

function contactHash(salt: string, normalizedNumber: string): string {
  return createHmac('sha256', salt).update(normalizedNumber).digest('hex');
}

export function getContactSalt(userId: string): string {
  if (!env.contactMatchSecret) {
    throw new ApiError(503, 'CONTACT_MATCH_NOT_CONFIGURED', 'Contact matching is not configured.');
  }
  return contactSaltFor(userId);
}

type SuggestionUser = {
  id: string;
  displayName: string | null;
  profilePictureUrl: string | null;
  isPrivate: boolean;
  createdAt: Date;
};

const suggestionSelect = {
  id: true,
  displayName: true,
  profilePictureUrl: true,
  isPrivate: true,
  createdAt: true,
} as const;

// Everyone who must never appear in a suggestion list: the user
// themselves, everyone they already follow, and everyone blocked in
// either direction.
async function loadExcludedIds(userId: string): Promise<Set<string>> {
  const [followingRows, blockRows] = await Promise.all([
    prisma.follow.findMany({ where: { followerId: userId }, select: { followingId: true } }),
    prisma.block.findMany({
      where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
      select: { blockerId: true, blockedId: true },
    }),
  ]);
  const excluded = new Set<string>([userId]);
  for (const row of followingRows) excluded.add(row.followingId);
  for (const row of blockRows) {
    excluded.add(row.blockerId === userId ? row.blockedId : row.blockerId);
  }
  return excluded;
}

function toSuggestionUser(user: SuggestionUser) {
  return {
    id: user.id,
    displayName: user.displayName,
    profilePictureUrl: user.profilePictureUrl,
    isPrivate: user.isPrivate,
  };
}

function pagination(page: number, total: number, limit: number) {
  const pages = Math.ceil(total / limit);
  return { page, limit, total, pages, hasNext: page < pages, hasPrevious: page > 1 };
}

// Users with a profile photo come first inside one tier. Photo status is
// a property of the user, so it is the same in every tier — partitioning
// per tier keeps the tier priority intact (a contact without a photo
// still outranks a same-city user with a photo).
export function photoFirst(users: SuggestionUser[]): SuggestionUser[] {
  return [
    ...users.filter((user) => user.profilePictureUrl),
    ...users.filter((user) => !user.profilePictureUrl),
  ];
}

// Merge the tier lists in priority order, dropping duplicates (a user
// keeps their highest-priority position). Each tier is photo-first
// before merging, so both rules hold: contacts outrank city, and inside
// every tier photo users come first. Pure function — unit-tested without
// a database.
export function orderSuggestions(tiers: SuggestionUser[][]): SuggestionUser[] {
  const merged: SuggestionUser[] = [];
  const seen = new Set<string>();
  for (const tier of tiers) {
    for (const user of photoFirst(tier)) {
      if (seen.has(user.id)) continue;
      seen.add(user.id);
      merged.push(user);
    }
  }
  return merged;
}

// The mixed friend-suggestion list: contacts first, then same city, same
// province (state), same country, then world (nearby countries first,
// then the rest). Users with a profile photo come before users without
// one inside each tier. Suspended and deactivated accounts, the user
// themselves, already-followed users and blocked users are excluded. No
// source is ever labelled on the card.
export async function getFriendSuggestions(
  userId: string,
  page = 1,
  limit = SUGGESTION_LIMIT,
) {
  const safeLimit = Math.min(SUGGESTION_LIMIT, Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : SUGGESTION_LIMIT));
  const safePage = Math.max(1, Number.isFinite(page) ? Math.floor(page) : 1);

  const me = await prisma.user.findUnique({
    where: { id: userId },
    select: { city: true, province: true, country: true },
  });
  if (!me) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');

  const excluded = await loadExcludedIds(userId);
  const excludedList = [...excluded];
  const baseWhere = { accountStatus: 'active' as const, id: { notIn: excludedList } };

  // 1. Contacts: the matched IDs come from the server-side store written
  // by POST /api/suggestions/contacts — the client never supplies IDs,
  // so a forged list cannot push arbitrary accounts to the top.
  // The exclusion is an explicit AND: spreading baseWhere and then
  // adding a second `id` key would silently overwrite the notIn list.
  const contactIds = getContactMatches(userId);
  const contactUsers: SuggestionUser[] = [];
  if (contactIds.length > 0) {
    const rows = await prisma.user.findMany({
      where: {
        accountStatus: 'active',
        AND: [{ id: { in: contactIds } }, { id: { notIn: excludedList } }],
      },
      select: suggestionSelect,
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const id of contactIds) {
      const row = byId.get(id);
      if (row) contactUsers.push(row);
    }
  }

  // City names collide across countries, so a city match always requires
  // the same country too (when the user's country is known).
  const cityUsers: SuggestionUser[] = me.city
    ? await prisma.user.findMany({
        where: { ...baseWhere, city: me.city, ...(me.country ? { country: me.country } : {}) },
        orderBy: { createdAt: 'desc' },
        take: SOURCE_CANDIDATE_CAP,
        select: suggestionSelect,
      })
    : [];

  const provinceUsers: SuggestionUser[] = me.province
    ? await prisma.user.findMany({
        where: { ...baseWhere, province: me.province, ...(me.country ? { country: me.country } : {}) },
        orderBy: { createdAt: 'desc' },
        take: SOURCE_CANDIDATE_CAP,
        select: suggestionSelect,
      })
    : [];

  const countryUsers: SuggestionUser[] = me.country
    ? await prisma.user.findMany({
        where: { ...baseWhere, country: me.country },
        orderBy: { createdAt: 'desc' },
        take: SOURCE_CANDIDATE_CAP,
        select: suggestionSelect,
      })
    : [];

  // World: same-region countries first, then the rest of the world
  // (including users with no country set — they belong to no region).
  const region = regionOf(me.country);
  const regionCodes = countriesInRegion(region).filter((code) => code !== me.country);
  const worldNearUsers: SuggestionUser[] = regionCodes.length > 0
    ? await prisma.user.findMany({
        where: { ...baseWhere, country: { in: regionCodes } },
        orderBy: { createdAt: 'desc' },
        take: SOURCE_CANDIDATE_CAP,
        select: suggestionSelect,
      })
    : [];

  const worldRestCountries = [...regionCodes, ...(me.country ? [me.country] : [])];
  const worldRestUsers: SuggestionUser[] = me.country
    ? await prisma.user.findMany({
        where: {
          ...baseWhere,
          OR: [{ country: { notIn: worldRestCountries } }, { country: null }],
        },
        orderBy: { createdAt: 'desc' },
        take: SOURCE_CANDIDATE_CAP,
        select: suggestionSelect,
      })
    : await prisma.user.findMany({
        where: baseWhere,
        orderBy: { createdAt: 'desc' },
        take: SOURCE_CANDIDATE_CAP,
        select: suggestionSelect,
      });

  // Merge the tiers in priority order. orderSuggestions applies
  // photo-first inside each tier, so contacts keep their priority over
  // city/province/country/world while photo users still come first
  // within every tier.
  const ordered = orderSuggestions([contactUsers, cityUsers, provinceUsers, countryUsers, worldNearUsers, worldRestUsers]);

  const total = ordered.length;
  const start = (safePage - 1) * safeLimit;
  const pageUsers = ordered.slice(start, start + safeLimit);
  return { users: pageUsers.map(toSuggestionUser), pagination: pagination(safePage, total, safeLimit) };
}

// Match a set of HMAC-SHA256 hashes (computed client-side from normalized
// phone numbers with the per-user salt) against active Frianzo users.
// The raw numbers never reach the server, the hashes are never logged or
// stored, and the response carries no phone numbers — only the matched
// users' public profile fields.
export async function matchContacts(userId: string, hashes: string[]) {
  if (!env.contactMatchSecret) {
    throw new ApiError(503, 'CONTACT_MATCH_NOT_CONFIGURED', 'Contact matching is not configured.');
  }
  if (!Array.isArray(hashes) || hashes.length === 0 || hashes.length > MAX_CONTACT_HASHES) {
    throw new ApiError(400, 'INVALID_HASHES', 'Provide between 1 and 1000 contact hashes.');
  }
  const hexHash = /^[0-9a-f]{64}$/;
  for (const hash of hashes) {
    if (typeof hash !== 'string' || !hexHash.test(hash)) {
      throw new ApiError(400, 'INVALID_HASHES', 'Each contact hash must be a 64-character lowercase hex string.');
    }
  }

  // Try today's salt first, then yesterday's: a salt requested just
  // before midnight UTC must still match after midnight.
  const salts = [contactSaltFor(userId), contactSaltFor(userId, -1)];
  const wanted = new Set(hashes);
  const excluded = await loadExcludedIds(userId);

  const users = await prisma.user.findMany({
    where: { accountStatus: 'active', phone: { not: null }, id: { not: { in: [...excluded] } } },
    select: { id: true, displayName: true, profilePictureUrl: true, isPrivate: true, phone: true },
  });

  const matched = [];
  for (const user of users) {
    const normalized = normalizePhoneNumber(user.phone ?? '');
    if (!normalized) continue;
    for (const salt of salts) {
      if (wanted.has(contactHash(salt, normalized))) {
        matched.push({
          id: user.id,
          displayName: user.displayName,
          profilePictureUrl: user.profilePictureUrl,
          isPrivate: user.isPrivate,
        });
        break;
      }
    }
  }
  // The matched IDs are kept server-side (in-memory, 1-hour TTL, never
  // persisted or logged) so GET /api/suggestions/friends can put
  // contacts first without the client ever supplying user IDs.
  storeContactMatches(userId, matched.map((user) => user.id));
  return { users: matched };
}
