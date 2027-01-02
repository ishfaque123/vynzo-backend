import { Router } from 'express';
import { authMiddleware } from '../middleware/authMiddleware';
import { adminMiddleware } from '../middleware/adminMiddleware';
import {
  getAdminOverview,
  listAdminUsers,
  updateAdminUserStatus,
  updateAdminUserVerification,
  deleteAdminUser,
  clearAdminUserStrikes,
  setAdminUserMonetization,
  setAdminUserVideoGen,
  addAdminUserEarnings,
  listAdminPosts,
  deleteAdminPost,
  listAdminReports,
  listAdminComments,
  deleteAdminComment,
  deleteAdminReel,
  listAdminAuthFailures,
  listAdminAuditLogs,
  impersonateAdminUser,
  listAdminVerificationRequests,
  deleteAdminReport,
  reviewAdminVerificationRequest,
  clearAllAdminMessages,
  getAdminSeoSettings,
  updateAdminSeoSettings,
  setAdminUserAvatar,
  adminUploadReel,
} from '../controllers/adminController';
import { upload } from '../middleware/upload';
import { listAdminBoostRequests, reviewAdminBoostRequest } from '../controllers/boostController';
import { getMediaCensusHandler } from '../controllers/mediaCensusController';
import { getDbCensusHandler, startDbOptimizeHandler, getDbOptimizeStatusHandler, startDbCleanupHandler, getDbCleanupStatusHandler } from '../controllers/dbCensusController';
import { optimizeOneMediaHandler, optimizeBatchStartHandler, optimizeBatchStatusHandler } from '../controllers/mediaOptimizeController';
import { reelUpload } from '../middleware/reelUpload';

const router = Router();

router.use(authMiddleware, adminMiddleware);

router.get('/overview', getAdminOverview);
router.get('/media/census', getMediaCensusHandler);
router.get('/db/census', getDbCensusHandler);
router.post('/db/optimize', startDbOptimizeHandler);
router.get('/db/optimize/status', getDbOptimizeStatusHandler);
router.post('/db/cleanup', startDbCleanupHandler);
router.get('/db/cleanup/status', getDbCleanupStatusHandler);
// Security: state-changing admin actions are POST-only. GET routes for these
// were removed because a plain GET can be fired cross-site (e.g. an <img> tag
// on an attacker's page) with the admin's cookie attached — CSRF. POST goes
// through the global Origin check in verifyOrigin.
router.post('/media/optimize-one', optimizeOneMediaHandler);
router.post('/media/optimize-batch/start', optimizeBatchStartHandler);
router.get('/media/optimize-batch/status', optimizeBatchStatusHandler);
router.get('/users', listAdminUsers);
router.patch('/users/:userId/status', updateAdminUserStatus);
router.patch('/users/:userId/verification', updateAdminUserVerification);
router.delete('/users/:userId', deleteAdminUser);
router.delete('/users/:userId/strikes', clearAdminUserStrikes);
router.post('/users/:userId/monetization', setAdminUserMonetization);
router.post('/users/:userId/video-gen', setAdminUserVideoGen);
router.post('/users/:userId/earnings', addAdminUserEarnings);
router.get('/posts', listAdminPosts);
router.delete('/posts/:postId', deleteAdminPost);
router.get('/reports', listAdminReports);
router.delete('/reports/:type/:reportId', deleteAdminReport);
router.get('/comments', listAdminComments);
router.delete('/comments/:commentId', deleteAdminComment);
router.delete('/reels/:reelId', deleteAdminReel);
router.get('/auth-failures', listAdminAuthFailures);
router.get('/audit-logs', listAdminAuditLogs);
router.post('/users/:userId/impersonate', impersonateAdminUser);
router.get('/verification-requests', listAdminVerificationRequests);
router.patch('/verification-requests/:requestId', reviewAdminVerificationRequest);
router.get('/boost-requests', listAdminBoostRequests);
router.patch('/boost-requests/:requestId', reviewAdminBoostRequest);
router.delete('/messages/clear-all', clearAllAdminMessages);
router.get('/seo-settings', getAdminSeoSettings);
router.put('/seo-settings', updateAdminSeoSettings);
router.post('/users/avatar', upload.single('image'), setAdminUserAvatar);
router.post('/reels/upload', reelUpload.single('video'), adminUploadReel);

export default router;
