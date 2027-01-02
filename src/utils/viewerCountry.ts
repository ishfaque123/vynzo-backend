import { isIP } from 'node:net';
import geoip from 'geoip-lite';
import { normalizeCountry } from './country';

// Current request country for feed ranking (owner order 2027-01-02).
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
    // T1 = Tor exit node: the exit country is meaningless, so go
    // straight to the profile-country fallback (Claude review
    // 2027-01-02). XX = Cloudflare could not place the IP; GeoIP
    // below still gets its chance.
    if (code === 'T1') return null;
    if (/^[A-Z]{2}$/.test(code) && code !== 'XX') {
      const known = normalizeCountry(code);
      if (known) return known;
    }
  }
  // Never read the leftmost x-forwarded-for entry: a client can forge
  // it. cf-connecting-ip is set by Cloudflare itself; otherwise
  // Express req.ip already accounts for the one trusted proxy hop
  // (app.set('trust proxy', 1)), and the socket address is last.
  // Take the first candidate that is a real IP, so a bad
  // cf-connecting-ip value cannot block a valid req.ip.
  const cfIp = req.headers['cf-connecting-ip'];
  const candidates = [
    typeof cfIp === 'string' ? cfIp : '',
    req.ip || '',
    req.socket?.remoteAddress || '',
  ];
  let clean = '';
  for (const candidate of candidates) {
    const value = candidate.replace('::ffff:', '').trim();
    if (value && isIP(value)) {
      clean = value;
      break;
    }
  }
  if (!clean) return null;
  try {
    return normalizeCountry(geoip.lookup(clean)?.country);
  } catch {
    return null;
  }
}
