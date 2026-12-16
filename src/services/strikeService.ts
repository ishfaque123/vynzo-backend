import { prisma } from '../config/prisma';
import { ApiError } from '../middleware/errorHandler';
import {
  STRIKE_BOOST_COINS_COST,
  STRIKE_BOOST_HOURS,
  STRIKE_COINS_PER_DAY,
  STRIKE_CYCLE_DAYS,
  STRIKE_TIMEZONE,
} from '../config/strike';

// Strike (7-day daily streak) + Coins (owner order 2026-12-04).
// Every day the user taps Claim on /strike and earns the day's Coins
// (Day 1 = 20 ... Day 7 = 140, +20/day). Coins are spent on Coins
// Boosts (see createCoinsBoost in boostService.ts).
//
// DAY BOUNDARY: the calendar day is taken in Asia/Karachi (the app's
// users are in Pakistan) and stored as a plain 'YYYY-MM-DD' string
// (strikeLastClaimDay), so "one claim per day" is exact and never
// depends on the server's own timezone.
//
// MISSED-DAY RULE (DECIDED, owner Dec 4 23:50): miss one day and the
// streak RESTARTS from Day 1 — there is no grace day and no freeze.
// After Day 7 is claimed the cycle is complete and the next claim
// starts a new cycle at Day 1.
//
// RACE SAFETY: a claim is an optimistic-lock update — the User row is
// updated only where strikeLastClaimDay still equals the value read
// just before, so two simultaneous claims can never both award Coins
// (the loser gets 409 STRIKE_ALREADY_CLAIMED). A Coins Boost deducts
// with a conditional update (coinBalance >= cost), so the balance can
// never go negative.

export type StrikeDayState = 'claimed' | 'today' | 'upcoming';

export interface StrikeDay {
  day: number;
  coins: number;
  state: StrikeDayState;
}

export interface StrikeStatus {
  coinBalance: number;
  streak: number;
  bestStreak: number;
  totalClaims: number;
  todayClaimed: boolean;
  canClaim: boolean;
  // The day the user is on in this cycle (1..7) — today's day,
  // whether already claimed or still to claim.
  currentDay: number;
  coinsForToday: number;
  // True when the most recent claim finished Day 7 (a full cycle).
  cycleComplete: boolean;
  // True when claiming today restarts the streak from Day 1 because a
  // day was missed (shown as a gentle note, never as an error).
  willRestart: boolean;
  days: StrikeDay[];
  boostCost: number;
  // Duration of a Coins Boost, in HOURS (owner Dec 5 00:11, "200
  // Coins 1 Hour"). The Strike page shows it as "200 Coins = 1-hour
  // Boost".
  boostHours: number;
}

