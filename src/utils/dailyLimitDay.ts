import { normalizeCountry } from './country';

// Daily post/reel limit resets at 00:00 in the user's own timezone
// (owner order 2026-12-24: all countries). The client sends its IANA
// timezone in X-Timezone. To stop timezone-switch gaming, a client zone
// is trusted only when it belongs to the account country. Without a
// usable client zone, the account country's primary zone is used.
// Without either, UTC is the neutral fallback.

const PRIMARY_ZONE: Record<string, string> = {
  PK: 'Asia/Karachi', IN: 'Asia/Kolkata', BD: 'Asia/Dhaka', AF: 'Asia/Kabul',
  SA: 'Asia/Riyadh', AE: 'Asia/Dubai', QA: 'Asia/Qatar', KW: 'Asia/Kuwait',
  OM: 'Asia/Muscat', BH: 'Asia/Bahrain', TR: 'Europe/Istanbul',
  GB: 'Europe/London', US: 'America/New_York', CA: 'America/Toronto',
  AU: 'Australia/Sydney', DE: 'Europe/Berlin', FR: 'Europe/Paris',
  IT: 'Europe/Rome', ES: 'Europe/Madrid', NL: 'Europe/Amsterdam',
  CN: 'Asia/Shanghai', JP: 'Asia/Tokyo', KR: 'Asia/Seoul',
  MY: 'Asia/Kuala_Lumpur', ID: 'Asia/Jakarta', TH: 'Asia/Bangkok',
  SG: 'Asia/Singapore', LK: 'Asia/Colombo', NP: 'Asia/Kathmandu',
  IR: 'Asia/Tehran', IQ: 'Asia/Baghdad', EG: 'Africa/Cairo',
  ZA: 'Africa/Johannesburg', NG: 'Africa/Lagos', KE: 'Africa/Nairobi',
  BR: 'America/Sao_Paulo', MX: 'America/Mexico_City', RU: 'Europe/Moscow',
  TN: 'Africa/Tunis', CZ: 'Europe/Prague', JO: 'Asia/Amman',
  RO: 'Europe/Bucharest', TJ: 'Asia/Dushanbe', SI: 'Europe/Ljubljana',
  BE: 'Europe/Brussels', AT: 'Europe/Vienna', PL: 'Europe/Warsaw',
  NO: 'Europe/Oslo', SE: 'Europe/Stockholm', DK: 'Europe/Copenhagen',
  FI: 'Europe/Helsinki', PT: 'Europe/Lisbon', GR: 'Europe/Athens',
  UA: 'Europe/Kyiv', KZ: 'Asia/Almaty', UZ: 'Asia/Tashkent',
  YE: 'Asia/Aden', SY: 'Asia/Damascus', LB: 'Asia/Beirut',
  PS: 'Asia/Hebron', IL: 'Asia/Jerusalem', IE: 'Europe/Dublin',
  CH: 'Europe/Zurich', LU: 'Europe/Luxembourg', AL: 'Europe/Tirane',
  HR: 'Europe/Zagreb', RS: 'Europe/Belgrade', GE: 'Asia/Tbilisi',
  AM: 'Asia/Yerevan', AZ: 'Asia/Baku', VN: 'Asia/Ho_Chi_Minh',
  MM: 'Asia/Yangon', KH: 'Asia/Phnom_Penh', MV: 'Indian/Maldives',
  BT: 'Asia/Thimphu', DZ: 'Africa/Algiers', MA: 'Africa/Casablanca',
  LY: 'Africa/Tripoli', TZ: 'Africa/Dar_es_Salaam', UG: 'Africa/Kampala',
  GH: 'Africa/Accra', ET: 'Africa/Addis_Ababa',
};

// Extra valid zones for multi-zone countries in PRIMARY_ZONE.
const EXTRA_ZONES: Record<string, string[]> = {
  US: ['America/Chicago','America/Denver','America/Phoenix','America/Los_Angeles','America/Anchorage','Pacific/Honolulu','America/Detroit','America/Indiana/Indianapolis'],
  CA: ['America/Vancouver','America/Edmonton','America/Winnipeg','America/Halifax','America/St_Johns'],
  AU: ['Australia/Perth','Australia/Adelaide','Australia/Brisbane','Australia/Hobart','Australia/Darwin'],
  BR: ['America/Manaus','America/Fortaleza','America/Belem','America/Cuiaba','America/Rio_Branco'],
  MX: ['America/Monterrey','America/Tijuana','America/Mazatlan','America/Cancun','America/Chihuahua'],
  RU: ['Europe/Kaliningrad','Europe/Samara','Asia/Yekaterinburg','Asia/Omsk','Asia/Novosibirsk','Asia/Krasnoyarsk','Asia/Irkutsk','Asia/Yakutsk','Asia/Vladivostok','Asia/Magadan','Asia/Kamchatka'],
  ID: ['Asia/Makassar','Asia/Jayapura'],
  KZ: ['Asia/Aqtobe','Asia/Atyrau','Asia/Oral','Asia/Qyzylorda'],
  ES: ['Atlantic/Canary'],
  PT: ['Atlantic/Madeira','Atlantic/Azores'],
  UA: ['Europe/Kiev'],
};

export function isValidTimezone(raw?: string | null): raw is string {
  if (!raw || raw.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: raw }); return true; }
  catch { return false; }
}

export function resolveDailyLimitTimezone(clientTimezone?: string | null, accountCountry?: string | null): { timezone: string; source: 'client' | 'country' | 'utc' } {
  const country = normalizeCountry(accountCountry);
  const primary = country ? PRIMARY_ZONE[country] : undefined;
  if (isValidTimezone(clientTimezone)) {
    if (!country) return { timezone: clientTimezone, source: 'client' };
    if (clientTimezone === primary || (EXTRA_ZONES[country] ?? []).includes(clientTimezone)) {
      return { timezone: clientTimezone, source: 'client' };
    }
  }
  if (primary) return { timezone: primary, source: 'country' };
  return { timezone: 'UTC', source: 'utc' };
}

function dayInZone(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
function addDays(day: string, offset: number): string {
  const d = new Date(`${day}T00:00:00.000Z`); d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}
function offsetMs(at: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(at);
  const get = (t: string) => Number(parts.find((x) => x.type === t)?.value ?? 0);
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second')) - Math.floor(at.getTime() / 1000) * 1000;
}
export function dayStartUtc(day: string, timezone: string): Date {
  const wall = new Date(`${day}T00:00:00.000Z`).getTime();
  let start = wall - offsetMs(new Date(wall), timezone);
  // Re-check once for DST transitions near midnight.
  start = wall - offsetMs(new Date(start), timezone);
  return new Date(start);
}
export function dailyLimitWindow(timezone: string, now: Date = new Date()) {
  const day = dayInZone(now, timezone);
  return { day, timezone, start: dayStartUtc(day, timezone), end: dayStartUtc(addDays(day, 1), timezone) };
}
