import dotenv from 'dotenv';
dotenv.config();

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) throw new Error(`Missing required environment variable: ${key}`);
  return value;
}

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT) || 5000,
  databaseUrl: requireEnv('DATABASE_URL'),
  frontendUrl: requireEnv('FRONTEND_URL'),
  googleClientId: requireEnv('GOOGLE_CLIENT_ID'),
  googleClientSecret: requireEnv('GOOGLE_CLIENT_SECRET'),
  googleRedirectUri: requireEnv('GOOGLE_REDIRECT_URI'),
  jwtSecret: requireEnv('JWT_SECRET'),
  jwtExpiresIn: '7d',
  r2Endpoint: requireEnv('R2_ENDPOINT'),
  r2AccessKeyId: requireEnv('R2_ACCESS_KEY_ID'),
  r2SecretAccessKey: requireEnv('R2_SECRET_ACCESS_KEY'),
  r2BucketName: requireEnv('R2_BUCKET_NAME'),
  r2PublicUrl: requireEnv('R2_PUBLIC_URL'),
  // Kill-switch for the Reels feature. Set REELS_ENABLED=false in
  // Railway's environment variables to turn uploading and viewing
  // reels off app-wide without a deploy. Anything else (unset,
  // 'true', etc.) keeps it on.
  reelsEnabled: process.env.REELS_ENABLED !== 'false',
  reelMaxDurationSec: 180, // 3 minutes
  reelDailyLimit: 1, // 1 reel per day per user (owner order 2026-11-30; was 2)
  postDailyLimit: 1, // 1 post per day per user (owner order 2026-11-30)
  emailLoginEnabled: Boolean(process.env.HOSTINGER_MAIL_API_TOKEN && process.env.HOSTINGER_MAILBOX_RESOURCE_ID),
  hostingerMailApiToken: process.env.HOSTINGER_MAIL_API_TOKEN || '',
  hostingerMailboxResourceId: process.env.HOSTINGER_MAILBOX_RESOURCE_ID || '',
  // Contact matching (Find Friends onboarding step). Optional on purpose
  // (like the PayFast settings above): the server must still boot when
  // it is not configured, and the contact endpoints answer 503
  // CONTACT_MATCH_NOT_CONFIGURED instead. The secret is used only to
  // derive the per-user daily salt for HMAC hashing — set it only in
  // the server environment, never in code or in the repo.
  contactMatchSecret: process.env.CONTACT_MATCH_SECRET || '',
  // PayFast (Pakistan) hosted checkout for the paid Blue Tick. These
  // are optional on purpose (like the Hostinger mail settings above):
  // the server must still boot when payments are not configured, and
  // the PayFast endpoints answer 503 PAYFAST_NOT_CONFIGURED instead.
  // The secured key is a secret — set it only in the server
  // environment, never in code or in the repo.
  payfastMerchantId: process.env.PAYFAST_MERCHANT_ID || '',
  payfastSecuredKey: process.env.PAYFAST_SECURED_KEY || '',
  payfastMerchantName: process.env.PAYFAST_MERCHANT_NAME || 'Frianzo',
  // Sandbox by default. Going live is exactly two changes: set this to
  // https://ipg1.apps.net.pk and swap in the live credentials.
  payfastBaseUrl: (process.env.PAYFAST_BASE_URL || 'https://ipguat.apps.net.pk').replace(/\/+$/, ''),
};

