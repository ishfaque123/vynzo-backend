import { prisma } from '../config/prisma';
import { Prisma } from '@prisma/client';
import { getGoogleUserFromCode, getGoogleUserFromIdToken } from '../config/googleAuth';
import { signToken } from '../utils/jwt';
import { getOrCreateDeviceSession, getDeviceSession, RequestMeta } from './deviceSessionService';
import { normalizeCountry } from '../utils/country';
import { createNotification } from './notificationService';
import { ApiError } from '../middleware/errorHandler';

// Generate a unique username from email for new signups.
// This ensures every user has a username from the start, preventing null-author posts.
async function generateUsernameFromEmail(email: string): Promise<string> {
  const prefix = email.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '_').substring(0, 20) || 'user';
  let username = prefix;
  let suffix = 0;
  while (true) {
    const existing = await prisma.user.findUnique({ where: { username } });
    if (!existing) return username;
    suffix += 1;
    username = `${prefix}${suffix}`;
    if (suffix > 9999) {
      // Fallback to random suffix
      username = `${prefix}_${Date.now().toString(36)}`;
      return username;
    }
  }
}

// Country-fill on login (2026-11-11): old users whose country is empty get
// it from their login IP the next time they log in. Only fills when the
// profile country is empty — never overwrites. Best-effort: never fails login.
async function fillMissingCountry(user: { id: string; country?: string | null }, sessionCountry: string | null) {
  if (user.country || !sessionCountry) return;
  const code = normalizeCountry(sessionCountry);
  if (!code) return;
  try {
    await prisma.user.updateMany({
      where: { id: user.id, OR: [{ country: null }, { country: '' }] },
      data: { country: code },
    });
  } catch { /* never fail login over a country fill */ }
}

async function loginWithGoogleIdentity(
  googleId: string,
  email?: string,
  deviceToken?: string,
  meta?: RequestMeta,
) {
  const normalizedEmail = email?.trim().toLowerCase();
  let user = await prisma.user.findUnique({ where: { googleId } });
  let isNewUser = false;

  if (!user && normalizedEmail) {
    const emailUser = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (emailUser) {
      // Suspended-account gate (2026-12-01): distinct 403 so the Google
      // callback can redirect to ?error=account_suspended. Deactivated
      // keeps the generic error below.
      if (emailUser.accountStatus === 'suspended') {
        throw new ApiError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended.');
      }
      if (emailUser.accountStatus !== 'active') {
        throw new ApiError(403, 'ACCOUNT_NOT_ACTIVE', 'This account is not active.');
      }
      if (emailUser.googleId && emailUser.googleId !== googleId) {
        throw new ApiError(409, 'EMAIL_ALREADY_LINKED', 'This email is already linked to another account.');
      }
      user = await prisma.user.update({
        where: { id: emailUser.id },
        data: { googleId, lastActiveAt: new Date() },
      });
    }
  }

  if (!user) {
    try {
      const autoUsername = normalizedEmail ? await generateUsernameFromEmail(normalizedEmail) : `user_${Date.now().toString(36)}`;
      user = await prisma.user.create({ data: { googleId, email: normalizedEmail || null, username: autoUsername, displayName: autoUsername } });
      isNewUser = true;
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
        throw error;
      }

      user = await prisma.user.findUnique({ where: { googleId } });
      if (!user && normalizedEmail) {
        user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
        if (user?.googleId && user.googleId !== googleId) {
          throw new ApiError(409, 'EMAIL_ALREADY_LINKED', 'This email is already linked to another account.');
        }
      }

      if (!user) throw error;
    }
  }

  if (!isNewUser) {
    // Suspended-account gate (2026-12-01): distinct 403 so the Google
    // callback can redirect to ?error=account_suspended. Deactivated
    // keeps the generic error below.
    if (user.accountStatus === 'suspended') {
      throw new ApiError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended.');
    }
    if (user.accountStatus !== 'active') {
      throw new ApiError(403, 'ACCOUNT_NOT_ACTIVE', 'This account is not active.');
    }
    user = await prisma.user.update({
      where: { id: user.id },
      data: { ...(normalizedEmail && !user.email ? { email: normalizedEmail } : {}), lastActiveAt: new Date() },
    });
  }

  const device = await getOrCreateDeviceSession(deviceToken, meta);
  await fillMissingCountry(user, device.session.country);

  const existingAccountSession = await prisma.accountSession.findUnique({
    where: {
      deviceSessionId_userId: {
        deviceSessionId: device.session.id,
        userId: user.id,
      },
    },
  });

  await assertDeviceAccountLimit(device.session.id, Boolean(existingAccountSession));

  const accountSession = await prisma.accountSession.upsert({
    where: {
      deviceSessionId_userId: {
        deviceSessionId: device.session.id,
        userId: user.id,
      },
    },
    create: {
      deviceSessionId: device.session.id,
      userId: user.id,
    },
    update: {
      lastUsedAt: new Date(),
    },
  });

  if (!isNewUser && !existingAccountSession) {
    await createNotification({
      userId: user.id,
      actorId: null,
      type: 'new_device_login',
    });
  }

  const token = signToken({ userId: user.id, accountSessionId: accountSession.id });

  return {
    token,
    user,
    isNewUser,
    deviceToken: device.rawToken,
  };
}

