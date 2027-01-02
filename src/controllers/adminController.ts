import { Request, Response, NextFunction } from 'express';
import { prisma } from '../config/prisma';
import { AccountStatus, VerificationRequestStatus } from '@prisma/client';
import { sendSuccess } from '../utils/ApiResponse';
import { ApiError } from '../middleware/errorHandler';
import { createNotification } from '../services/notificationService';
import { FREE_MONTH_DAYS, FREE_MONTH_REQUEST_REASON } from '../config/verification';
import { getSiteSettings, updateSeoSettings } from '../services/settingsService';
import { uploadAvatarWithCopies } from '../services/avatarUploadService';
import { signToken, verifyToken } from '../utils/jwt';
import { createImpersonationSession } from '../services/impersonationSessionService';
import { AUTH_COOKIE_NAME, COOKIE_OPTIONS } from './authController';
import { ADMIN_RESTORE_COOKIE_NAME, IMPERSONATION_TOKEN_TTL, IMPERSONATION_TOKEN_TTL_MS, IMPERSONATION_COOKIE_TTL_MS } from '../config/impersonation';

const PAGE_SIZE_MAX = 50;

function pageValue(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 1;
}

function limitValue(value: unknown) {
  const parsed = Number(value);
  return Math.min(PAGE_SIZE_MAX, Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 20);
}

function skipFor(page: number, limit: number) {
  return (page - 1) * limit;
}

function normalizeStatus(value: unknown): AccountStatus | undefined {
  if (value === 'active') return AccountStatus.active;
  if (value === 'suspended') return AccountStatus.suspended;
  if (value === 'deactivated') return AccountStatus.deactivated;
  return undefined;
}

export async function getAdminOverview(_req: Request, res: Response, next: NextFunction) {
  try {
    const [
      totalUsers,
      activeUsers,
      suspendedUsers,
      deactivatedUsers,
      totalPosts,
      totalComments,
      totalReels,
      postReports,
      userReports,
      commentReports,
      reelCommentReports,
      recentUsers,
      recentReports,
    ] = await Promise.all([
      prisma.user.count(),
      prisma.user.count({ where: { accountStatus: 'active' } }),
      prisma.user.count({ where: { accountStatus: 'suspended' } }),
      prisma.user.count({ where: { accountStatus: 'deactivated' } }),
      prisma.post.count(),
      prisma.comment.count(),
      prisma.reel.count(),
      prisma.report.count(),
      prisma.userReport.count(),
      prisma.commentReport.count(),
      prisma.reelCommentReport.count(),
      prisma.user.findMany({
        orderBy: { createdAt: 'desc' },
        take: 8,
        select: {
          id: true,
          username: true,
          displayName: true,
          email: true,
          role: true,
          accountStatus: true,
          profilePictureUrl: true,
          createdAt: true,
          lastActiveAt: true,
        },
      }),
      prisma.report.findMany({
        orderBy: { createdAt: 'desc' },
        take: 8,
        select: {
          id: true,
          reason: true,
          details: true,
          createdAt: true,
          post: { select: { id: true, content: true } },
          reporter: { select: { id: true, username: true, displayName: true } },
        },
      }),
    ]);

    return sendSuccess(res, {
      counts: {
        totalUsers,
        activeUsers,
        suspendedUsers,
        deactivatedUsers,
        totalPosts,
        totalComments,
        totalReels,
        totalReports: postReports + userReports + commentReports + reelCommentReports,
        postReports,
        userReports,
        commentReports,
        reelCommentReports,
      },
      recentUsers,
      recentReports,
    });
  } catch (err) {
    next(err);
  }
}

