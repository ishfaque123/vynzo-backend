import { Request, Response, NextFunction } from 'express';
import { sendSuccess } from '../utils/ApiResponse';
import { ApiError } from '../middleware/errorHandler';
import { profileSetupSchema, profileUpdateSchema } from '../utils/validators/profileValidators';
import { completeProfile, updateProfile, getPublicProfileByUsername, toPrivateProfile, maskPrivateProfileForView, searchUsers } from '../services/userService';
import { extractRequestMeta, lookupLocation } from '../services/deviceSessionService';
import { reportUser } from '../services/userReportService';
import { prisma } from '../config/prisma';
import { FREE_MONTH_REQUEST_REASON } from '../config/verification';
import { uploadToR2, deleteFromR2 } from '../config/r2';
import { z } from 'zod';
import { REPORT_DETAILS_REQUIRED_MESSAGE } from '../services/moderationService';
import { claimReferral, getMyReferralInfo, getLeaderboard, LeaderboardCategory, recordReferralActivity } from '../services/referralService';
import { getDashboardStats } from '../services/dashboardService';
import { uploadAvatarWithCopies } from '../services/avatarUploadService';

export async function getMyProfile(req: Request, res: Response, next: NextFunction) {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    const profile = toPrivateProfile(user);
    sendSuccess(res, { user: req.user!.isImpersonation ? maskPrivateProfileForView(profile) : profile });
  } catch (err) { next(err); }
}

export async function getPublicProfile(req: Request, res: Response, next: NextFunction) {
  try {
    const profile = await getPublicProfileByUsername(req.params.username, req.user?.id, Boolean(req.user?.isImpersonation));
    sendSuccess(res, { user: profile });
  } catch (err) { next(err); }
}

export async function postProfileSetup(req: Request, res: Response, next: NextFunction) {
  try {
    const existing = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (existing?.profileCompleted) {
      throw new ApiError(403, 'PROFILE_ALREADY_COMPLETED', 'Profile setup already completed. Use Edit Profile to make changes.');
    }
    const data = profileSetupSchema.parse(req.body);
    // The country the user selected in profile setup always wins. IP
    // auto-detection is only a fallback for older flows that send no
    // country; it must never override the user's own choice.
    const ipCountry = req.headers['cf-ipcountry'];
    const headerCountry = typeof ipCountry === 'string' && /^[A-Z]{2}$/.test(ipCountry) ? ipCountry : null;
    const geoCountry = lookupLocation(extractRequestMeta(req).ipAddress).country;
    const autoCountry = headerCountry ?? (typeof geoCountry === 'string' && /^[A-Z]{2}$/.test(geoCountry) ? geoCountry : null);
    const user = await completeProfile(req.user!.id, { ...data, country: data.country || autoCountry || null });
    sendSuccess(res, { user: toPrivateProfile(user) });
  } catch (err) { next(err); }
}

export async function patchMyProfile(req: Request, res: Response, next: NextFunction) {
  try {
    const data = profileUpdateSchema.parse(req.body);
    const user = await updateProfile(req.user!.id, data as any);
    sendSuccess(res, { user: toPrivateProfile(user) });
  } catch (err) { next(err); }
}

export async function searchUsersHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const query = (req.query.q as string) || '';
    const users = query.length > 0 ? await searchUsers(query, req.user?.id, Boolean(req.user?.isImpersonation)) : [];
    sendSuccess(res, { users });
  } catch (err) { next(err); }
}

export async function getMyReferral(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await getMyReferralInfo(req.user!.id);
    sendSuccess(res, data);
  } catch (err) { next(err); }
}