export async function loginWithGoogleCode(code: string, deviceToken?: string, meta?: RequestMeta) {
  const { googleId, email } = await getGoogleUserFromCode(code);
  return loginWithGoogleIdentity(googleId, email, deviceToken, meta);
}

export async function loginWithGoogleIdToken(
  idToken: string,
  nonce: string,
  deviceToken?: string,
  meta?: RequestMeta,
) {
  const { googleId, email } = await getGoogleUserFromIdToken(idToken, nonce);
  return loginWithGoogleIdentity(googleId, email, deviceToken, meta);
}

const MAX_SAVED_ACCOUNTS_PER_DEVICE = 5;

async function assertDeviceAccountLimit(deviceSessionId: string, alreadySaved: boolean) {
  if (alreadySaved) return;
  const savedCount = await prisma.accountSession.count({
    where: { deviceSessionId, user: { accountStatus: 'active' } },
  });
  if (savedCount >= MAX_SAVED_ACCOUNTS_PER_DEVICE) {
    throw new ApiError(403, 'ACCOUNT_LIMIT_REACHED', 'You can add up to 5 accounts on this device.');
  }
}

export async function getSavedAccounts(deviceToken?: string) {
  const device = await getDeviceSession(deviceToken);
  if (!device) return [];

  const accounts = await prisma.accountSession.findMany({
    where: {
      deviceSessionId: device.id,
      user: { accountStatus: 'active' },
    },
    orderBy: { lastUsedAt: 'desc' },
    include: {
      user: {
        select: {
          id: true,
          username: true,
          displayName: true,
          profilePictureUrl: true,
          profileCompleted: true,
        },
      },
    },
  });

  return Promise.all(
    accounts.map(async (account) => {
      const unreadNotifications = await prisma.notification.count({
        where: { userId: account.user.id, read: false },
      });
      return { ...account.user, unreadNotifications };
    }),
  );
}

export async function switchAccount(accountId: string, deviceToken?: string) {
  const device = await getDeviceSession(deviceToken);
  if (!device) {
    throw new ApiError(401, 'DEVICE_SESSION_REQUIRED', 'Saved account session not found.');
  }

  const account = await prisma.accountSession.findUnique({
    where: {
      deviceSessionId_userId: {
        deviceSessionId: device.id,
        userId: accountId,
      },
    },
    include: { user: true },
  });

  if (!account || account.user.accountStatus !== 'active') {
    throw new ApiError(403, 'ACCOUNT_NOT_SAVED', 'This account is not saved on this device.');
  }

  const now = new Date();

  const updated = await prisma.accountSession.update({
    where: { id: account.id },
    data: { lastUsedAt: now },
  });

  await prisma.user.update({
    where: { id: account.user.id },
    data: { lastActiveAt: now },
  });
  await fillMissingCountry(account.user, device.country);

  const token = signToken({ userId: account.user.id, accountSessionId: updated.id });

  return { token, user: account.user };
}


export async function loginWithEmail(email: string, deviceToken?: string, meta?: RequestMeta) {
  const normalizedEmail = email.trim().toLowerCase();
  let user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
  let isNewUser = false;

  if (!user) {
    try {
      const autoUsername = await generateUsernameFromEmail(normalizedEmail);
      user = await prisma.user.create({ data: { email: normalizedEmail, username: autoUsername, displayName: autoUsername } });
      isNewUser = true;
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
        throw error;
      }
      user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
      if (!user) throw error;
    }
  }

  if (user && user.accountStatus === 'suspended') {
    throw new ApiError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended.');
  }
  if (user && user.accountStatus !== 'active') {
    throw new ApiError(403, 'ACCOUNT_NOT_ACTIVE', 'This account is not active.');
  }

  if (!isNewUser) {
    user = await prisma.user.update({
      where: { id: user.id },
      data: { lastActiveAt: new Date() },
    });
  }

  const device = await getOrCreateDeviceSession(deviceToken, meta);
  await fillMissingCountry(user, device.session.country);
  const existingAccountSession = await prisma.accountSession.findUnique({
    where: { deviceSessionId_userId: { deviceSessionId: device.session.id, userId: user.id } },
  });

  await assertDeviceAccountLimit(device.session.id, Boolean(existingAccountSession));

  const accountSession = await prisma.accountSession.upsert({
    where: { deviceSessionId_userId: { deviceSessionId: device.session.id, userId: user.id } },
    create: { deviceSessionId: device.session.id, userId: user.id },
    update: { lastUsedAt: new Date() },
  });

  if (!isNewUser && !existingAccountSession) {
    await createNotification({ userId: user.id, actorId: null, type: 'new_device_login' });
  }

  return {
    token: signToken({ userId: user.id, accountSessionId: accountSession.id }),
    user,
    isNewUser,
    deviceToken: device.rawToken,
  };
}