export async function listAdminUsers(req: Request, res: Response, next: NextFunction) {
  try {
    const page = pageValue(req.query.page);
    const limit = limitValue(req.query.limit);
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const status = normalizeStatus(req.query.status);

    const where = {
      ...(status ? { accountStatus: status } : {}),
      ...(search
        ? {
            OR: [
              { username: { contains: search } },
              { displayName: { contains: search } },
              { email: { contains: search } },
            ],
          }
        : {}),
    };

    const [total, users] = await Promise.all([
      prisma.user.count({ where }),
      prisma.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: skipFor(page, limit),
        take: limit,
        select: {
          id: true,
          username: true,
          displayName: true,
          email: true,
          googleId: true,
          role: true,
          accountStatus: true,
          isVerified: true,
          verifiedAt: true,
          profileCompleted: true,
          profilePictureUrl: true,
          createdAt: true,
          updatedAt: true,
          lastActiveAt: true,
          _count: {
            select: {
              posts: true,
              comments: true,
              followers: true,
              following: true,
              accountSessions: true,
              reportsMade: true,
              userReportsReceived: true,
            },
          },
        },
      }),
    ]);

    // Attach all-time warning counts (abuse strikes + removed-content notices) so the
    // admin panel can show "Clear warning" only for users who actually have one.
    const userIds = users.map((u) => u.id);
    const [strikeCounts, removalCounts] = await Promise.all([
      prisma.chatAbuseStrike
        .groupBy({ by: ['userId'], where: { userId: { in: userIds } }, _count: { _all: true } })
        .catch(() => []),
      prisma.notification
        .groupBy({
          by: ['userId'],
          where: { userId: { in: userIds }, type: { in: ['comment_removed', 'post_removed', 'reel_removed'] } },
          _count: { _all: true },
        })
        .catch(() => []),
    ]);
    const usersWithWarnings = users.map((u) => {
      const strikes = strikeCounts.find((x: any) => x.userId === u.id)?._count._all ?? 0;
      const removals = removalCounts.find((x: any) => x.userId === u.id)?._count._all ?? 0;
      return { ...u, warningCount: strikes + removals };
    });

    return sendSuccess(res, { users: usersWithWarnings, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (err) {
    next(err);
  }
}

export async function updateAdminUserVerification(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.params.userId;
    const { verified } = req.body as { verified?: boolean };

    if (typeof verified !== 'boolean') {
      throw new ApiError(400, 'INVALID_VERIFICATION_STATUS', 'Verification status must be true or false.');
    }

    const target = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true },
    });
    if (!target) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');

    if ((target.role === 'admin' || target.role === 'superadmin') && req.user!.role !== 'superadmin') {
      throw new ApiError(403, 'ADMIN_TARGET_REQUIRED', 'Only a superadmin can change another admin account.');
    }

    const now = new Date();
    // Owner rule (2026-11-21): every verification lasts at most 30 days,
    // including direct admin grants — no permanent ticks.
    const grantUntil = new Date(now.getTime() + FREE_MONTH_DAYS * 24 * 60 * 60 * 1000);
    const user = await prisma.$transaction(async (tx) => {
      const updatedUser = await tx.user.update({
        where: { id: userId },
        data: {
          isVerified: verified,
          verifiedAt: verified ? now : null,
          verifiedBy: verified ? req.user!.id : null,
          verifiedUntil: verified ? grantUntil : null,
        },
        select: {
          id: true,
          username: true,
          displayName: true,
          isVerified: true,
          verifiedAt: true,
          verifiedBy: true,
        },
      });

      if (verified) {
        await tx.verificationRequest.updateMany({
          where: { userId, status: VerificationRequestStatus.pending },
          data: {
            status: VerificationRequestStatus.approved,
            adminNote: 'Approved directly by admin.',
            reviewedBy: req.user!.id,
            reviewedAt: now,
          },
        });
      }

      return updatedUser;
    });

    if (verified) {
      createNotification({ userId: user.id, type: 'verification_approved' })
        .catch((err) => console.error('[verification notification] failed', err));
    }

    return sendSuccess(res, { user });
  } catch (err) {
    next(err);
  }
}

export async function updateAdminUserStatus(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.params.userId;
    const { status } = req.body as { status?: string };
    const nextStatus = normalizeStatus(status);

    if (!nextStatus) {
      throw new ApiError(400, 'INVALID_ACCOUNT_STATUS', 'Invalid account status.');
    }

    if (userId === req.user!.id && nextStatus !== 'active') {
      throw new ApiError(400, 'CANNOT_RESTRICT_SELF', 'You cannot restrict your own admin account.');
    }

    const target = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true } });
    if (!target) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');

    if ((target.role === 'admin' || target.role === 'superadmin') && req.user!.role !== 'superadmin') {
      throw new ApiError(403, 'ADMIN_TARGET_REQUIRED', 'Only a superadmin can change another admin account.');
    }

    const user = await prisma.user.update({
      where: { id: userId },
      data: { accountStatus: nextStatus },
      select: {
        id: true,
        username: true,
        displayName: true,
        email: true,
        role: true,
        accountStatus: true,
      },
    });

    return sendSuccess(res, { user });
  } catch (err) {
    next(err);
  }
}