export async function claimMyReferral(req: Request, res: Response, next: NextFunction) {
  try {
    const rawInstallReferrer = typeof req.body?.installReferrer === 'string' ? req.body.installReferrer : '';
    const deviceFingerprint = typeof req.body?.deviceFingerprint === 'string' ? req.body.deviceFingerprint : '';
    const cfCountry = req.headers['cf-ipcountry'];
    const headerCountry = typeof cfCountry === 'string' && /^[A-Z]{2}$/.test(cfCountry) ? cfCountry : null;
    const geoCountry = lookupLocation(extractRequestMeta(req).ipAddress).country;
    const ipCountry = headerCountry ?? (typeof geoCountry === 'string' && /^[A-Z]{2}$/.test(geoCountry) ? geoCountry : null);
    const data = await claimReferral(req.user!.id, rawInstallReferrer, deviceFingerprint, ipCountry);
    sendSuccess(res, data);
  } catch (err) { next(err); }
}

export async function getReferralLeaderboardHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const limit = parseInt(req.query.limit as string, 10);
    const rawCategory = (req.query.category as string) || 'referrers';
    const valid: LeaderboardCategory[] = ['followers', 'likers', 'commenters', 'referrers'];
    const category: LeaderboardCategory = valid.includes(rawCategory as LeaderboardCategory)
      ? (rawCategory as LeaderboardCategory)
      : 'referrers';
    const data = await getLeaderboard(category, Number.isFinite(limit) ? limit : 10);
    sendSuccess(res, { leaderboard: data, category });
  } catch (err) { next(err); }
}

export async function getMyDashboard(req: Request, res: Response, next: NextFunction) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: { walletBalance: true, monetizationForced: true },
    });
    if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');

    // Count today as an active day for any pending referral earning.
    // Never in admin View-as-user mode: viewing must not earn for anyone.
    if (!req.user!.isImpersonation) {
      await recordReferralActivity(req.user!.id).catch(() => undefined);
    }
    const referralInfo = await getMyReferralInfo(req.user!.id);
    const referrals = referralInfo.count;
    const requiredReferrals = 25;
    const daysParam = parseInt(req.query.days as string, 10);
    const days = [7, 30, 90].includes(daysParam) ? daysParam : 30;
    const stats = await getDashboardStats(req.user!.id, days);

    // Weekly goals (Mon-Sun)
    const weekStart = new Date();
    weekStart.setHours(0, 0, 0, 0);
    weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
    const [weekPosts, weekReels, weekStories] = await Promise.all([
      prisma.post.count({ where: { userId: req.user!.id, originalPostId: null, createdAt: { gte: weekStart } } }),
      prisma.reel.count({ where: { userId: req.user!.id, createdAt: { gte: weekStart } } }),
      prisma.status.count({ where: { userId: req.user!.id, createdAt: { gte: weekStart } } }).catch(() => 0),
    ]);

    const goals = {
      posts: { current: weekPosts, target: 7 },
      reels: { current: weekReels, target: 7 },
      stories: { current: weekStories, target: 14 },
    };
    const allGoalsMet = weekPosts >= 7 && weekReels >= 7 && weekStories >= 14;
    let newAchievement = null;
    // Never award in admin View-as-user mode (read-only).
    if (allGoalsMet && !req.user!.isImpersonation) {
      try {
        const { awardAchievement } = await import('../services/achievementService');
        newAchievement = await awardAchievement(req.user!.id, 'weekly_champion');
      } catch {}
    }

    sendSuccess(res, {
      earnings: user.walletBalance,
      goals,
      allGoalsMet,
      newAchievement: newAchievement ? { key: newAchievement.key, name: newAchievement.name } : null,
      monetization: {
        status: (user.monetizationForced || referrals >= requiredReferrals) ? 'eligible' : 'locked',
        referrals,
        requiredReferrals,
        progress: Math.min(100, Math.round((referrals / requiredReferrals) * 100)),
        referralLink: referralInfo.referralLink,
        earningPerReferral: referralInfo.referralEarning.eligible ? referralInfo.referralEarning.perReferral : 0,
        freeReferrals: requiredReferrals,
        referralEarning: referralInfo.referralEarning,
      },
      stats,
    });
  } catch (err) { next(err); }
}

