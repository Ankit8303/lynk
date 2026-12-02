const { Router } = require('express');
const { shorten, redirect, deleteLink, updateLink } = require('../controllers/urlController');
const { analytics, streamAnalytics } = require('../controllers/analyticsController');
const {
  getHealth,
  triggerHealthCheck,
  updateHealthMonitoring,
  runScheduledChecksHandler,
} = require('../controllers/linkHealthController');
const {
  createWebhookHandler,
  listWebhooksHandler,
  deleteWebhookHandler,
  listDeliveriesHandler,
  retryDeliveryHandler,
} = require('../controllers/webhookController');
const {
  root,
  health,
  ping,
  getCircuitBreakersStatus,
  resetCircuitBreaker,
} = require('../controllers/healthController');
const {
  listDlq,
  getDlqJob,
  retryDlqJob,
  getQueueStatsHandler,
} = require('../controllers/dlqController');
const { processQStashJob, processBatchHandler } = require('../controllers/workerController');
const {
  createLimiter,
  redirectLimiter,
  analyticsLimiter,
  mutateLimiter,
  opsMutateLimiter,
} = require('../middleware/rateLimiter');
const { idempotencyMiddleware } = require('../middleware/idempotency');
const { requireAdminAuth, requireCronOrAdminAuth } = require('../middleware/adminAuth');

const router = Router();

// Root info endpoint
router.get('/', root);
router.get('/favicon.ico', (_req, res) => res.status(204).end());

// Liveness & readiness probes
router.get('/health', ping);
router.get('/health/ready', health);

// Public & owner-token API routes
router.post('/api/shorten', createLimiter, idempotencyMiddleware, shorten);
router.get('/api/analytics/:code/stream', analyticsLimiter, streamAnalytics);
router.get('/api/analytics/:code', analyticsLimiter, analytics);
router.get('/api/links/:code/health', analyticsLimiter, getHealth);
router.post('/api/links/:code/health/check', opsMutateLimiter, triggerHealthCheck);
router.patch('/api/links/:code/health', opsMutateLimiter, updateHealthMonitoring);
router.post('/api/links/:code/webhooks', opsMutateLimiter, createWebhookHandler);
router.get('/api/links/:code/webhooks', analyticsLimiter, listWebhooksHandler);
router.delete('/api/links/:code/webhooks/:webhookId', opsMutateLimiter, deleteWebhookHandler);
router.get('/api/links/:code/webhooks/:webhookId/deliveries', analyticsLimiter, listDeliveriesHandler);
router.post('/api/links/:code/webhooks/:webhookId/deliveries/:deliveryId/retry', opsMutateLimiter, retryDeliveryHandler);
router.delete('/api/links/:code', mutateLimiter, deleteLink);
router.patch('/api/links/:code', mutateLimiter, updateLink);

// Admin DLQ & Queue Observability routes
router.get('/api/admin/dlq', requireAdminAuth, listDlq);
router.get('/api/admin/dlq/:id', requireAdminAuth, getDlqJob);
router.post('/api/admin/dlq/:id/retry', requireAdminAuth, retryDlqJob);
router.get('/api/admin/jobs/stats', requireAdminAuth, getQueueStatsHandler);
router.get('/api/admin/circuit-breakers', requireAdminAuth, getCircuitBreakersStatus);
router.post('/api/admin/circuit-breakers/:name/reset', requireAdminAuth, resetCircuitBreaker);

// Durable worker & cron triggers (serverless compatible)
router.post('/api/workers/qstash', processQStashJob);
router.post('/api/workers/process', requireCronOrAdminAuth, processBatchHandler);
router.get('/api/cron/process-queue', requireCronOrAdminAuth, processBatchHandler);
router.get('/api/cron/health-check', requireCronOrAdminAuth, runScheduledChecksHandler);

// Redirect — must be last (catches /:code)
router.get('/:code', redirectLimiter, redirect);

module.exports = router;
