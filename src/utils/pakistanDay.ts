import { STRIKE_TIMEZONE } from '../config/strike';

// Shared Asia/Karachi calendar-day helpers. Daily Strike and Weekly Challenge reset at Pakistan midnight,
// never on a rolling 24-hour window and never in the server timezone.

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

// UTC instant of 00:00 Asia/Karachi on a 'YYYY-MM-DD' day. Computed
// from the zone offset at that date (Asia/Karachi has no DST, but
// this stays correct if that ever changes). Pure — exported for tests.
export function pkDayStartUtc(dayStr: string): Date {
  const wallAsUtc = new Date(`${dayStr}T00:00:00.000Z`).getTime();
  const offset = pkOffsetMs(new Date(wallAsUtc));
  return new Date(wallAsUtc - offset);
}

function pkOffsetMs(at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: STRIKE_TIMEZONE,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

// The current Asia/Karachi calendar day as a half-open UTC window
// [start, end). A row created at any time today counts; at exactly
// 00:00 PKT the next window begins and the daily limit resets.
export function pkTodayWindow(now: Date = new Date()): { day: string; start: Date; end: Date } {
  const day = pkDay(now);
  return {
    day,
    start: pkDayStartUtc(day),
    end: pkDayStartUtc(addDays(day, 1)),
  };
}