export async function listAdminPosts(req: Request, res: Response, next: NextFunction) {
  try {
    const page = pageValue(req.query.page);
    const limit = limitValue(req.query.limit);
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';

    const where = search
      ? {
          OR: [
            { content: { contains: search } },
            { user: { username: { contains: search } } },
            { user: { displayName: { contains: search } } },
          ],
        }
      : {};

    const [total, posts] = await Promise.all([
      prisma.post.count({ where }),
      prisma.post.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: skipFor(page, limit),
        take: limit,
        select: {
          id: true,
          content: true,
          imageUrl: true,
          visibility: true,
          createdAt: true,
          user: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
          _count: { select: { likes: true, comments: true, reports: true, reposts: true } },
        },
      }),
    ]);

    return sendSuccess(res, { posts, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (err) {
    next(err);
  }
}

export async function deleteAdminPost(req: Request, res: Response, next: NextFunction) {
  try {
    const post = await prisma.post.findUnique({ where: { id: req.params.postId }, select: { id: true } });
    if (!post) throw new ApiError(404, 'POST_NOT_FOUND', 'Post not found.');

    await prisma.post.delete({ where: { id: post.id } });
    return sendSuccess(res, { deleted: true, postId: post.id });
  } catch (err) {
    next(err);
  }
}

export async function listAdminReports(req: Request, res: Response, next: NextFunction) {
  try {
    const page = pageValue(req.query.page);
    const limit = limitValue(req.query.limit);

    const [postReports, userReports, commentReports, reelCommentReports] = await Promise.all([
      prisma.report.findMany({
        orderBy: { createdAt: 'desc' },
        skip: skipFor(page, limit),
        take: limit,
        select: {
          id: true,
          reason: true,
          details: true,
          createdAt: true,
          post: { select: { id: true, content: true, user: { select: { id: true, username: true, displayName: true } } } },
          reporter: { select: { id: true, username: true, displayName: true } },
        },
      }),
      prisma.userReport.findMany({
        orderBy: { createdAt: 'desc' },
        skip: skipFor(page, limit),
        take: limit,
        select: {
          id: true,
          reason: true,
          details: true,
          createdAt: true,
          reported: { select: { id: true, username: true, displayName: true, accountStatus: true } },
          reporter: { select: { id: true, username: true, displayName: true } },
        },
      }),
      prisma.commentReport.findMany({
        orderBy: { createdAt: 'desc' },
        skip: skipFor(page, limit),
        take: limit,
        select: {
          id: true,
          reason: true,
          details: true,
          createdAt: true,
          comment: { select: { id: true, content: true, postId: true, user: { select: { id: true, username: true, displayName: true } }, post: { select: { id: true, content: true } } } },
          reporter: { select: { id: true, username: true, displayName: true } },
        },
      }),
      prisma.reelCommentReport.findMany({
        orderBy: { createdAt: 'desc' },
        skip: skipFor(page, limit),
        take: limit,
        select: {
          id: true,
          reason: true,
          details: true,
          createdAt: true,
          comment: { select: { id: true, content: true, reelId: true, user: { select: { id: true, username: true, displayName: true } }, reel: { select: { id: true } } } },
          reporter: { select: { id: true, username: true, displayName: true } },
        },
      }),
    ]);

    return sendSuccess(res, {
      postReports,
      userReports,
      commentReports,
      reelCommentReports,
    });
  } catch (err) {
    next(err);
  }
}

export async function deleteAdminReport(req: Request, res: Response, next: NextFunction) {
  try {
    const type = req.params.type;
    const reportId = req.params.reportId;
    if (type === 'post') {
      await prisma.report.delete({ where: { id: reportId } });
    } else if (type === 'user') {
      await prisma.userReport.delete({ where: { id: reportId } });
    } else if (type === 'comment') {
      await prisma.commentReport.delete({ where: { id: reportId } });
    } else if (type === 'reel-comment') {
      await prisma.reelCommentReport.delete({ where: { id: reportId } });
    } else {
      throw new ApiError(400, 'INVALID_REPORT_TYPE', 'Invalid report type.');
    }
    return sendSuccess(res, { deleted: true, reportType: type, reportId });
  } catch (err) {
    next(err);
  }
}

export async function listAdminComments(req: Request, res: Response, next: NextFunction) {
  try {
    const page = pageValue(req.query.page);
    const limit = limitValue(req.query.limit);
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';

    const where = search
      ? {
          OR: [
            { content: { contains: search } },
            { user: { username: { contains: search } } },
            { user: { displayName: { contains: search } } },
            { post: { content: { contains: search } } },
          ],
        }
      : {};

    const [total, comments] = await Promise.all([
      prisma.comment.count({ where }),
      prisma.comment.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: skipFor(page, limit),
        take: limit,
        select: {
          id: true,
          content: true,
          createdAt: true,
          parentCommentId: true,
          user: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
          post: { select: { id: true, content: true } },
          _count: { select: { replies: true, reactions: true, reports: true } },
        },
      }),
    ]);

    return sendSuccess(res, {
      comments,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (err) {
    next(err);
  }
}

export async function deleteAdminComment(req: Request, res: Response, next: NextFunction) {
  try {
    const comment = await prisma.comment.findUnique({ where: { id: req.params.commentId }, select: { id: true } });
    if (!comment) throw new ApiError(404, 'COMMENT_NOT_FOUND', 'Comment not found.');

    await prisma.comment.delete({ where: { id: comment.id } });
    return sendSuccess(res, { deleted: true, commentId: comment.id });
  } catch (err) {
    next(err);
  }
}

export async function deleteAdminReel(req: Request, res: Response, next: NextFunction) {
  try {
    const reel = await prisma.reel.findUnique({ where: { id: req.params.reelId }, select: { id: true } });
    if (!reel) throw new ApiError(404, 'REEL_NOT_FOUND', 'Reel not found.');

    await prisma.reel.delete({ where: { id: reel.id } });
    return sendSuccess(res, { deleted: true, reelId: reel.id });
  } catch (err) {
    next(err);
  }
}

export async function listAdminAuthFailures(req: Request, res: Response, next: NextFunction) {
  try {
    const page = pageValue(req.query.page);
    const limit = limitValue(req.query.limit);
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const where = search
      ? { OR: [{ email: { contains: search } }, { code: { contains: search } }, { message: { contains: search } }, { stage: { contains: search } }] }
      : {};

    const [total, logs] = await Promise.all([
      prisma.authFailureLog.count({ where }),
      prisma.authFailureLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: skipFor(page, limit),
        take: limit,
      }),
    ]);

    return sendSuccess(res, { logs, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (err) {
    next(err);
  }
}


export async function listAdminAuditLogs(req: Request, res: Response, next: NextFunction) {
  try {
    if (req.user!.role !== 'superadmin') throw new ApiError(403, 'SUPERADMIN_REQUIRED', 'Only a superadmin can read audit logs.');
    const page = pageValue(req.query.page);
    const limit = limitValue(req.query.limit);
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const where = search
      ? {
          OR: [
            { action: { contains: search } },
            { adminUsername: { contains: search } },
            { targetUsername: { contains: search } },
            { details: { contains: search } },
          ],
        }
      : {};

    const [total, logs] = await Promise.all([
      prisma.adminAuditLog.count({ where }),
      prisma.adminAuditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: skipFor(page, limit),
        take: limit,
      }),
    ]);

    return sendSuccess(res, { logs, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (err) {
    next(err);
  }
}

// Admin "Login as user": mint a short-lived session for the target user and
// swap the session cookie to it, so the admin sees Frianzo exactly as that
// user sees it. The target's own password is never needed and never asked
// for.
//
// Security notes:
// - The token role always equals the target user's real role: authMiddleware
//   reads the role from the database, never from the token, so the token
//   itself cannot escalate privileges.
// - Only a superadmin may impersonate another admin/superadmin account
//   (same rule as updateAdminUserStatus), so a plain admin can never gain
//   superadmin powers through impersonation.
// - An already-impersonating session cannot start a second impersonation.
// - The token lives ten minutes and is read-only (see impersonationReadOnly guard). The admin's own token is kept in a second
//   httpOnly cookie (vynzo_admin_token) for the same hour so "Return to
//   Admin" can restore it; JavaScript never sees either token.
export async function impersonateAdminUser(req: Request, res: Response, next: NextFunction) {
  try {
    const targetId = req.params.userId;
    const adminId = req.user!.id;
    if (req.user!.isImpersonation) throw new ApiError(403, 'ALREADY_IMPERSONATING', 'Exit view mode before viewing another user.');
    // Superadmin only. A normal admin can never start a view session, and
    // nobody can view a staff account.
    if (req.user!.role !== 'superadmin') throw new ApiError(403, 'SUPERADMIN_REQUIRED', 'Only a superadmin can view as a user.');
    if (targetId === adminId) throw new ApiError(400, 'CANNOT_IMPERSONATE_SELF', 'You cannot view as your own account.');
    const [admin, target] = await Promise.all([
      prisma.user.findUnique({ where: { id: adminId }, select: { id: true, username: true, role: true, accountStatus: true } }),
      prisma.user.findUnique({ where: { id: targetId }, select: { id: true, username: true, displayName: true, role: true, accountStatus: true } }),
    ]);
    if (!admin || admin.accountStatus !== 'active' || admin.role !== 'superadmin') throw new ApiError(403, 'SUPERADMIN_REQUIRED', 'Only an active superadmin can view as a user.');
    if (!target) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');
    if (target.role === 'admin' || target.role === 'superadmin') throw new ApiError(403, 'STAFF_TARGET_BLOCKED', 'Staff accounts cannot be viewed.');
    if (target.accountStatus !== 'active') throw new ApiError(403, 'USER_NOT_ACTIVE', 'This account is not active.');
    const adminToken = req.cookies?.vynzo_auth_token || req.cookies?.vynzo_token;
    if (!adminToken) throw new ApiError(401, 'NOT_AUTHENTICATED', 'Login required.');
    // Tie the view to this exact admin login session; a token without one
    // (pre-Devices) must sign in again rather than start an untied view.
    let adminSessionId: string | undefined;
    try { adminSessionId = verifyToken(adminToken).accountSessionId; } catch { adminSessionId = undefined; }
    if (!adminSessionId) throw new ApiError(401, 'NOT_AUTHENTICATED', 'Please sign in again, then start the view.');

    const expiresAt = new Date(Date.now() + IMPERSONATION_TOKEN_TTL_MS);
    // Fail closed: session + audit rows are committed in one transaction
    // BEFORE any cookie is set. If audit persistence fails, no view starts.
    const session = await createImpersonationSession({ adminId, adminUsername: admin.username || undefined, targetUserId: target.id, targetUsername: target.username || undefined, expiresAt, ipAddress: req.ip });
    const token = signToken({ userId: target.id, isImpersonation: true, impersonatedBy: adminId, impersonationSessionId: session.id, impersonatedBySessionId: adminSessionId }, IMPERSONATION_TOKEN_TTL);
    const cookieOptions = { ...COOKIE_OPTIONS, maxAge: IMPERSONATION_COOKIE_TTL_MS };
    res.cookie(ADMIN_RESTORE_COOKIE_NAME, adminToken, cookieOptions);
    res.cookie(AUTH_COOKIE_NAME, token, cookieOptions);
    return sendSuccess(res, { user: { id: target.id, username: target.username, displayName: target.displayName }, impersonation: true, expiresAt: expiresAt.toISOString() });
  } catch (err) { next(err); }
}


async function getVerificationEligibilityForUsers(userIds: string[]) {
  if (!userIds.length) return new Map<string, any>();

  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  const [users, postCounts, followerCounts, referralCounts, strikeCounts, removalCounts] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, createdAt: true, isVerified: true, profilePictureUrl: true, bio: true } }),
    prisma.post.groupBy({ by: ['userId'], where: { userId: { in: userIds }, originalPostId: null }, _count: { _all: true } }),
    prisma.follow.groupBy({ by: ['followingId'], where: { followingId: { in: userIds } }, _count: { _all: true } }),
    prisma.referral.groupBy({ by: ['referrerId'], where: { referrerId: { in: userIds } }, _count: { _all: true } }).catch(() => []),
    prisma.chatAbuseStrike.groupBy({ by: ['userId'], where: { userId: { in: userIds }, createdAt: { gte: ninetyDaysAgo } }, _count: { _all: true } }).catch(() => []),
    prisma.notification.groupBy({ by: ['userId'], where: { userId: { in: userIds }, type: { in: ['comment_removed', 'post_removed', 'reel_removed'] }, createdAt: { gte: ninetyDaysAgo } }, _count: { _all: true } }).catch(() => []),
  ]);

  const map = new Map<string, any>();
  for (const user of users) {
    const age = Math.floor((Date.now() - user.createdAt.getTime()) / (1000 * 60 * 60 * 24));
    const posts = postCounts.find((x) => x.userId === user.id)?._count._all ?? 0;
    const followers = followerCounts.find((x: any) => x.followingId === user.id)?._count._all ?? 0;
    const referrals = referralCounts.find((x: any) => x.referrerId === user.id)?._count._all ?? 0;
    const strikes = strikeCounts.find((x: any) => x.userId === user.id)?._count._all ?? 0;
    const removals = removalCounts.find((x: any) => x.userId === user.id)?._count._all ?? 0;
    const violations = strikes + removals;
    const hasPhoto = !!(user as any).profilePictureUrl;
    const hasBio = !!((user as any).bio?.trim());
    const requirements = {
      referrals: { current: referrals, required: 25, met: referrals >= 25 },
      followers: { current: followers, required: 100, met: followers >= 100 },
      accountAge: { current: age, required: 30, met: age >= 30 },
      posts: { current: posts, required: 5, met: posts >= 5 },
      profile: { current: hasPhoto && hasBio ? 'Complete' : 'Incomplete', required: 'Photo + Bio', met: hasPhoto && hasBio },
      cleanRecord: { current: violations === 0 ? 'Clean' : `${violations} violation(s)`, required: 'No violations (90d)', met: violations === 0 },
    };
    // Owner decision (2026-11-20): the posts count is reported but does not
    // gate eligibility; only the other five requirements decide it.
    map.set(user.id, { eligible: [requirements.referrals, requirements.followers, requirements.accountAge, requirements.profile, requirements.cleanRecord].every((r) => r.met), requirements, isVerified: user.isVerified });
  }
  return map;
}

