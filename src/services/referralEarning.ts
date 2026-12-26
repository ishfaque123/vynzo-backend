import { normalizeCountry } from '../utils/country';

// Referral earning (owner order 2026-12-26): USA, UK, Saudi Arabia, UAE,
// Canada, Germany, Australia and Netherlands referrers earn. Bangladesh and
// India were removed the same day. The first 25 referrals pay nothing; from
// referral 26 each referral earns $0.05, confirmed after the referred user
// is active on 3 different days. Country names are never shown in the UI.
export const REFERRAL_EARNING_COUNTRIES = new Set(['US', 'GB', 'SA', 'AE', 'CA', 'DE', 'AU', 'NL']);
export const REFERRAL_FREE_COUNT = 25;
export const REFERRAL_EARNING_AMOUNT = 0.05;
export const REFERRAL_ACTIVE_DAYS_REQUIRED = 3;

export type ReferralEarningStatus = 'none' | 'pending' | 'hold' | 'confirmed';

export interface ReferralEarningDecision {
  status: ReferralEarningStatus;
  amount: number;
  reason: string;
}

export function isReferralEarningCountry(raw?: string | null): boolean {
  const code = normalizeCountry(raw);
  return code !== null && REFERRAL_EARNING_COUNTRIES.has(code);
}

/**
 * Decide the earning state for one new referral.
 * - Referrals 1-25 never pay.
 * - Only eligible-country referrers earn.
 * - The referred signup must also look eligible-country: account country and IP
 *   country must agree. Missing IP country or a mismatch (possible
 *   VPN) puts the earning on hold; the referral itself still counts.
 */
export function decideReferralEarning(input: {
  referralNumber: number;
  referrerCountry?: string | null;
  referredCountry?: string | null;
  ipCountry?: string | null;
}): ReferralEarningDecision {
  if (input.referralNumber <= REFERRAL_FREE_COUNT) {
    return { status: 'none', amount: 0, reason: 'FIRST_25_FREE' };
  }
  if (!isReferralEarningCountry(input.referrerCountry)) {
    return { status: 'none', amount: 0, reason: 'REFERRER_COUNTRY_NOT_ELIGIBLE' };
  }
  const ip = normalizeCountry(input.ipCountry);
  if (!ip) {
    return { status: 'hold', amount: REFERRAL_EARNING_AMOUNT, reason: 'IP_COUNTRY_UNKNOWN' };
  }
  if (!REFERRAL_EARNING_COUNTRIES.has(ip)) {
    return { status: 'hold', amount: REFERRAL_EARNING_AMOUNT, reason: 'IP_COUNTRY_NOT_ELIGIBLE' };
  }
  const referred = normalizeCountry(input.referredCountry);
  if (referred && referred !== ip) {
    return { status: 'hold', amount: REFERRAL_EARNING_AMOUNT, reason: 'COUNTRY_MISMATCH' };
  }
  return { status: 'pending', amount: REFERRAL_EARNING_AMOUNT, reason: 'WAITING_ACTIVE_DAYS' };
}