export async function deleteMyAccount(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { profilePictureUrl: true, coverPhotoUrl: true },
    });
    if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');

    const [posts, reels, statuses, messages] = await Promise.all([
      prisma.post.findMany({ where: { userId }, select: { imageUrl: true } }),
      prisma.reel.findMany({ where: { userId }, select: { videoUrl: true, thumbnailUrl: true } }),
      prisma.status.findMany({ where: { userId }, select: { mediaUrl: true } }),
      prisma.message.findMany({ where: { senderId: userId }, select: { mediaUrl: true } }),
    ]);

    const mediaUrls = [
      user.profilePictureUrl,
      user.coverPhotoUrl,
      ...posts.map((p) => p.imageUrl),
      ...reels.flatMap((r) => [r.videoUrl, r.thumbnailUrl]),
      ...statuses.map((s) => s.mediaUrl),
      ...messages.map((m) => m.mediaUrl),
    ].filter((url): url is string => Boolean(url));

    const results = await Promise.allSettled(mediaUrls.map((url) => deleteFromR2(url)));
    const failed = results.filter((result) => result.status === 'rejected');
    if (failed.length) {
      console.error(`Failed to delete ${failed.length} account media file(s) from R2; account deletion aborted.`);
      throw new ApiError(500, 'MEDIA_CLEANUP_FAILED', 'Could not remove all account media. Please try again.');
    }

    await prisma.user.delete({ where: { id: userId } });
    res.clearCookie('vynzo_token', { secure: true, sameSite: 'none' as const, domain: '.frianzo.online' });
    sendSuccess(res, { deleted: true });
  } catch (err) { next(err); }
}

const reportUserSchema = z.object({
  reason: z.enum(['spam', 'harassment', 'hate_speech', 'violence', 'nudity', 'misinformation', 'other']).default('other'),
  details: z.string().max(500).optional(),
}).superRefine((data, ctx) => {
  if (data.reason === 'other' && !data.details?.trim()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['details'], message: REPORT_DETAILS_REQUIRED_MESSAGE });
  }
});

export async function reportUserHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { reason, details } = reportUserSchema.parse(req.body ?? {});
    const result = await reportUser(req.user!.id, req.params.userId, reason, details);
    sendSuccess(res, result);
  } catch (err) { next(err); }
}

export async function updateAvatarHandler(req: Request, res: Response, next: NextFunction) {
  try {
    if (!req.file) throw new ApiError(400, 'NO_FILE', 'No image uploaded.');
    const { url } = await uploadAvatarWithCopies(req.file.buffer, req.file.mimetype);
    const user = await updateProfile(req.user!.id, { profilePictureUrl: url } as any);
    sendSuccess(res, { user: toPrivateProfile(user) });
  } catch (err) { next(err); }
}

export async function updateCoverHandler(req: Request, res: Response, next: NextFunction) {
  try {
    if (!req.file) throw new ApiError(400, 'NO_FILE', 'No image uploaded.');
    const url = await uploadToR2(req.file.buffer, req.file.mimetype, 'covers');
    const user = await updateProfile(req.user!.id, { coverPhotoUrl: url } as any);
    sendSuccess(res, { user: toPrivateProfile(user) });
  } catch (err) { next(err); }
}