// 'YYYY-MM-DD' in Asia/Karachi for the given instant.
export function pkDay(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: STRIKE_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

// Add (or subtract) whole days to a 'YYYY-MM-DD' string. Parsed as a
// UTC date so the arithmetic never crosses a daylight-saving boundary
// (Asia/Karachi has no DST, but the UTC parse keeps this correct even
// if the timezone ever changes).
export function addDays(dayStr: string, offset: number): string {
  const d = new Date(`${dayStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

const strikeSelect = {
  coinBalance: true,
  strikeStreak: true,
  strikeLastClaimDay: true,
  strikeBestStreak: true,
  strikeTotalClaims: true,
} as const;

type StrikeRow = {
  coinBalance: number;
  strikeStreak: number;
  strikeLastClaimDay: string | null;
  strikeBestStreak: number;
  strikeTotalClaims: number;
};

// Exported for unit tests (strike-claim.test): the day/state math is
// pure — it takes a user row and a clock, never the database.
export function buildStatus(row: StrikeRow, now: Date): StrikeStatus {
  const today = pkDay(now);
  const yesterday = addDays(today, -1);
  const last = row.strikeLastClaimDay;
  const streak = row.strikeStreak;

  const todayClaimed = last === today;
  // The day the user is on in this cycle.
  let currentDay: number;
  let willRestart = false;
  let cycleComplete = false;
  if (todayClaimed) {
    // Claimed today: the streak already includes today.
    currentDay = Math.min(Math.max(streak, 1), STRIKE_CYCLE_DAYS);
    cycleComplete = currentDay === STRIKE_CYCLE_DAYS;
  } else if (last === yesterday) {
    // Continuing: yesterday's claim was the last one. A finished
    // cycle (streak 7) starts a new one at Day 1.
    currentDay = streak >= STRIKE_CYCLE_DAYS ? 1 : streak + 1;
    cycleComplete = streak >= STRIKE_CYCLE_DAYS;
  } else {
    // Never claimed, or a day was missed — restart from Day 1
    // (owner decision Dec 4 23:50).
    currentDay = 1;
    willRestart = streak > 0;
  }

  const days: StrikeDay[] = STRIKE_COINS_PER_DAY.map((coins, i) => {
    const day = i + 1;
    const state: StrikeDayState =
      day < currentDay ? 'claimed' : day === currentDay ? (todayClaimed ? 'claimed' : 'today') : 'upcoming';
    return { day, coins, state };
  });

  return {
    coinBalance: row.coinBalance,
    streak,
    bestStreak: row.strikeBestStreak,
    totalClaims: row.strikeTotalClaims,
    todayClaimed,
    canClaim: !todayClaimed,
    currentDay,
    coinsForToday: STRIKE_COINS_PER_DAY[currentDay - 1],
    cycleComplete,
    willRestart,
    days,
    boostCost: STRIKE_BOOST_COINS_COST,
    boostHours: STRIKE_BOOST_HOURS,
  };
}

export async function getStrikeStatus(userId: string): Promise<StrikeStatus> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: strikeSelect });
  if (!row) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');
  return buildStatus(row, new Date());
}

export async function getCoinBalance(userId: string): Promise<{ coinBalance: number }> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { coinBalance: true } });
  if (!row) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');
  return { coinBalance: row.coinBalance };
}

export async function claimStrike(userId: string): Promise<StrikeStatus & { coinsEarned: number }> {
  const now = new Date();
  const today = pkDay(now);
  const row = await prisma.user.findUnique({ where: { id: userId }, select: strikeSelect });
  if (!row) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');

  const status = buildStatus(row, now);
  if (status.todayClaimed) {
    throw new ApiError(409, 'STRIKE_ALREADY_CLAIMED', 'You already claimed today. Come back tomorrow.');
  }

  const coins = status.coinsForToday;
  const newStreak = status.currentDay;
  const newBest = Math.max(row.strikeBestStreak, newStreak);

  // Optimistic lock on strikeLastClaimDay: only the first of two
  // simultaneous claims matches (the winner moves the day to today);
  // the loser updates 0 rows and gets 409 instead of double Coins.
  const updated = await prisma.$transaction(async (tx) => {
    const res = await tx.user.updateMany({
      where: { id: userId, strikeLastClaimDay: row.strikeLastClaimDay },
      data: {
        coinBalance: { increment: coins },
        strikeStreak: newStreak,
        strikeLastClaimDay: today,
        strikeBestStreak: newBest,
        strikeTotalClaims: { increment: 1 },
        // Claiming ends the win-back sequence: the dormant-user
        // reminder counter starts fresh if they go quiet again.
        strikeWinbackCount: 0,
      },
    });
    if (res.count !== 1) {
      throw new ApiError(409, 'STRIKE_ALREADY_CLAIMED', 'You already claimed today. Come back tomorrow.');
    }
    await tx.coinTransaction.create({
      data: { userId, amount: coins, type: 'claim' },
    });
    return tx.user.findUnique({ where: { id: userId }, select: strikeSelect });
  });

  if (!updated) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');
  const newStatus = buildStatus(updated, now);
  return { ...newStatus, coinsEarned: coins };
}