export async function listAdminVerificationRequests(req: Request, res: Response, next: NextFunction) {
  try {
    const page = pageValue(req.query.page);
    const limit = limitValue(req.query.limit);
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const rawStatus = typeof req.query.status === 'string' ? req.query.status : '';
    const status = rawStatus === 'pending' || rawStatus === 'approved' || rawStatus === 'rejected'
      ? rawStatus as VerificationRequestStatus
      : undefined;

    const where = {
      ...(status ? { status } : {}),
      ...(search
        ? {
            OR: [
              { reason: { contains: search } },
              { user: { username: { contains: search } } },
              { user: { displayName: { contains: search } } },
              { user: { email: { contains: search } } },
            ],
          }
        : {}),
    };

    const [total, requests] = await Promise.all([
      prisma.verificationRequest.count({ where }),
      prisma.verificationRequest.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: skipFor(page, limit),
        take: limit,
        select: {
          id: true,
          reason: true,
          status: true,
          adminNote: true,
          reviewedBy: true,
          reviewedAt: true,
          createdAt: true,
          user: {
            select: {
              id: true,
              username: true,
              displayName: true,
              email: true,
              profilePictureUrl: true,
              isVerified: true,
            },
          },
        },
      }),
    ]);

    const eligibilityMap = await getVerificationEligibilityForUsers(requests.map((request) => request.user.id));
    const enrichedRequests = requests.map((request) => ({
      ...request,
      eligibility: eligibilityMap.get(request.user.id) ?? null,
    }));

    return sendSuccess(res, { requests: enrichedRequests, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (err) {
    next(err);
  }
}

export async function reviewAdminVerificationRequest(req: Request, res: Response, next: NextFunction) {
  try {
    const requestId = req.params.requestId;
    const action = req.body?.action;
    const adminNote = typeof req.body?.adminNote === 'string' ? req.body.adminNote.trim() : '';

    if (action !== 'approve' && action !== 'reject') {
      throw new ApiError(400, 'INVALID_VERIFICATION_ACTION', 'Action must be approve or reject.');
    }
    if (adminNote.length > 1000) {
      throw new ApiError(400, 'VERIFICATION_NOTE_TOO_LONG', 'Admin note must be 1000 characters or fewer.');
    }

    const request = await prisma.verificationRequest.findUnique({
      where: { id: requestId },
      select: { id: true, userId: true, status: true, reason: true },
    });
    if (!request) throw new ApiError(404, 'VERIFICATION_REQUEST_NOT_FOUND', 'Verification request not found.');
    if (request.status !== 'pending') {
      throw new ApiError(409, 'VERIFICATION_REQUEST_ALREADY_REVIEWED', 'This verification request has already been reviewed.');
    }

    if (action === 'approve') {
      const eligibility = (await getVerificationEligibilityForUsers([request.userId])).get(request.userId);
      if (!eligibility?.eligible) {
        throw new ApiError(403, 'VERIFICATION_REQUIREMENTS_NOT_MET', 'This user no longer meets all verification requirements.');
      }
    }

    const now = new Date();
    const nextStatus: VerificationRequestStatus = action === 'approve'
      ? VerificationRequestStatus.approved
      : VerificationRequestStatus.rejected;

    const result = await prisma.$transaction(async (tx) => {
      const updated = await tx.verificationRequest.updateMany({
        where: { id: request.id, status: VerificationRequestStatus.pending },
        data: {
          status: nextStatus,
          adminNote: adminNote || null,
          reviewedBy: req.user!.id,
          reviewedAt: now,
        },
      });

      if (updated.count !== 1) {
        throw new ApiError(409, 'VERIFICATION_REQUEST_ALREADY_REVIEWED', 'This verification request has already been reviewed.');
      }

      // Every approval grants a 30-day tick (owner rule 2026-11-21: no
      // verification lasts longer than 30 days). A free-month request
      // also marks the account's free month as used. Approving never
      // shortens a tick that is already active for longer.
      const isFreeMonth = request.reason === FREE_MONTH_REQUEST_REASON;
      let grantData: Record<string, unknown> = { isVerified: true, verifiedAt: now, verifiedBy: req.user!.id, verifiedUntil: new Date(now.getTime() + FREE_MONTH_DAYS * 24 * 60 * 60 * 1000) };
      if (action === 'approve' && isFreeMonth) {
        const current = await tx.user.findUnique({
          where: { id: request.userId },
          select: { isVerified: true, verifiedUntil: true },
        });
        const freeUntil = new Date(now.getTime() + FREE_MONTH_DAYS * 24 * 60 * 60 * 1000);
        const keepUntil = current?.isVerified && current.verifiedUntil && current.verifiedUntil.getTime() > freeUntil.getTime()
          ? current.verifiedUntil
          : freeUntil;
        grantData = { isVerified: true, verifiedAt: now, verifiedBy: 'free_month', verifiedUntil: keepUntil, freeMonthClaimed: true };
      }

      const user = await tx.user.update({
        where: { id: request.userId },
        data: action === 'approve'
          ? grantData
          : {},
        select: { id: true, username: true, displayName: true, isVerified: true, verifiedAt: true, verifiedBy: true },
      });

      return user;
    });

    await createNotification({
      userId: request.userId,
      type: action === 'approve' ? 'verification_approved' : 'verification_rejected',
    });

    return sendSuccess(res, { user: result, action });
  } catch (err) {
    next(err);
  }
}


export async function clearAllAdminMessages(_req: Request, res: Response, next: NextFunction) {
  try {
    const result = await prisma.$transaction(async (tx) => {
      const hiddenMessages = await tx.hiddenMessage.deleteMany({});
      const messageReactions = await tx.messageReaction.deleteMany({});
      const messages = await tx.message.deleteMany({});
      const conversationParticipants = await tx.conversationParticipant.deleteMany({});
      const conversations = await tx.conversation.deleteMany({});

      return {
        hiddenMessages: hiddenMessages.count,
        messageReactions: messageReactions.count,
        messages: messages.count,
        conversationParticipants: conversationParticipants.count,
        conversations: conversations.count,
      };
    });

    return sendSuccess(res, { cleared: true, counts: result });
  } catch (err) {
    next(err);
  }
}


export async function getAdminSeoSettings(_req: Request, res: Response, next: NextFunction) {
  try {
    const settings = await getSiteSettings();
    return sendSuccess(res, { settings });
  } catch (err) {
    next(err);
  }
}

export async function updateAdminSeoSettings(req: Request, res: Response, next: NextFunction) {
  try {
    const { seoTitle, seoDescription, seoKeywords } = req.body as { seoTitle?: string; seoDescription?: string; seoKeywords?: string };
    if (seoTitle !== undefined && (typeof seoTitle !== 'string' || seoTitle.length > 200)) {
      throw new ApiError(400, 'INVALID_SEO_TITLE', 'Title must be a string up to 200 characters.');
    }
    if (seoDescription !== undefined && (typeof seoDescription !== 'string' || seoDescription.length > 500)) {
      throw new ApiError(400, 'INVALID_SEO_DESCRIPTION', 'Description must be a string up to 500 characters.');
    }
    if (seoKeywords !== undefined && (typeof seoKeywords !== 'string' || seoKeywords.length > 500)) {
      throw new ApiError(400, 'INVALID_SEO_KEYWORDS', 'Keywords must be a string up to 500 characters.');
    }

    const settings = await updateSeoSettings({ seoTitle, seoDescription, seoKeywords });
    return sendSuccess(res, { settings });
  } catch (err) {
    next(err);
  }
}

export async function deleteAdminUser(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.params.userId;

    if (userId === req.user!.id) {
      throw new ApiError(400, 'CANNOT_DELETE_SELF', 'You cannot delete your own admin account.');
    }

    const target = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true, role: true },
    });
    if (!target) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');

    if (target.role === 'admin' || target.role === 'superadmin') {
      throw new ApiError(403, 'CANNOT_DELETE_ADMIN', 'You cannot delete another admin account.');
    }

    // Delete user — posts, reels, likes, comments cascade via Prisma onDelete
    await prisma.user.delete({ where: { id: userId } });

    sendSuccess(res, { deleted: true, username: target.username });
  } catch (err) {
    next(err);
  }
}