async function getVerificationEligibility(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { createdAt: true, isVerified: true, verifiedAt: true, verifiedUntil: true, freeMonthClaimed: true, profilePictureUrl: true, bio: true, username: true, displayName: true, country: true },
  });
  if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');

  const accountAgeDays = Math.floor((Date.now() - user.createdAt.getTime()) / (1000 * 60 * 60 * 24));
  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  const [posts, followers, referrals, strikes, removals, approvedFreeMonths] = await Promise.all([
    prisma.post.count({ where: { userId, originalPostId: null } }),
    prisma.follow.count({ where: { followingId: userId } }),
    prisma.referral.count({ where: { referrerId: userId } }).catch(() => 0),
    prisma.chatAbuseStrike.count({ where: { userId, createdAt: { gte: ninetyDaysAgo } } }).catch(() => 0),
    prisma.notification.count({
      where: {
        userId,
        type: { in: ['comment_removed', 'post_removed', 'reel_removed'] },
        createdAt: { gte: ninetyDaysAgo },
      },
    }).catch(() => 0),
    prisma.verificationRequest.count({ where: { userId, status: { in: ['approved', 'pending'] }, reason: FREE_MONTH_REQUEST_REASON } }).catch(() => 0),
  ]);

  const hasPhoto = !!user.profilePictureUrl;
  const hasBio = !!user.bio?.trim();
  const violations = strikes + removals;

  const requirements = {
    referrals: { current: referrals, required: 25, met: referrals >= 25 },
    followers: { current: followers, required: 100, met: followers >= 100 },
    accountAge: { current: accountAgeDays, required: 30, met: accountAgeDays >= 30 },
    posts: { current: posts, required: 5, met: posts >= 5 },
    profile: { current: hasPhoto && hasBio ? 'Complete' : 'Incomplete', required: 'Photo + Bio', met: hasPhoto && hasBio },
    cleanRecord: { current: violations === 0 ? 'Clean' : `${violations} violation(s)`, required: 'No violations (90d)', met: violations === 0 },
  };

  return {
    // Owner decision (2026-11-20): eligibility is decided by these five
    // requirements only. The posts count is still reported in the payload
    // but no longer gates verification.
    eligible: [requirements.referrals, requirements.followers, requirements.accountAge, requirements.profile, requirements.cleanRecord].every((item) => item.met),
    requirements,
    // Effective verification state: a paid/free tick whose verifiedUntil
    // has passed no longer counts as verified, even before the hourly
    // expiry sweep clears the stored flag. A null verifiedUntil (admin
    // grant) never expires.
    isVerified: user.isVerified && (user.verifiedUntil === null || user.verifiedUntil.getTime() > Date.now()),
    verifiedUntil: user.verifiedUntil,
    verifiedAt: user.verifiedAt,
    username: user.username,
    displayName: user.displayName,
    country: user.country,
    freeMonthClaimed: user.freeMonthClaimed,
    // Owner decision (2026-12-21): after the first free month expires,
    // one more free claim is allowed. A third free month is not.
    freeMonthClaimsUsed: Math.max(approvedFreeMonths, user.freeMonthClaimed ? 1 : 0),
    freeMonthAvailable: Math.max(approvedFreeMonths, user.freeMonthClaimed ? 1 : 0) < 2,
  };
}

export async function createVerificationRequest(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';

    if (!reason) throw new ApiError(400, 'VERIFICATION_REASON_REQUIRED', 'Please tell us why you are requesting verification.');
    if (reason.length > 1000) throw new ApiError(400, 'VERIFICATION_REASON_TOO_LONG', 'Verification request details must be 1000 characters or fewer.');

    const eligibility = await getVerificationEligibility(userId);
    if (!eligibility.eligible) {
      throw new ApiError(403, 'VERIFICATION_REQUIREMENTS_NOT_MET', 'Your account does not meet all verification requirements yet.');
    }
    if (eligibility.isVerified) throw new ApiError(400, 'ALREADY_VERIFIED', 'Your account is already verified.');

    const pending = await prisma.verificationRequest.findFirst({
      where: { userId, status: 'pending' },
      select: { id: true, status: true, createdAt: true },
    });
    if (pending) throw new ApiError(409, 'VERIFICATION_REQUEST_PENDING', 'Your verification request is already pending.');

    const request = await prisma.verificationRequest.create({
      data: { userId, reason },
      select: { id: true, status: true, reason: true, adminNote: true, reviewedAt: true, createdAt: true },
    });

    return sendSuccess(res, { request, eligibility });
  } catch (err) {
    next(err);
  }
}

