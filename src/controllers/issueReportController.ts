import { Request, Response, NextFunction } from 'express';
import { prisma } from '../config/prisma';
import { sendSuccess } from '../utils/ApiResponse';
import { ApiError } from '../middleware/errorHandler';
import { uploadToR2 } from '../config/r2';
import { compressImageBuffer } from '../services/imageCompressService';
import { ensureIssueReportSchema, ISSUE_REPORT_DAILY_LIMIT } from '../services/issueReportService';

const TYPES = ['suggestion', 'bug'];
const STATUSES = ['new', 'seen', 'fixed'];

function publicReport(report: any) {
  return {
    id: report.id,
    type: report.type,
    title: report.title,
    message: report.message,
    screenshotUrl: report.screenshotUrl,
    device: report.device,
    status: report.status,
    createdAt: report.createdAt,
    user: report.user
      ? { id: report.user.id, username: report.user.username, displayName: report.user.displayName, profilePictureUrl: report.user.profilePictureUrl }
      : undefined,
  };
}

// POST /api/issue-reports  (multipart: type, title, message, screenshot?)
export async function createIssueReportHandler(req: Request, res: Response, next: NextFunction) {
  try {
    await ensureIssueReportSchema();
    const type = String(req.body?.type || 'bug').trim().toLowerCase();
    const title = String(req.body?.title || '').trim();
    const message = String(req.body?.message || '').trim();
    if (!TYPES.includes(type)) throw new ApiError(400, 'INVALID_TYPE', 'Choose Suggestion or Bug Report.');
    if (title.length < 5 || title.length > 120) throw new ApiError(400, 'INVALID_TITLE', 'Title must be 5 to 120 characters.');
    if (message.length < 10 || message.length > 2000) throw new ApiError(400, 'INVALID_MESSAGE', 'Message must be 10 to 2000 characters.');

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recent = await prisma.issueReport.count({ where: { userId: req.user!.id, createdAt: { gte: since } } });
    if (recent >= ISSUE_REPORT_DAILY_LIMIT) {
      throw new ApiError(429, 'DAILY_LIMIT', 'Daily limit reached. Please try again tomorrow.');
    }

    let screenshotUrl: string | null = null;
    if (req.file) {
      const image = await compressImageBuffer(req.file.buffer, req.file.mimetype);
      screenshotUrl = await uploadToR2(image.buffer, image.mimeType, 'issue-reports');
    }

    const report = await prisma.issueReport.create({
      data: {
        userId: req.user!.id,
        type,
        title,
        message,
        screenshotUrl,
        device: String(req.headers['user-agent'] || '').slice(0, 255) || null,
      },
    });
    sendSuccess(res, { report: publicReport(report) }, 201);
  } catch (err) { next(err); }
}

// GET /api/issue-reports/mine
export async function listMyIssueReportsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    await ensureIssueReportSchema();
    const reports = await prisma.issueReport.findMany({
      where: { userId: req.user!.id },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    sendSuccess(res, { reports: reports.map(publicReport) });
  } catch (err) { next(err); }
}

// GET /api/issue-reports/admin?status=new&type=bug
export async function listAdminIssueReportsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    await ensureIssueReportSchema();
    const status = String(req.query.status || '').trim().toLowerCase();
    const type = String(req.query.type || '').trim().toLowerCase();
    const reports = await prisma.issueReport.findMany({
      where: {
        ...(STATUSES.includes(status) ? { status } : {}),
        ...(TYPES.includes(type) ? { type } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { user: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } },
    });
    const newCount = await prisma.issueReport.count({ where: { status: 'new' } });
    sendSuccess(res, { reports: reports.map(publicReport), newCount });
  } catch (err) { next(err); }
}

// PATCH /api/issue-reports/admin/:id/status  { status }
export async function updateIssueReportStatusHandler(req: Request, res: Response, next: NextFunction) {
  try {
    await ensureIssueReportSchema();
    const status = String(req.body?.status || '').trim().toLowerCase();
    if (!STATUSES.includes(status)) throw new ApiError(400, 'INVALID_STATUS', 'Status must be new, seen or fixed.');
    const existing = await prisma.issueReport.findUnique({ where: { id: req.params.id }, select: { id: true } });
    if (!existing) throw new ApiError(404, 'NOT_FOUND', 'Report not found.');
    const report = await prisma.issueReport.update({ where: { id: req.params.id }, data: { status } });
    sendSuccess(res, { report: publicReport(report) });
  } catch (err) { next(err); }
}
