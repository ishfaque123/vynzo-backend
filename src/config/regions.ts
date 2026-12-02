// Static country-to-region map for the "World" friend suggestions.
// A user in Pakistan sees users from nearby countries first (same region),
// then users from the rest of the world. Countries not listed here have no
// region and always fall into the "rest of the world" group. Country codes
// are ISO 3166-1 alpha-2, matching the `country` column on the User model.

export const COUNTRY_REGIONS: Record<string, string[]> = {
  'south-asia': ['PK', 'IN', 'BD', 'AF', 'NP', 'LK', 'BT', 'MV'],
  'southeast-asia': ['TH', 'VN', 'ID', 'MY', 'SG', 'PH', 'MM', 'KH', 'LA', 'BN', 'TL'],
  'east-asia': ['CN', 'JP', 'KR', 'TW', 'HK', 'MO', 'MN'],
  'central-asia': ['KZ', 'UZ', 'TM', 'KG', 'TJ'],
  'west-asia': ['SA', 'AE', 'QA', 'KW', 'BH', 'OM', 'YE', 'JO', 'LB', 'SY', 'IQ', 'IR', 'TR', 'IL', 'PS', 'CY', 'GE', 'AM', 'AZ'],
  europe: [
    'GB', 'IE', 'FR', 'DE', 'IT', 'ES', 'PT', 'NL', 'BE', 'LU', 'CH', 'AT',
    'SE', 'NO', 'DK', 'FI', 'IS', 'PL', 'CZ', 'SK', 'HU', 'SI', 'HR', 'BA',
    'RS', 'ME', 'AL', 'GR', 'RO', 'BG', 'UA', 'BY', 'MD', 'RU', 'EE', 'LV',
    'LT', 'MT',
  ],
  africa: [
    'NG', 'KE', 'ZA', 'EG', 'MA', 'DZ', 'TN', 'LY', 'ET', 'GH', 'UG', 'TZ',
    'ZM', 'ZW', 'AO', 'CM', 'CI', 'SN', 'ML', 'BF', 'NE', 'TD', 'SD', 'SS',
    'SO', 'DJ', 'ER', 'RW', 'BI', 'MW', 'MZ', 'BW', 'NA', 'MG', 'MU', 'CV',
    'GW',
  ],
  'north-america': ['US', 'CA', 'MX', 'GT', 'BZ', 'HN', 'SV', 'NI', 'CR', 'PA', 'CU', 'DO', 'HT', 'JM', 'TT', 'BS', 'BB'],
  'south-america': ['BR', 'AR', 'CL', 'CO', 'PE', 'VE', 'EC', 'BO', 'PY', 'UY', 'GY', 'SR'],
  oceania: ['AU', 'NZ', 'FJ', 'PG', 'SB', 'VU', 'WS', 'TO', 'KI'],
};

// The region a country belongs to, or null when the country is not mapped.
export function regionOf(country: string | null | undefined): string | null {
  if (!country) return null;
  for (const [region, codes] of Object.entries(COUNTRY_REGIONS)) {
    if (codes.includes(country)) return region;
  }
  return null;
}

// All country codes in a region.
export function countriesInRegion(region: string | null): string[] {
  if (!region) return [];
  return COUNTRY_REGIONS[region] ?? [];
}