export async function getMyVerificationRequest(req: Request, res: Response, next: NextFunction) {
  try {
    const [request, eligibility] = await Promise.all([
      prisma.verificationRequest.findFirst({
        where: { userId: req.user!.id },
        orderBy: { createdAt: 'desc' },
        select: { id: true, status: true, reason: true, adminNote: true, reviewedAt: true, createdAt: true },
      }),
      getVerificationEligibility(req.user!.id),
    ]);

    return sendSuccess(res, { request, eligibility });
  } catch (err) {
    next(err);
  }
}

// The plan page's first month costs Rs 0 (owner decision 2026-11-18).
// Tapping "Get Verified" submits a verification request for team
// review (owner decision 2026-11-20) — the tick is granted by the
// admin review, not instantly, and runs for 30 days. Owner decision
// 2026-12-21: after expiry, a second free claim is allowed; a third is not.
export async function claimFreeVerificationMonth(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { isVerified: true, verifiedUntil: true, freeMonthClaimed: true },
    });
    if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');

    const now = new Date();
    const tickActive = user.isVerified && (user.verifiedUntil === null || user.verifiedUntil.getTime() > now.getTime());
    if (tickActive) throw new ApiError(400, 'ALREADY_VERIFIED', 'Your account is already verified.');
    const approvedFreeMonths = await prisma.verificationRequest.count({
      where: { userId, status: { in: ['approved', 'pending'] }, reason: FREE_MONTH_REQUEST_REASON },
    });
    const freeMonthsUsed = Math.max(approvedFreeMonths, user.freeMonthClaimed ? 1 : 0);
    if (freeMonthsUsed >= 2) throw new ApiError(400, 'FREE_MONTH_ALREADY_USED', 'Both free months have already been used on this account.');

    const eligibility = await getVerificationEligibility(userId);
    if (!eligibility.eligible) {
      throw new ApiError(403, 'VERIFICATION_REQUIREMENTS_NOT_MET', 'Your account does not meet all verification requirements yet.');
    }

    const pending = await prisma.verificationRequest.findFirst({
      where: { userId, status: 'pending' },
      select: { id: true },
    });
    if (pending) throw new ApiError(409, 'VERIFICATION_REQUEST_PENDING', 'Your verification request is already pending review.');

    const request = await prisma.verificationRequest.create({
      data: { userId, reason: FREE_MONTH_REQUEST_REASON },
      select: { id: true, status: true, createdAt: true },
    });

    const fresh = await getVerificationEligibility(userId);
    return sendSuccess(res, { submitted: true, request, eligibility: fresh });
  } catch (err) {
    next(err);
  }
}


export async function getMyAchievements(req: Request, res: Response, next: NextFunction) {
  try {
    const { getUserAchievements } = await import('../services/achievementService');
    const achievements = await getUserAchievements(req.user!.id);
    sendSuccess(res, { achievements });
  } catch (err) {
    next(err);
  }
}

export const AVAILABLE_INTERESTS = ['comedy', 'music', 'dance', 'sports', 'food', 'travel', 'fashion', 'tech', 'education', 'gaming', 'pets', 'art'] as const;

export async function getInterests(req: Request, res: Response, next: NextFunction) {
  try {
    sendSuccess(res, { interests: AVAILABLE_INTERESTS });
  } catch (err) { next(err); }
}

export async function updateMyInterests(req: Request, res: Response, next: NextFunction) {
  try {
    const { interests } = req.body;
    if (!Array.isArray(interests)) throw new ApiError(400, 'INVALID_INTERESTS', 'Interests must be an array.');
    const valid = interests.filter((i: any) => typeof i === 'string' && (AVAILABLE_INTERESTS as readonly string[]).includes(i));
    await prisma.user.update({ where: { id: req.user!.id }, data: { interests: valid } });
    sendSuccess(res, { interests: valid });
  } catch (err) { next(err); }
}

