import geoip from 'geoip-lite';
import { normalizeCountry } from './country';

// Login/current country for feed ranking (owner order 2027-01-02).
//
// The profile country is user-selected: anyone can pick any country,
// so it must not decide which country's posts a viewer gets first.
// The country the request actually comes from wins instead — the same
// rule house ads already use ("profile country is user-editable").
//
// Order: Cloudflare cf-ipcountry (freshest, set by the proxy) ->
// geoip-lite on the client IP -> null. Callers fall back to the
// profile country only when this returns null, so a viewer with no
// IP evidence keeps the old behaviour. A VPN viewer's country is the
// VPN country; no server-side signal can see through that.
export function resolveViewerCountry(req: {
  headers: Record<string, unknown>;
  ip?: string;
  socket?: { remoteAddress?: string } | null;
}): string | null {
  const raw = req.headers['cf-ipcountry'];
  if (typeof raw === 'string') {
    const code = raw.trim().toUpperCase();
    // Cloudflare sends XX / T1 when it cannot place the IP.
    if (/^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'T1') {
      const known = normalizeCountry(code);
      if (known) return known;
    }
  }
  const forwarded = req.headers['x-forwarded-for'];
  const ip =
    (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : '') ||
    req.ip ||
    req.socket?.remoteAddress ||
    '';
  const clean = ip.replace('::ffff:', '').trim();
  if (!clean) return null;
  try {
    return normalizeCountry(geoip.lookup(clean)?.country);
  } catch {
    return null;
  }
}
