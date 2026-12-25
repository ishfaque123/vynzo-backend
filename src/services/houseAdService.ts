import { createHash } from 'crypto';
import { Request } from 'express';
import { prisma } from '../config/prisma';
import { normalizeCountry } from '../utils/country';

// House ad system (owner order 2026-12-26): AdSense-style Sponsored
// banner inside the home feed. Not a user post. First campaign is a
// movie trailer banner shown only to viewers in Pakistan, and it
// stops automatically once its counted views reach the view cap
// (1000) or its counted clicks reach the click cap (50), whichever
// comes first (owner order 2026-12-26).
//
// View counting is honest: at most one counted view per viewer per
// hour. The unique index on (ad_id, viewer_key, hour_bucket) makes
// the guard race-safe, the same pattern as BoostLinkClick. Refreshing
// the feed inside the same hour never moves the counter.
//
// Country rule: the Cloudflare IP country (cf-ipcountry) wins. If it
// is present and is not the target country, the ad is not shown even
// when the account country matches, because the profile country is
// user-editable. Only when there is no IP country do we fall back to
// the signed-in account country. No country evidence means no ad.
//
// Every query is wrapped so a missing table (deploy before the SQL
// migration) returns "no ad" instead of breaking the feed.

export interface HouseAd {
  id: string;
  title: string;
  body: string | null;
  imageUrl: string;
  linkUrl: string;
  buttonText: string;
  sponsorName: string;
}

interface HouseAdRow {
  id: string;
  title: string;
  body: string | null;
  image_url: string;
  link_url: string;
  button_text: string;
  sponsor_name: string;
  target_country: string;
  view_cap: number;
  view_count: number;
  click_cap: number;
  click_count: number;
}

function ipCountry(req: Request): string | null {
  const raw = req.headers['cf-ipcountry'];
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase();
  // Cloudflare sends XX / T1 when it cannot place the IP.
  if (!/^[A-Z]{2}$/.test(code) || code === 'XX' || code === 'T1') return null;
  return code;
}

async function viewerCountry(req: Request): Promise<string | null> {
  const fromIp = ipCountry(req);
  if (fromIp) return fromIp;
  if (req.user?.id) {
    try {
      const user = await prisma.user.findUnique({
        where: { id: req.user.id },
        select: { country: true },
      });
      return normalizeCountry(user?.country);
    } catch {
      return null;
    }
  }
  return null;
}

function viewerKey(req: Request): string {
  if (req.user?.id) return `u:${req.user.id}`;
  const forwarded = req.headers['x-forwarded-for'];
  const ip =
    (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : '') ||
    req.ip ||
    req.socket?.remoteAddress ||
    'unknown';
  const agent = req.headers['user-agent'] ?? '';
  const hash = createHash('sha256').update(`${ip}|${agent}`).digest('hex');
  return `g:${hash}`;
}

async function activeAdRow(): Promise<HouseAdRow | null> {
  try {
    const rows = await prisma.$queryRaw<HouseAdRow[]>`
      SELECT id, title, body, image_url, link_url, button_text,
             sponsor_name, target_country, view_cap, view_count,
             click_cap, click_count
      FROM house_ads
      WHERE is_active = 1 AND view_count < view_cap AND click_count < click_cap
      ORDER BY created_at ASC
      LIMIT 1`;
    return rows[0] ?? null;
  } catch {
    return null;
  }
}

export async function getFeedHouseAd(req: Request): Promise<HouseAd | null> {
  const ad = await activeAdRow();
  if (!ad) return null;
  const country = await viewerCountry(req);
  if (country !== ad.target_country.toUpperCase()) return null;
  return {
    id: ad.id,
    title: ad.title,
    body: ad.body,
    imageUrl: ad.image_url,
    linkUrl: ad.link_url,
    buttonText: ad.button_text,
    sponsorName: ad.sponsor_name,
  };
}

export async function recordHouseAdView(
  req: Request,
  adId: string,
): Promise<{ counted: boolean; viewCount: number | null }> {
  const ad = await activeAdRow();
  if (!ad || ad.id !== adId) return { counted: false, viewCount: null };

  const country = await viewerCountry(req);
  if (country !== ad.target_country.toUpperCase()) {
    return { counted: false, viewCount: ad.view_count };
  }

  const hourBucket = Math.floor(Date.now() / 3_600_000);
  const key = viewerKey(req);

  try {
    return await prisma.$transaction(async (tx) => {
      // Claim one counted view for this viewer in this hour. A repeat
      // inside the hour inserts nothing and the counter does not move.
      const inserted = await tx.$executeRaw`
        INSERT IGNORE INTO house_ad_views (id, ad_id, viewer_key, hour_bucket)
        VALUES (UUID(), ${adId}, ${key}, ${hourBucket})`;
      if (inserted === 0) {
        return { counted: false, viewCount: ad.view_count };
      }
      // Atomic cap guard: the counter can never pass the view cap,
      // even when two viewers race for the last view.
      const updated = await tx.$executeRaw`
        UPDATE house_ads
        SET view_count = view_count + 1,
            is_active = CASE WHEN view_count + 1 >= view_cap THEN 0 ELSE is_active END
        WHERE id = ${adId} AND view_count < view_cap AND click_count < click_cap`;
      if (updated === 0) {
        return { counted: false, viewCount: ad.view_cap };
      }
      const rows = await tx.$queryRaw<{ view_count: number }[]>`
        SELECT view_count FROM house_ads WHERE id = ${adId} LIMIT 1`;
      return { counted: true, viewCount: rows[0]?.view_count ?? null };
    });
  } catch {
    return { counted: false, viewCount: null };
  }
}

export async function recordHouseAdClick(
  req: Request,
  adId: string,
): Promise<{ counted: boolean; clickCount: number | null }> {
  const ad = await activeAdRow();
  if (!ad || ad.id !== adId) return { counted: false, clickCount: null };

  const country = await viewerCountry(req);
  if (country !== ad.target_country.toUpperCase()) {
    return { counted: false, clickCount: ad.click_count };
  }

  const hourBucket = Math.floor(Date.now() / 3_600_000);
  const key = viewerKey(req);

  try {
    return await prisma.$transaction(async (tx) => {
      // Claim one counted click for this viewer in this hour, the
      // same guard as views. Repeated clicking inside the hour
      // inserts nothing and the counter does not move.
      const inserted = await tx.$executeRaw`
        INSERT IGNORE INTO house_ad_clicks (id, ad_id, viewer_key, hour_bucket)
        VALUES (UUID(), ${adId}, ${key}, ${hourBucket})`;
      if (inserted === 0) {
        return { counted: false, clickCount: ad.click_count };
      }
      // Atomic cap guard: the counter can never pass the click cap,
      // even when two viewers race for the last click. Reaching the
      // click cap deactivates the ad, same as reaching the view cap.
      const updated = await tx.$executeRaw`
        UPDATE house_ads
        SET click_count = click_count + 1,
            is_active = CASE WHEN click_count + 1 >= click_cap THEN 0 ELSE is_active END
        WHERE id = ${adId} AND click_count < click_cap AND view_count < view_cap`;
      if (updated === 0) {
        return { counted: false, clickCount: ad.click_cap };
      }
      const rows = await tx.$queryRaw<{ click_count: number }[]>`
        SELECT click_count FROM house_ads WHERE id = ${adId} LIMIT 1`;
      return { counted: true, clickCount: rows[0]?.click_count ?? null };
    });
  } catch {
    return { counted: false, clickCount: null };
  }
}
