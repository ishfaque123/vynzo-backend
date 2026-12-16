import { prisma } from '../config/prisma';
import { ApiError } from '../middleware/errorHandler';

// Welcome Back 100 Coins (owner order 2026-12-16): a user who was
// away for 7+ days gets a one-time 100 Coins gift card on return.
//
// WHY A MARKER, NOT A LIVE GAP CHECK: the moment a returning user
// makes any authenticated request, authMiddleware refreshes
// lastLoginDate to today, so "how long were they away" can no longer
// be derived. Instead eligibility is STAMPED into
// welcomeBackEligibleAt while the gap is still visible:
//   1. A scanner cycle (every 15 min, see server.ts) stamps users
//      who have already been inactive for 7+ days.
//   2. authMiddleware stamps a returning user whose previous
//      activity was 7+ days ago, before it refreshes lastLoginDate
//      (covers someone who returns minutes after crossing 7 days,
//      before the scanner's next run).
// The card then simply reads the marker, so it survives the return.
//
// ABUSE SAFETY (100 Coins is half a Coins Boost):
//   - Lifetime once per account: welcomeBackClaimedAt is flipped in
//     the same conditional update that pays the Coins, so double
//     taps / two phones can never pay twice, and going away again
//     never re-earns it (the scanner only stamps unclaimed users).
//   - Account must be at least 7 days old and have prior activity,
//     so a fresh account cannot farm it by waiting a week.
//   - One gift per device: the claiming device session id is stored
//     in a UNIQUE column, so a second account on the same device
//     cannot claim (the unique index, not just a check, enforces
//     it under races).
//   - AI accounts and non-active accounts are excluded.
//   - Kill switch: WELCOME_BACK_ENABLED=false.

export const WELCOME_BACK_COINS = 100;
export const WELCOME_BACK_INACTIVE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const STAMP_BATCH = 1000;

export function welcomeBackEnabled(): boolean {
  return process.env.WELCOME_BACK_ENABLED !== 'false';
}

export interface WelcomeBackCandidate {
  now: Date;
  createdAt: Date;
  lastLoginDate: Date | null;
  lastActiveAt: Date | null;
  accountStatus: string;
  isAi: boolean;
  eligibleAt: Date | null;
  claimedAt: Date | null;
}

// Pure eligibility rule, exported for tests. "Last activity" is the
// later of lastLoginDate (refreshed once per active day by
// authMiddleware) and lastActiveAt (login / socket disconnect).
export function isWelcomeBackEligible(c: WelcomeBackCandidate): boolean {
  if (c.accountStatus !== 'active' || c.isAi) return false;
  if (c.claimedAt || c.eligibleAt) return false;
  if (c.now.getTime() - c.createdAt.getTime() < WELCOME_BACK_INACTIVE_DAYS * DAY_MS) return false;
  const lastActivity = Math.max(c.lastLoginDate?.getTime() ?? 0, c.lastActiveAt?.getTime() ?? 0);
  if (!lastActivity) return false; // never active — nothing to welcome back
  return c.now.getTime() - lastActivity >= WELCOME_BACK_INACTIVE_DAYS * DAY_MS;
}

const candidateSelect = {
  id: true,
  createdAt: true,
  lastLoginDate: true,
  lastActiveAt: true,
  accountStatus: true,
  welcomeBackEligibleAt: true,
  welcomeBackClaimedAt: true,
} as const;

// Stamp one returning user (authMiddleware path). Cheap no-op unless
// the gap qualifies; the conditional update makes it idempotent.
export async function stampWelcomeBackIfEligible(userId: string): Promise<void> {
  if (!welcomeBackEnabled()) return;
  const row = await prisma.user.findUnique({ where: { id: userId }, select: candidateSelect });
  if (!row) return;
  const ai = await prisma.aIAgent.findFirst({ where: { userId }, select: { id: true } });
  const eligible = isWelcomeBackEligible({
    now: new Date(),
    createdAt: row.createdAt,
    lastLoginDate: row.lastLoginDate,
    lastActiveAt: row.lastActiveAt,
    accountStatus: row.accountStatus,
    isAi: Boolean(ai),
    eligibleAt: row.welcomeBackEligibleAt,
    claimedAt: row.welcomeBackClaimedAt,
  });
  if (!eligible) return;
  await prisma.user.updateMany({
    where: { id: userId, welcomeBackEligibleAt: null, welcomeBackClaimedAt: null },
    data: { welcomeBackEligibleAt: new Date() },
  });
}

