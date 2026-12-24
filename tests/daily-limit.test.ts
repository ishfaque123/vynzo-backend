// Daily post/reel limit user-timezone boundary tests (2026-12-24).
// Run: npx ts-node --transpile-only tests/daily-limit.test.ts
import assert from 'node:assert';
import { dailyLimitWindow, resolveDailyLimitTimezone } from '../src/utils/dailyLimitDay';

// Pakistan user posts 22:00 PKT: reset 00:00 PKT = 19:00 UTC.
let w = dailyLimitWindow('Asia/Karachi', new Date('2026-12-24T22:00:00+05:00'));
assert.strictEqual(w.day, '2026-12-24');
assert.strictEqual(w.end.toISOString(), '2026-12-24T19:00:00.000Z');
// Bangladesh user same UTC instant is already 23:00; reset 18:00 UTC.
w = dailyLimitWindow('Asia/Dhaka', new Date('2026-12-24T17:00:00.000Z'));
assert.strictEqual(w.end.toISOString(), '2026-12-24T18:00:00.000Z');
// US Pacific client zone accepted for US account; reset midnight PST.
assert.strictEqual(resolveDailyLimitTimezone('America/Los_Angeles', 'US').timezone, 'America/Los_Angeles');
w = dailyLimitWindow('America/Los_Angeles', new Date('2026-12-24T22:00:00-08:00'));
assert.strictEqual(w.end.toISOString(), '2026-12-25T08:00:00.000Z');
// Gaming guard: PK account sending US zone falls back to Karachi.
assert.strictEqual(resolveDailyLimitTimezone('America/New_York', 'PK').timezone, 'Asia/Karachi');
// Old app, no header: account country primary zone.
assert.strictEqual(resolveDailyLimitTimezone(null, 'Bangladesh').timezone, 'Asia/Dhaka');
// Unknown country + valid client zone: client zone.
assert.strictEqual(resolveDailyLimitTimezone('Europe/London', null).timezone, 'Europe/London');
// Unknown both / invalid zone: UTC.
assert.strictEqual(resolveDailyLimitTimezone('Not/AZone', null).timezone, 'UTC');
assert.strictEqual(resolveDailyLimitTimezone(null, null).timezone, 'UTC');
// DST spring-forward day in New York still starts/ends at local midnight.
w = dailyLimitWindow('America/New_York', new Date('2026-03-08T12:00:00-04:00'));
assert.strictEqual(w.start.toISOString(), '2026-03-08T05:00:00.000Z');
assert.strictEqual(w.end.toISOString(), '2026-03-09T04:00:00.000Z');
console.log('daily-limit tests: ALL PASS');
