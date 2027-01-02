// Admin View guard + masking tests (2027-01-01, Claude rounds 1-3).
// Run: npx ts-node --transpile-only tests/impersonation-guard.test.ts
import assert from 'node:assert';
import { isAllowedViewRead, normalizeGuardPath } from '../src/middleware/impersonationReadOnly';
import { maskPrivateProfileForView, maskPublicProfileForView, toPublicProfile } from '../src/services/userService';
import { isImpersonationExitNoOp } from '../src/config/impersonation';

const allowed: Array<[string, string]> = [
  ['GET', '/api/health'],
  ['GET', '/api/auth/me'],
  ['GET', '/api/auth/impersonation/me'],
  ['GET', '/api/users/me'],
  // Dashboard writes gated off in view mode (monetization page read).
  ['GET', '/api/users/me/dashboard'],
  ['GET', '/api/users/search'],
  ['GET', '/api/users/someuser'],
  ['GET', '/api/posts'],
  ['GET', '/api/posts/abc123'],
  ['GET', '/api/reels'],
  ['GET', '/api/payout/earnings'],
  ['GET', '/api/payout/history'],
  ['GET', '/api/strike/status'],
];
for (const [m, p] of allowed) assert.strictEqual(isAllowedViewRead(m, p), true, `allow ${m} ${p}`);

const denied: Array<[string, string]> = [
  ['POST', '/api/posts'],
  ['POST', '/api/posts/abc/like'],
  ['DELETE', '/api/posts/abc'],
  ['HEAD', '/api/posts'],
  ['GET', '/api/messages'],
  ['GET', '/api/Messages'],
  ['GET', '/api/%6dessages'],
  ['GET', '/api/settings'],
  ['GET', '/api/devices'],
  ['GET', '/api/auth/accounts'],
  ['GET', '/api/admin/users'],
  ['GET', '/api/payout/methods'],
  ['GET', '/api/users/settings'],
  ['GET', '/api/users/devices'],
  ['GET', '/api/users/accounts'],
  ['GET', '/api/users/admin'],
  ['GET', '/api/reels/abc/download'],
  ['GET', '/api/statuses/abc/viewers'],
  ['GET', '/api/users/%E0%A4%A'],
  ['GET', '/api/users/me/../settings'],
  ['GET', '/api/users/./me'],
  ['GET', '/api%2fusers%2fme'],
  ['GET', '/api/users%2fme'],
  ['GET', '/api\\users\\me'],
  ['GET', '//api//messages'],
  ['GET', '/api/messages;foo=bar'],
  ['GET', '/api/users/me/achievements'],
  // B2: these GET handlers write, so view mode blocks them outright.
  ['GET', '/api/notifications'],
  ['GET', '/api/notifications/unread-count'],
  ['GET', '/api/issue-reports/mine'],
  // settings/seo GET creates the singleton settings row if missing.
  ['GET', '/api/settings/seo'],
];
for (const [m, p] of denied) assert.strictEqual(isAllowedViewRead(m, p), false, `deny ${m} ${p}`);

assert.strictEqual(normalizeGuardPath('/api/users/%E0%A4%A'), null);
assert.strictEqual(normalizeGuardPath('/api/users/me/../settings'), null);
assert.strictEqual(normalizeGuardPath('/API/USERS/ME'), '/api/users/me');

const masked = maskPrivateProfileForView({
  username: 'target', email: 'a@b.c', phone: '+920000000000',
  dateOfBirth: '2000-01-01', dobChangedAt: '2026-01-01', publicKey: 'KEY',
  introPrivacy: { phone: true },
  intro: { email: 'a@b.c', phone: '+920000000000', dateOfBirth: '2000-01-01', city: 'Sukkur' },
});
assert.strictEqual(masked.username, 'target');
assert.strictEqual(masked.email, null);
assert.strictEqual(masked.phone, null);
assert.strictEqual(masked.dateOfBirth, null);
assert.strictEqual(masked.dobChangedAt, null);
assert.strictEqual(masked.publicKey, null);
assert.deepStrictEqual(masked.introPrivacy, {});
assert.strictEqual(masked.intro.email, null);
assert.strictEqual(masked.intro.phone, null);
assert.strictEqual(masked.intro.dateOfBirth, null);
assert.strictEqual(masked.intro.city, 'Sukkur');
// B2 own-profile leak: public shape in view mode masks private intro keys
// and drops introPrivacy, even if the target left them public.
const maskedPublic = maskPublicProfileForView({
  username: 'target', introPrivacy: { phone: true, email: true },
  intro: { email: 'a@b.c', phone: '+920000000000', dateOfBirth: '2000-01-01', city: 'Sukkur' },
});
assert.strictEqual(maskedPublic.introPrivacy, undefined);
assert.strictEqual(maskedPublic.intro.email, null);
assert.strictEqual(maskedPublic.intro.phone, null);
assert.strictEqual(maskedPublic.intro.dateOfBirth, null);
assert.strictEqual(maskedPublic.intro.city, 'Sukkur');
// users/search in view mode: searchUsers maps every result through the
// same mask, so public-set intro phone/email/DOB are nulled there too.
const searchResultMasked = maskPublicProfileForView(toPublicProfile({
  id: 'u1', username: 'target', displayName: 'Target', email: 'a@b.c',
  phone: '+920000000000', dateOfBirth: '2000-01-01', city: 'Sukkur',
  introPrivacy: { phone: true, email: true, dateOfBirth: true },
  socialLinks: {},
}));
assert.strictEqual(searchResultMasked.intro.email, null);
assert.strictEqual(searchResultMasked.intro.phone, null);
assert.strictEqual(searchResultMasked.intro.dateOfBirth, null);
assert.strictEqual(searchResultMasked.intro.city, 'Sukkur');

// B1 second-Exit: Tab A exited (restore cookie gone, session cookie is
// the restored admin token) -> Tab B Exit must be a no-op, never logout.
assert.strictEqual(isImpersonationExitNoOp(undefined, { isImpersonation: false }), true);
assert.strictEqual(isImpersonationExitNoOp(undefined, null), true);
assert.strictEqual(isImpersonationExitNoOp('', {}), true);
// Real Exit paths must still run: restore cookie present, or the session
// cookie really is a view token that needs revoke + clear.
assert.strictEqual(isImpersonationExitNoOp('restore-token', { isImpersonation: true }), false);
assert.strictEqual(isImpersonationExitNoOp('restore-token', null), false);
assert.strictEqual(isImpersonationExitNoOp(undefined, { isImpersonation: true }), false);

console.log(`impersonation-guard tests: ALL PASS (${allowed.length + denied.length + 28} cases)`);