// Scanner cycle: stamp dormant users in bounded batches so the gift
// is already waiting when they return. Oldest activity first.
export async function runWelcomeBackStampCycle(): Promise<{ stamped: number }> {
  if (!welcomeBackEnabled()) return { stamped: 0 };
  const now = new Date();
  const cutoff = new Date(now.getTime() - WELCOME_BACK_INACTIVE_DAYS * DAY_MS);
  const aiAgents = await prisma.aIAgent.findMany({ select: { userId: true } });
  const aiIds = aiAgents.map((a) => a.userId).filter((id): id is string => Boolean(id));

  const candidates = await prisma.user.findMany({
    where: {
      accountStatus: 'active',
      welcomeBackEligibleAt: null,
      welcomeBackClaimedAt: null,
      createdAt: { lte: cutoff },
      id: { notIn: aiIds },
      // Inactive 7+ days by BOTH activity signals (either one being
      // recent means the user was here), with at least one signal
      // present so never-active accounts are skipped.
      AND: [
        { OR: [{ lastLoginDate: null }, { lastLoginDate: { lte: cutoff } }] },
        { OR: [{ lastActiveAt: null }, { lastActiveAt: { lte: cutoff } }] },
        { OR: [{ lastLoginDate: { not: null } }, { lastActiveAt: { not: null } }] },
      ],
    },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
    take: STAMP_BATCH,
  });
  if (!candidates.length) return { stamped: 0 };
  const res = await prisma.user.updateMany({
    where: {
      id: { in: candidates.map((c) => c.id) },
      welcomeBackEligibleAt: null,
      welcomeBackClaimedAt: null,
    },
    data: { welcomeBackEligibleAt: now },
  });
  if (res.count > 0) {
    console.log(`[welcome-back] stamped ${res.count} dormant user(s) eligible for ${WELCOME_BACK_COINS} Coins`);
  }
  return { stamped: res.count };
}

export async function getWelcomeBackStatus(userId: string): Promise<{ available: boolean; coins: number }> {
  if (!welcomeBackEnabled()) return { available: false, coins: WELCOME_BACK_COINS };
  const row = await prisma.user.findUnique({
    where: { id: userId },
    select: { welcomeBackEligibleAt: true, welcomeBackClaimedAt: true, accountStatus: true },
  });
  const available = Boolean(row && row.accountStatus === 'active' && row.welcomeBackEligibleAt && !row.welcomeBackClaimedAt);
  return { available, coins: WELCOME_BACK_COINS };
}

export async function claimWelcomeBack(
  userId: string,
  deviceSessionId: string | null,
): Promise<{ coinsEarned: number; coinBalance: number }> {
  if (!welcomeBackEnabled()) {
    throw new ApiError(403, 'WELCOME_BACK_DISABLED', 'This gift is not available right now.');
  }
  try {
    const updated = await prisma.$transaction(async (tx) => {
      // Atomic lifetime-once flip + payment in one conditional
      // update: only the first claim matches (eligible set, not yet
      // claimed); every later attempt updates 0 rows.
      const res = await tx.user.updateMany({
        where: {
          id: userId,
          accountStatus: 'active',
          welcomeBackEligibleAt: { not: null },
          welcomeBackClaimedAt: null,
        },
        data: {
          welcomeBackClaimedAt: new Date(),
          welcomeBackDeviceSessionId: deviceSessionId,
          coinBalance: { increment: WELCOME_BACK_COINS },
        },
      });
      if (res.count !== 1) {
        throw new ApiError(409, 'WELCOME_BACK_NOT_AVAILABLE', 'This gift is not available.');
      }
      await tx.coinTransaction.create({
        data: { userId, amount: WELCOME_BACK_COINS, type: 'welcome_back' },
      });
      return tx.user.findUnique({ where: { id: userId }, select: { coinBalance: true } });
    });
    if (!updated) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');
    return { coinsEarned: WELCOME_BACK_COINS, coinBalance: updated.coinBalance };
  } catch (err: any) {
    // Unique device column: another account already claimed the gift
    // on this device. The transaction rolled back, so no Coins moved.
    if (err?.code === 'P2002') {
      throw new ApiError(409, 'WELCOME_BACK_DEVICE_USED', 'This gift was already claimed on this device.');
    }
    throw err;
  }
}
