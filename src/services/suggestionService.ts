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
  username: string | null;
  displayName: string | null;
  profilePictureUrl: string | null;
  coverPhotoUrl: string | null;
  isPrivate: boolean;
  isVerified: boolean;
  createdAt: Date;
};

const suggestionSelect = {
  id: true,
  username: true,
  displayName: true,
  profilePictureUrl: true,
  coverPhotoUrl: true,
  isPrivate: true,
  isVerified: true,
  createdAt: true,
} as const;

export type SuggestionReason =
  | 'contact'
  | 'referral'
  | 'referral_network'
  | 'mutual'
  | 'follows_you'
  | 'same_city'
  | 'same_province'
  | 'same_country'
  | 'suggested';

export type RankedSuggestion = SuggestionUser & {
  reason: SuggestionReason;
  reasonLabel: string;
  mutualCount: number;
  score: number;
};

const REASON_LABELS: Record<SuggestionReason, string> = {
  contact: 'In your contacts',
  referral: 'Connected by referral',
  referral_network: 'Joined through your network',
  mutual: 'Mutual friends',
  follows_you: 'Follows you',
  same_city: 'Same city',
  same_province: 'Same province',
  same_country: 'Same country',
  suggested: 'Suggested for you',
};

const REASON_SCORE: Record<SuggestionReason, number> = {
  contact: 1000,
  referral: 900,
  same_city: 800,
  referral_network: 700,
  mutual: 600,
  follows_you: 500,
  same_province: 200,
  same_country: 100,
  suggested: 10,
};

// Pure ranking used by the Feed section and unit tests. A person keeps
// every signal found for them, but the strongest signal decides the
// visible reason. Mutual count only breaks ties inside the mutual tier,
// so a weak location match can never outrank a contact or referral.
export function rankSuggestionCandidates(
  candidates: Array<{
    user: SuggestionUser;
    reasons: SuggestionReason[];
    mutualCount?: number;
  }>,
): RankedSuggestion[] {
  const byId = new Map<string, { user: SuggestionUser; reasons: Set<SuggestionReason>; mutualCount: number }>();
  for (const candidate of candidates) {
    const existing = byId.get(candidate.user.id);
    if (existing) {
      candidate.reasons.forEach((reason) => existing.reasons.add(reason));
      existing.mutualCount = Math.max(existing.mutualCount, candidate.mutualCount ?? 0);
    } else {
      byId.set(candidate.user.id, {
        user: candidate.user,
        reasons: new Set(candidate.reasons),
        mutualCount: candidate.mutualCount ?? 0,
      });
    }
  }
  return [...byId.values()]
    .map(({ user, reasons, mutualCount }) => {
      const reason = [...reasons].sort((a, b) => REASON_SCORE[b] - REASON_SCORE[a])[0] ?? 'suggested';
      const score = REASON_SCORE[reason]
        + Math.min(mutualCount, 20) * 5
        + (user.profilePictureUrl ? 20 : 0)
        + (user.isVerified ? 5 : 0);
      return {
        ...user,
        reason,
        reasonLabel: reason === 'mutual' && mutualCount > 0
          ? `${mutualCount} mutual friend${mutualCount === 1 ? '' : 's'}`
          : REASON_LABELS[reason],
        mutualCount,
        score,
      };
    })
    .sort((a, b) => b.score - a.score || b.createdAt.getTime() - a.createdAt.getTime());
}

// Everyone who must never appear in a suggestion list: the user
// themselves, everyone they already follow, and everyone blocked in
// either direction.
async function loadExcludedIds(userId: string): Promise<Set<string>> {
  const [followingRows, blockRows, requestRows, aiRows] = await Promise.all([
    prisma.follow.findMany({ where: { followerId: userId }, select: { followingId: true } }),
    prisma.block.findMany({
      where: { OR: [{ blockerId: userId }, { blockedId: userId }] },
      select: { blockerId: true, blockedId: true },
    }),
    prisma.friendRequest.findMany({
      where: {
        status: 'pending',
        OR: [{ senderId: userId }, { receiverId: userId }],
      },
      select: { senderId: true, receiverId: true },
    }),
    // AI accounts must never be presented as people the user may know.
    prisma.aIAgent.findMany({ where: { userId: { not: null } }, select: { userId: true } }),
  ]);
  const excluded = new Set<string>([userId]);
  for (const row of followingRows) excluded.add(row.followingId);
  for (const row of blockRows) {
    excluded.add(row.blockerId === userId ? row.blockedId : row.blockerId);
  }
  for (const row of requestRows) {
    excluded.add(row.senderId === userId ? row.receiverId : row.senderId);
  }
  for (const row of aiRows) if (row.userId) excluded.add(row.userId);
  return excluded;
}

function toSuggestionUser(user: RankedSuggestion) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    profilePictureUrl: user.profilePictureUrl,
    coverPhotoUrl: user.coverPhotoUrl,
    isPrivate: user.isPrivate,
    isVerified: user.isVerified,
    reason: user.reason,
    reasonLabel: user.reasonLabel,
    mutualCount: user.mutualCount,
    mutualFriends: (user as RankedSuggestion & { mutualFriends?: unknown[] }).mutualFriends ?? [],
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