export async function clearAdminUserStrikes(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = req.params.userId;
    const target = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true },
    });
    if (!target) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');
    const [strikes, notifications] = await Promise.all([
      prisma.chatAbuseStrike.deleteMany({ where: { userId } }).catch(() => ({ count: 0 })),
      prisma.notification
        .deleteMany({ where: { userId, type: { in: ['comment_removed', 'post_removed', 'reel_removed'] } } })
        .catch(() => ({ count: 0 })),
    ]);
    sendSuccess(res, {
      cleared: true,
      username: target.username,
      strikesRemoved: strikes.count,
      removalNotificationsRemoved: notifications.count,
    });
  } catch (err) {
    next(err);
  }
}

export async function setAdminUserAvatar(req: Request, res: Response, next: NextFunction) {
  try {
    const { username, bio, city } = req.body;
    if (!username) throw new ApiError(400, 'NO_USERNAME', 'Username is required.');
    const target = await prisma.user.findFirst({
      where: { username: String(username).toLowerCase() },
      select: { id: true, username: true },
    });
    if (!target) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');

    const data: any = {};
    if (req.file) {
      data.profilePictureUrl = (await uploadAvatarWithCopies(req.file.buffer, req.file.mimetype)).url;
    }
    if (bio !== undefined) data.bio = String(bio).substring(0, 300);
    if (city !== undefined) data.city = String(city).substring(0, 100);

    const updated = await prisma.user.update({
      where: { id: target.id },
      data,
      select: { id: true, username: true, profilePictureUrl: true, bio: true, city: true },
    });
    sendSuccess(res, { updated });
  } catch (err) {
    next(err);
  }
}

