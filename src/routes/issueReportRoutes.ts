import { Router } from 'express';
import { authMiddleware } from '../middleware/authMiddleware';
import { adminMiddleware } from '../middleware/adminMiddleware';
import { upload } from '../middleware/upload';
import {
  createIssueReportHandler,
  listMyIssueReportsHandler,
  listAdminIssueReportsHandler,
  updateIssueReportStatusHandler,
} from '../controllers/issueReportController';

const router = Router();

// Signed-in users only, so spam stays low.
router.post('/', authMiddleware, upload.single('screenshot'), createIssueReportHandler);
router.get('/mine', authMiddleware, listMyIssueReportsHandler);
router.get('/admin', authMiddleware, adminMiddleware, listAdminIssueReportsHandler);
router.patch('/admin/:id/status', authMiddleware, adminMiddleware, updateIssueReportStatusHandler);

export default router;