// People-you-may-know ranking. Strong identity signals come first:
// saved contacts, direct referral links, people in the same referral
// network, mutual friends and followers. Location is only a fallback.
// Guests never reach this service (the route requires auth). Self,
// already-followed people, pending friend requests, blocked people in
// either direction, AI accounts, suspended and deactivated accounts are
// excluded before ranking.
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

  const [followingRows, followerRows, savedContacts, referralRows] = await Promise.all([
    prisma.follow.findMany({ where: { followerId: userId }, select: { followingId: true } }),
    prisma.follow.findMany({ where: { followingId: userId }, select: { followerId: true } }),
    prisma.userContact.findMany({ where: { ownerId: userId }, select: { contactUserId: true } }),
    prisma.referral.findMany({
      where: { OR: [{ referrerId: userId }, { referredUserId: userId }] },
      select: { referrerId: true, referredUserId: true },
    }),
  ]);
  const followingIds = followingRows.map((row) => row.followingId);
  const followerIds = followerRows.map((row) => row.followerId);

  const contactIds = [...new Set([
    ...getContactMatches(userId),
    ...savedContacts.map((row) => row.contactUserId),
  ])].filter((id) => !excluded.has(id));

  const directReferralIds = new Set<string>();
  const myReferralIds: string[] = [];
  let myReferrerId: string | null = null;
  for (const row of referralRows) {
    if (row.referrerId === userId) {
      directReferralIds.add(row.referredUserId);
      myReferralIds.push(row.referredUserId);
    }
    if (row.referredUserId === userId) {
      directReferralIds.add(row.referrerId);
      myReferrerId = row.referrerId;
    }
  }

  const [siblingRows, networkRows, mutualGroups] = await Promise.all([
    myReferrerId
      ? prisma.referral.findMany({
          where: { referrerId: myReferrerId, referredUserId: { not: userId } },
          select: { referredUserId: true },
          take: SOURCE_CANDIDATE_CAP,
        })
      : Promise.resolve([]),
    myReferralIds.length > 0
      ? prisma.referral.findMany({
          where: { referrerId: { in: myReferralIds } },
          select: { referredUserId: true },
          take: SOURCE_CANDIDATE_CAP,
        })
      : Promise.resolve([]),
    followingIds.length > 0
      ? prisma.follow.groupBy({
          by: ['followingId'],
          where: {
            followerId: { in: followingIds },
            followingId: { notIn: excludedList },
          },
          _count: { followingId: true },
          orderBy: { _count: { followingId: 'desc' } },
          take: SOURCE_CANDIDATE_CAP,
        })
      : Promise.resolve([]),
  ]);
  const referralNetworkIds = [...new Set([
    ...siblingRows.map((row) => row.referredUserId),
    ...networkRows.map((row) => row.referredUserId),
  ])].filter((id) => !excluded.has(id) && !directReferralIds.has(id));
  const mutualCountById = new Map(
    mutualGroups.map((row) => [row.followingId, row._count.followingId]),
  );

  async function usersByIds(ids: string[]): Promise<SuggestionUser[]> {
    const clean = [...new Set(ids)].filter((id) => !excluded.has(id));
    if (clean.length === 0) return [];
    const rows = await prisma.user.findMany({
      where: {
        accountStatus: 'active',
        AND: [{ id: { in: clean } }, { id: { notIn: excludedList } }],
      },
      select: suggestionSelect,
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    return clean.map((id) => byId.get(id)).filter((row): row is SuggestionUser => !!row);
  }

  const [contactUsers, referralUsers, networkUsers, mutualUsers, followerUsers] = await Promise.all([
    usersByIds(contactIds),
    usersByIds([...directReferralIds]),
    usersByIds(referralNetworkIds),
    usersByIds([...mutualCountById.keys()]),
    usersByIds(followerIds),
  ]);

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

  const candidates: Array<{ user: SuggestionUser; reasons: SuggestionReason[]; mutualCount?: number }> = [];
  const add = (users: SuggestionUser[], reason: SuggestionReason) => {
    for (const user of users) {
      candidates.push({ user, reasons: [reason], mutualCount: mutualCountById.get(user.id) ?? 0 });
    }
  };
  add(contactUsers, 'contact');
  add(referralUsers, 'referral');
  add(networkUsers, 'referral_network');
  add(mutualUsers, 'mutual');
  add(followerUsers, 'follows_you');
  add(cityUsers, 'same_city');
  add(provinceUsers, 'same_province');
  add(countryUsers, 'same_country');
  add(worldNearUsers, 'suggested');
  add(worldRestUsers, 'suggested');

  const ordered = rankSuggestionCandidates(candidates);
  const total = ordered.length;
  const start = (safePage - 1) * safeLimit;
  const pageUsers = ordered.slice(start, start + safeLimit);

  // Mutual-friend avatars only for the returned page, never the whole
  // candidate pool. These are people the viewer already follows.
  const mutualPreview = new Map<string, Array<{ id: string; displayName: string | null; profilePictureUrl: string | null }>>();
  const pageIdsWithMutuals = pageUsers.filter((user) => user.mutualCount > 0).map((user) => user.id);
  if (followingIds.length > 0 && pageIdsWithMutuals.length > 0) {
    const rows = await prisma.follow.findMany({
      where: { followerId: { in: followingIds }, followingId: { in: pageIdsWithMutuals } },
      select: {
        followingId: true,
        follower: { select: { id: true, displayName: true, profilePictureUrl: true } },
      },
      take: pageIdsWithMutuals.length * 3,
    });
    for (const row of rows) {
      const list = mutualPreview.get(row.followingId) ?? [];
      if (list.length < 3) list.push(row.follower);
      mutualPreview.set(row.followingId, list);
    }
  }

  return {
    users: pageUsers.map((user) => toSuggestionUser({
      ...user,
      mutualFriends: mutualPreview.get(user.id) ?? [],
    } as RankedSuggestion)),
    pagination: pagination(safePage, total, safeLimit),
  };
}

// CONTACT PERSISTENCE MONITORING + SERIALIZATION (2026-12-02, ChatGPT
// pre-push review):
// (a) A failed user_contacts write is invisible to the user — Find
// Friends still works from the in-memory store — but feed ranking
// silently degrades (contacts stop ranking first). Count failures and
// emit one structured log line per failure so an admin watching logs
// can spot a broken persist. The line carries NO personal information:
// no user id, no phone hash, no contact id — only the running failure
// count and a coarse error class (Prisma code or error name).
// (b) Two concurrent matchContacts calls for the same owner run
// delete+insert transactions that can land out of order, leaving the
// table with the OLDER address book. Each persist is chained after the
// previous one for that owner, so replacements apply in call order.
// Different owners have separate chains and are unaffected. The chain
// never rejects (a failed persist is logged and the chain continues),
// and its map entry is dropped once it settles so the map does not
// grow forever.
let contactPersistFailures = 0;
export function getContactPersistFailures(): number {
  return contactPersistFailures;
}
function contactPersistErrorLabel(err: unknown): string {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code) return code;
    const name = (err as { name?: unknown }).name;
    if (typeof name === 'string' && name) return name;
  }
  return 'unknown';
}
function recordContactPersistFailure(err: unknown): void {
  contactPersistFailures++;
  console.error(JSON.stringify({ event: 'contacts_persist_failed', failures: contactPersistFailures, error: contactPersistErrorLabel(err) }));
}
const contactPersistChains = new Map<string, Promise<void>>();
function persistContactsSerialized(ownerId: string, ids: string[]): Promise<void> {
  const previous = contactPersistChains.get(ownerId) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(async () => {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.userContact.deleteMany({ where: { ownerId } });
        if (ids.length > 0) {
          await tx.userContact.createMany({
            data: ids.map((contactUserId) => ({ ownerId, contactUserId })),
            skipDuplicates: true,
          });
        }
      });
    } catch (e) {
      recordContactPersistFailure(e);
    }
  });
  contactPersistChains.set(ownerId, run);
  run.then(() => {
    if (contactPersistChains.get(ownerId) === run) contactPersistChains.delete(ownerId);
  });
  return run;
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
    select: { id: true, username: true, displayName: true, profilePictureUrl: true, coverPhotoUrl: true, isPrivate: true, isVerified: true, phone: true },
  });

  const matched = [];
  for (const user of users) {
    const normalized = normalizePhoneNumber(user.phone ?? '');
    if (!normalized) continue;
    for (const salt of salts) {
      if (wanted.has(contactHash(salt, normalized))) {
        matched.push({
          id: user.id,
          username: user.username,
          displayName: user.displayName,
          profilePictureUrl: user.profilePictureUrl,
          coverPhotoUrl: user.coverPhotoUrl,
          isPrivate: user.isPrivate,
          isVerified: user.isVerified,
          reason: 'contact' as const,
          reasonLabel: 'In your contacts',
          mutualCount: 0,
          mutualFriends: [],
        });
        break;
      }
    }
  }
  // The matched IDs are kept server-side (in-memory, 1-hour TTL, never
  // persisted or logged) so GET /api/suggestions/friends can put
  // contacts first without the client ever supplying user IDs.
  storeContactMatches(userId, matched.map((user) => user.id));
  // CONTACTS-FIRST FEED (owner order 2026-12-02): persist the same
  // matched IDs in user_contacts so the feed can rank this user's
  // contacts first. Atomic replace in one transaction: delete the
  // owner's old rows, then insert the new set — so the table always
  // mirrors the phone's current address book, and a failed insert
  // cannot leave the user with an empty list. A persist failure must
  // NOT break Find Friends (the in-memory store above still works),
  // so it is logged (structured, counted — see
  // recordContactPersistFailure) and swallowed. Replacements for one
  // owner are serialized (persistContactsSerialized) so two concurrent
  // syncs cannot land out of order.
  await persistContactsSerialized(userId, matched.map((user) => user.id));
  return { users: matched };
}