// Admin: upload a reel video as another user (for AI engager accounts)
// POST /api/admin/reels/upload (multipart: username, video, caption?)
export async function adminUploadReel(req: Request, res: Response, next: NextFunction) {
  try {
    const { username, caption } = req.body;
    if (!username) throw new ApiError(400, 'NO_USERNAME', 'Username is required.');
    if (!req.file) throw new ApiError(400, 'NO_VIDEO', 'Video file is required.');
    const target = await prisma.user.findFirst({
      where: { username: String(username).toLowerCase() },
      select: { id: true, username: true },
    });
    if (!target) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found.');

    const { uploadToR2, uploadStreamToR2 } = await import('../config/r2');
    let videoUrl: string;
    if (req.file.buffer) {
      videoUrl = await uploadToR2(req.file.buffer, req.file.mimetype || 'video/mp4', 'reels');
    } else if (req.file.path) {
      // Disk storage (reelUpload middleware): stream from temp file
      const { createReadStream } = await import('fs');
      const ext = (req.file.originalname.split('.').pop() || 'mp4').toLowerCase();
      videoUrl = await uploadStreamToR2(createReadStream(req.file.path), req.file.mimetype || 'video/mp4', 'reels', ext);
      // Clean up temp file
      const { unlink } = await import('fs/promises');
      await unlink(req.file.path).catch(() => {});
    } else {
      throw new ApiError(400, 'NO_VIDEO_DATA', 'Could not read video file.');
    }

    const reel = await prisma.reel.create({
      data: {
        userId: target.id,
        videoUrl,
        caption: caption ? String(caption).substring(0, 200) : null,
      },
      select: { id: true, videoUrl: true, caption: true },
    });
    sendSuccess(res, { reel });
  } catch (err) {
    next(err);
  }
}

