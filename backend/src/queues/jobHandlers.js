const UAParser = require('ua-parser-js');
const db = require('../db/connection');
const { deleteCachedUrl } = require('../services/cacheService');
const { notifyAnalyticsUpdate } = require('../services/analyticsEvents');
const { deliverWebhookJob, emitWebhookEvent } = require('../services/webhookService');
const { logger } = require('../utils/logger');

const handlers = new Map();

function registerJobHandler(jobType, handlerFn) {
  handlers.set(jobType, handlerFn);
}

function getJobHandler(jobType) {
  return handlers.get(jobType) || null;
}

function parseDeviceType(userAgent) {
  if (!userAgent) return 'unknown';
  const parser = new UAParser(userAgent);
  const device = parser.getDevice();
  if (device.type === 'mobile') return 'mobile';
  if (device.type === 'tablet') return 'tablet';
  return 'desktop';
}

registerJobHandler('analytics.click', async (job) => {
  const { urlId, shortCode, longUrl, referrer, userAgent, country, ipHash, clickedAt } = job.payload;
  const eventId = job.eventId;
  const deviceType = parseDeviceType(userAgent);

  const result = await db.query(
    `INSERT INTO analytics (event_id, url_id, clicked_at, referrer, user_agent, device_type, country, ip_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING id`,
    [
      eventId,
      urlId,
      clickedAt || new Date().toISOString(),
      referrer || null,
      userAgent || null,
      deviceType,
      country || null,
      ipHash || null,
    ]
  );

  const inserted = result.rows.length > 0;
  if (inserted) {
    await notifyAnalyticsUpdate(urlId);
    await emitWebhookEvent('link.clicked', {
      urlId,
      shortCode,
      longUrl,
      data: {
        deviceType,
        referrer: referrer || null,
        clickedAt: clickedAt || new Date().toISOString(),
      },
      correlationId: job.correlationId,
    }).catch((err) => {
      logger.warn('Failed to emit link.clicked webhook', {
        event: 'webhook.emit_failed',
        urlId,
        error: err,
      });
    });
  }
  logger.info('Click analytics event persisted', {
    event: 'analytics.click.persisted',
    eventId,
    urlId,
    deviceType,
    deduplicated: !inserted,
    correlationId: job.correlationId,
  });

  return { inserted, deviceType };
});

registerJobHandler('webhook.deliver', async (job) => {
  return deliverWebhookJob(job);
});

registerJobHandler('cache.invalidate', async (job) => {
  const { shortCode } = job.payload;
  const delRes = await deleteCachedUrl(shortCode);
  if (!delRes?.ok) {
    throw delRes?.error || new Error(`Failed to invalidate cache for ${shortCode}`);
  }
  return { invalidated: shortCode };
});

module.exports = {
  registerJobHandler,
  getJobHandler,
  parseDeviceType,
};
