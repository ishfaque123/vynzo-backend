// Weekly Challenge pure-logic tests (owner order 2026-12-14).
// Run: npx ts-node --transpile-only tests/weekly-tasks.test.ts
import assert from 'node:assert';
import {
  pkWeekStart,
  pkDayStartUtc,
  isCountableComment,
  countCommentProgress,
} from '../src/services/weeklyTaskService';
import { WEEKLY_TASKS } from '../src/config/strike';

// Exact owner targets/rewards.
assert.deepStrictEqual(
  WEEKLY_TASKS.map((t) => [t.key, t.target, t.coins]),
  [
    ['follow', 50, 20],
    ['like', 500, 25],
    ['comment', 25, 25],
    ['watch', 10, 10],
    ['new_followers', 10, 30],
  ],
);

// Week starts Monday Asia/Karachi. 2026-12-14 is a Monday;
// 2026-12-13 (Sunday) belongs to the week starting 2026-12-07.
assert.strictEqual(pkWeekStart(new Date('2026-12-14T00:30:00+05:00')), '2026-12-14');
assert.strictEqual(pkWeekStart(new Date('2026-12-13T23:59:00+05:00')), '2026-12-07');
assert.strictEqual(pkWeekStart(new Date('2026-12-20T12:00:00+05:00')), '2026-12-14'); // Sunday
assert.strictEqual(pkWeekStart(new Date('2026-12-21T00:00:00+05:00')), '2026-12-21'); // next Monday resets

// PKT midnight = 19:00 UTC previous day.
assert.strictEqual(pkDayStartUtc('2026-12-14').toISOString(), '2026-12-13T19:00:00.000Z');

// Comments: emoji-only and too-short never count; real words count.
assert.strictEqual(isCountableComment('🔥🔥🔥'), false);
assert.strictEqual(isCountableComment('hi'), false);
assert.strictEqual(isCountableComment('  nice video  '), true);
assert.strictEqual(isCountableComment('بہت خوب'), true);

// Distinct targets; identical repeat text counts once.
assert.strictEqual(
  countCommentProgress([
    { targetId: 'post:1', content: 'great post' },
    { targetId: 'post:1', content: 'another comment' },
    { targetId: 'post:2', content: 'Great   Post' },
    { targetId: 'reel:3', content: '🔥🔥' },
    { targetId: 'reel:4', content: 'love this' },
  ]),
  2,
);

console.log('weekly-tasks tests: ALL PASS');