/**
 * Admin: Toggle monetization for a user (force activate/deactivate).
 * POST /api/admin/users/:userId/monetization
 * Body: { forced: boolean }
 */
export async function setAdminUserMonetization(req: Request, res: Response, next: NextFunction) {
  try {
    const { userId } = req.params;
    const { forced } = req.body;
    if (typeof forced !== 'boolean') {
      throw new ApiError(400, 'INVALID_INPUT', 'forced must be a boolean.');
    }
    // Accept either user ID or username (with or without @)
    const cleanId = userId.startsWith('@') ? userId.slice(1) : userId;
    let user = await prisma.user.findUnique({ where: { id: userId } }).catch(() => null);
    if (!user) {
      user = await prisma.user.findUnique({ where: { username: cleanId } });
    }
    if (!user) {
      throw new ApiError(404, 'USER_NOT_FOUND', 'User not found. Use User ID or username.');
    }
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { monetizationForced: forced },
      select: { id: true, username: true, monetizationForced: true },
    });
    sendSuccess(res, { user: updated });
  } catch (err) {
    next(err);
  }
}

/**
 * Admin: Toggle AI video generation access for a user (force grant/revoke).
 * POST /api/admin/users/:userId/video-gen
 * Body: { forced: boolean }
 */
export async function setAdminUserVideoGen(req: Request, res: Response, next: NextFunction) {
  try {
    const { userId } = req.params;
    const { forced } = req.body;
    if (typeof forced !== 'boolean') {
      throw new ApiError(400, 'INVALID_INPUT', 'forced must be a boolean.');
    }
    // Accept either user ID or username (with or without @)
    const cleanId = userId.startsWith('@') ? userId.slice(1) : userId;
    let user = await prisma.user.findUnique({ where: { id: userId } }).catch(() => null);
    if (!user) {
      user = await prisma.user.findUnique({ where: { username: cleanId } });
    }
    if (!user) {
      throw new ApiError(404, 'USER_NOT_FOUND', 'User not found. Use User ID or username.');
    }
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { videoGenForced: forced },
      select: { id: true, username: true, videoGenForced: true },
    });
    sendSuccess(res, { user: updated });
  } catch (err) {
    next(err);
  }
}