export async function markNotInterested(req: Request, res: Response, next: NextFunction) {
  try {
    const { type } = req.body;
    const rawValue = req.body?.value;
    // Interest feedback (2026-12-20): positive and negative signals for
    // both the topic and the creator. The newest answer for the same
    // topic/creator replaces the opposite older answer.
    if (!['category', 'creator', 'interested_category', 'interested_creator'].includes(type) || typeof rawValue !== 'string') {
      throw new ApiError(400, 'INVALID_FEEDBACK', 'Invalid feedback type.');
    }
    const value = type.endsWith('category') ? rawValue.trim().toLowerCase() : rawValue.trim();
    if (!value || value.length > 100) {
      throw new ApiError(400, 'INVALID_FEEDBACK', 'Invalid feedback value.');
    }
    const user = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { notInterested: true } });
    const current = Array.isArray(user?.notInterested) ? (user.notInterested as any[]) : [];
    const opposite: Record<string, string> = {
      category: 'interested_category',
      interested_category: 'category',
      creator: 'interested_creator',
      interested_creator: 'creator',
    };
    const filtered = current.filter((x: any) => !(
      (x.type === type || x.type === opposite[type]) &&
      (type.endsWith('category') ? String(x.value).toLowerCase() : x.value) === value
    ));
    filtered.push({ type, value, at: new Date().toISOString() });
    // Keep max 100 entries
    const trimmed = filtered.slice(-100);
    await prisma.user.update({ where: { id: req.user!.id }, data: { notInterested: trimmed } });
    sendSuccess(res, { ok: true });
  } catch (err) { next(err); }
}

export async function getMyStrikes(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.user!.id;
    const [allStrikes, allRemovals] = await Promise.all([
      prisma.chatAbuseStrike.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: { id: true, severity: true, reason: true, action: true, createdAt: true },
      }).catch(() => []),
      prisma.notification.findMany({
        where: {
          userId,
          type: { in: ['comment_removed', 'post_removed', 'reel_removed'] },
        },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: { id: true, type: true, detail: true, createdAt: true },
      }).catch(() => []),
    ]);
    // Warnings clear after 30 clean days: walk the violations newest-first
    // and keep only the current chain — a gap of more than 30 days between
    // violations (or since the newest one) means the older warnings are gone.
    const DAY_MS = 24 * 60 * 60 * 1000;
    const merged = [
      ...allStrikes.map((s) => ({ kind: 'strike' as const, at: new Date(s.createdAt).getTime(), item: s })),
      ...allRemovals.map((r) => ({ kind: 'removal' as const, at: new Date(r.createdAt).getTime(), item: r })),
    ].sort((a, b) => b.at - a.at);
    const keptStrikeIds = new Set<string>();
    const keptRemovalIds = new Set<string>();
    let previousAt = Date.now();
    for (const entry of merged) {
      if (previousAt - entry.at > 30 * DAY_MS) break;
      if (entry.kind === 'strike') keptStrikeIds.add((entry.item as { id: string }).id);
      else keptRemovalIds.add((entry.item as { id: string }).id);
      previousAt = entry.at;
    }
    const strikes = allStrikes.filter((s) => keptStrikeIds.has(s.id));
    const removals = allRemovals.filter((r) => keptRemovalIds.has(r.id));
    sendSuccess(res, { strikes, removals, total: strikes.length + removals.length });
  } catch (err) {
    next(err);
  }
}

export async function getUserAchievementsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { getUserAchievements } = await import('../services/achievementService');
    const user = await prisma.user.findUnique({ where: { username: req.params.username }, select: { id: true } });
    if (!user) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');
    const achievements = await getUserAchievements(user.id);
    sendSuccess(res, { achievements });
  } catch (err) {
    next(err);
  }
}
