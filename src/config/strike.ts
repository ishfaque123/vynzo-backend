// Strike (7-day daily streak) + Coins — SINGLE SOURCE OF TRUTH.
//
// Owner order 2026-12-04: every day the user taps Claim on the Strike
// page (/strike) and earns Coins; Coins are then spent to Boost their
// own post. Clients NEVER hardcode these values: they read them from
// GET /api/strike/status (schedule + boost cost) and GET
// /api/boosts/config (coinsBoost). Amounts are also re-derived
// server-side when a claim or a Coins Boost is created — the client's
// numbers are never trusted.
//
// HOW TO CHANGE THE NUMBERS LATER (owner decisions still open):
// - Boost cost/duration: change STRIKE_BOOST_COINS_COST and
//   STRIKE_BOOST_HOURS below (one line each). DECIDED (owner Dec 5
//   00:11, "200 Coins 1 Hour", said twice): 200 Coins = 1 HOUR Boost.
//   There is NO day option for a Coins Boost — only the 1-hour Boost
//   is built. If the owner later wants a day option, add it as a
//   separate price/duration pair (do not stretch the hour values).
// - Coins per day: change STRIKE_COINS_PER_DAY below (one line).
// - Missed-day rule: DECIDED (owner Dec 4 23:50) — miss one day and
//   the streak RESTARTS from Day 1 ("Ak ba day miss start say
//   start"). STRIKE_MISSED_DAY_RESTARTS documents it; the claim
//   logic in strikeService.ts implements it. Do not flip this flag
//   without the owner's word.

// Coins earned per streak day, Day 1..7 (owner, +20/day).
export const STRIKE_COINS_PER_DAY: readonly number[] = [20, 40, 60, 80, 100, 120, 140];

// Days in one streak cycle. After Day 7 is claimed the next claim
// starts a new cycle at Day 1.
export const STRIKE_CYCLE_DAYS = 7;

// DECIDED (owner Dec 4 23:50): missing one day restarts the streak
// from Day 1. (A "grace day" was never offered; the owner chose the
// strict restart.)
export const STRIKE_MISSED_DAY_RESTARTS = true;

// DECIDED (owner Dec 5 00:11, "200 Coins 1 Hour"): Coins for one
// Boost — 200 Coins buys a 1-HOUR Boost.
export const STRIKE_BOOST_COINS_COST = 200;
// Duration of a Coins Boost, in HOURS. A Coins Boost always runs
// exactly this long and starts immediately (no admin approval, no
// payment screenshot — the Coins are the payment). (Was days before
// Dec 5 00:18 — the owner replaced the 1-day Boost with a 1-hour one.)
export const STRIKE_BOOST_HOURS = 1;

// The calendar day for "one claim per day" is taken in this timezone
// (the app's users are in Pakistan). Stored as a plain 'YYYY-MM-DD'
// string on the user row (strikeLastClaimDay) so the day boundary is
// exact and never depends on the server's own timezone.
export const STRIKE_TIMEZONE = 'Asia/Karachi';

// Weekly Challenge tasks (owner order 2026-12-14, corrected same
// night: WEEKLY challenge, not daily; claim any day once per week).
// Progress counts from Monday 00:00 to Sunday 24:00 Asia/Karachi and
// resets every Monday. Each completed task can be claimed on any day
// of that week, exactly once per week. Targets/rewards decided by
// owner: follow 50 = 20, like 500 = 25, comment 25 = 25,
// watch 10 reels = 10, get 10 new followers = 30.
export interface WeeklyTaskDef {
  key: string;
  target: number;
  coins: number;
}

export const WEEKLY_TASKS: readonly WeeklyTaskDef[] = [
  { key: 'follow', target: 50, coins: 20 },
  { key: 'like', target: 500, coins: 25 },
  { key: 'comment', target: 25, coins: 25 },
  { key: 'watch', target: 10, coins: 10 },
  { key: 'new_followers', target: 10, coins: 30 },
];