/**
 * Admin: Add earnings to a user's wallet balance.
 * POST /api/admin/users/:userId/earnings
 * Body: { amount: number, note?: string }
 */
export async function addAdminUserEarnings(req: Request, res: Response, next: NextFunction) {
  try {
    const { userId } = req.params;
    const { amount, note } = req.body;
    const numAmount = parseFloat(amount);
    if (isNaN(numAmount)) {
      throw new ApiError(400, 'INVALID_INPUT', 'amount must be a number.');
    }
    // Accept either user ID or username (with or without @)
    const cleanId = userId.startsWith('@') ? userId.slice(1) : userId;
    let user = await prisma.user.findUnique({ where: { id: userId } }).catch(() => null);
    if (!user) {
      user = await prisma.user.findUnique({ where: { username: cleanId } });
    }
    if (!user) {
      throw new ApiError(404, 'USER_NOT_FOUND', 'User not found. Use User ID or username.');
    }
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { walletBalance: { increment: numAmount } },
      select: { id: true, username: true, walletBalance: true },
    });
    // Record the earning
    await prisma.earning.create({
      data: {
        userId: user.id,
        amount: numAmount,
        type: 'admin_adjustment',
        referenceId: note ? String(note).substring(0, 200) : null,
      },
    });
    sendSuccess(res, { user: updated });
  } catch (err) {
    next(err);
  }
}
