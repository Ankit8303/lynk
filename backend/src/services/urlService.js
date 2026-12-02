const crypto = require('crypto');
const { nanoid } = require('nanoid');
const db = require('../db/connection');
const { getCachedUrl, setCachedUrl, deleteCachedUrl } = require('./cacheService');
const { generateOwnerToken, hashToken, verifyToken } = require('../utils/tokenUtils');
const {
  validateWebhookConfig,
  registerWebhook,
  emitWebhookEvent,
} = require('./webhookService');
const { logger } = require('../utils/logger');

async function deferCacheInvalidation(shortCode) {
  try {
    const eventId = crypto.randomUUID();
    await db.query(
      `INSERT INTO background_jobs (event_id, job_type, payload, status, max_attempts)
       VALUES ($1, 'cache.invalidate', $2::jsonb, 'pending', 5)`,
      [eventId, JSON.stringify({ shortCode, eventId })]
    );
    logger.warn('Deferred Redis cache invalidation recorded in PostgreSQL', {
      event: 'cache.invalidation.deferred',
      shortCode,
      eventId,
    });
  } catch (err) {
    logger.error('Failed to record deferred cache invalidation', {
      event: 'cache.invalidation.defer_failed',
      shortCode,
      error: err,
    });
  }
}

async function markAndEmitExpired(urlId, shortCode, longUrl, expiresAt) {
  try {
    const res = await db.query(
      `UPDATE urls
       SET expired_event_emitted_at = now()
       WHERE id = $1 AND expired_event_emitted_at IS NULL
       RETURNING id`,
      [urlId]
    );
    if (res.rows.length > 0) {
      await emitWebhookEvent('link.expired', {
        urlId,
        shortCode,
        longUrl,
        data: { expiresAt },
      });
    }
  } catch (err) {
    logger.warn('Failed to emit link.expired webhook', {
      event: 'webhook.expired_emit_failed',
      urlId,
      error: err,
    });
  }
}

async function sweepExpiredLinks(batchSize = 25) {
  const res = await db.query(
    `UPDATE urls u
     SET expired_event_emitted_at = now()
     WHERE u.id IN (
       SELECT id FROM urls
       WHERE is_active = true
         AND expires_at IS NOT NULL
         AND expires_at <= now()
         AND expired_event_emitted_at IS NULL
       LIMIT $1
     )
     RETURNING u.id, u.short_code, u.long_url, u.expires_at`,
    [batchSize]
  );

  for (const row of res.rows) {
    await emitWebhookEvent('link.expired', {
      urlId: row.id,
      shortCode: row.short_code,
      longUrl: row.long_url,
      data: { expiresAt: row.expires_at },
    }).catch(() => {});
  }

  return res.rows.length;
}

async function createShortUrl({ longUrl, alias, expiresAt, webhook }) {
  if (webhook) {
    const check = await validateWebhookConfig({
      targetUrl: webhook.target_url,
      events: webhook.events,
      secret: webhook.secret,
      allowPrivateInTest: Boolean(webhook.allowPrivateInTest),
    });
    if (check.error) {
      const err = new Error(check.error);
      err.statusCode = 400;
      throw err;
    }
  }

  const rawToken = generateOwnerToken();
  const tokenHash = await hashToken(rawToken);

  let shortCode = alias || nanoid(8);

  // For generated codes, handle the rare collision with a retry
  if (!alias) {
    let attempts = 0;
    while (attempts < 5) {
      const existing = await db.query(
        'SELECT id FROM urls WHERE short_code = $1',
        [shortCode]
      );
      if (existing.rows.length === 0) break;
      shortCode = nanoid(8);
      attempts++;
    }
  }

  const result = await db.query(
    `INSERT INTO urls (short_code, long_url, owner_token_hash, custom_alias, expires_at)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, short_code, long_url, created_at, expires_at`,
    [shortCode, longUrl, tokenHash, alias || null, expiresAt || null]
  );

  const row = result.rows[0];

  await db.query(
    `INSERT INTO link_health (url_id, monitoring_enabled, status)
     VALUES ($1, true, 'unknown')
     ON CONFLICT (url_id) DO NOTHING`,
    [row.id]
  ).catch((err) => {
    logger.warn('Failed to initialize link_health row', {
      event: 'link.health.init_failed',
      urlId: row.id,
      error: err,
    });
  });

  await setCachedUrl(shortCode, { longUrl: row.long_url, expiresAt: row.expires_at, urlId: row.id });

  let createdWebhook = null;
  if (webhook) {
    createdWebhook = await registerWebhook({
      urlId: row.id,
      targetUrl: webhook.target_url,
      events: webhook.events,
      secret: webhook.secret,
      allowPrivateInTest: Boolean(webhook.allowPrivateInTest),
    });

    await emitWebhookEvent('link.created', {
      urlId: row.id,
      shortCode: row.short_code,
      longUrl: row.long_url,
      data: { createdAt: row.created_at, expiresAt: row.expires_at },
      allowPrivateInTest: Boolean(webhook.allowPrivateInTest),
    });
  }

  return { ...row, ownerToken: rawToken, ...(createdWebhook ? { webhook: createdWebhook } : {}) };
}

async function resolveShortCode(shortCode) {
  // Redis first (returns null fast if Redis circuit breaker is OPEN)
  const cached = await getCachedUrl(shortCode);
  if (cached && cached.urlId && cached.longUrl) {
    if (cached.expiresAt && new Date(cached.expiresAt) < new Date()) {
      await markAndEmitExpired(cached.urlId, shortCode, cached.longUrl, cached.expiresAt);
      return null;
    }
    return { fromCache: true, ...cached };
  }

  // PostgreSQL fallback
  const result = await db.query(
    `SELECT id, long_url, expires_at FROM urls
     WHERE short_code = $1 AND is_active = true`,
    [shortCode]
  );

  if (result.rows.length === 0) return null;

  const row = result.rows[0];
  if (row.expires_at && new Date(row.expires_at) < new Date()) {
    await markAndEmitExpired(row.id, shortCode, row.long_url, row.expires_at);
    return null;
  }

  // Warm the cache (best-effort)
  await setCachedUrl(shortCode, { longUrl: row.long_url, expiresAt: row.expires_at, urlId: row.id });

  return { fromCache: false, longUrl: row.long_url, expiresAt: row.expires_at, urlId: row.id };
}

async function deleteShortUrl(shortCode, rawToken) {
  const result = await db.query(
    `SELECT id, long_url, owner_token_hash FROM urls WHERE short_code = $1 AND is_active = true`,
    [shortCode]
  );

  if (result.rows.length === 0) return { success: false, reason: 'not_found' };

  const row = result.rows[0];
  const valid = await verifyToken(rawToken, row.owner_token_hash);
  if (!valid) return { success: false, reason: 'unauthorized' };

  await db.query(`UPDATE urls SET is_active = false WHERE id = $1`, [row.id]);
  const delRes = await deleteCachedUrl(shortCode);
  if (!delRes?.ok) {
    await deferCacheInvalidation(shortCode);
  }

  await emitWebhookEvent('link.deleted', {
    urlId: row.id,
    shortCode,
    longUrl: row.long_url,
    data: { deletedAt: new Date().toISOString() },
  }).catch((err) => {
    logger.warn('Failed to emit link.deleted webhook', {
      event: 'webhook.deleted_emit_failed',
      urlId: row.id,
      error: err,
    });
  });

  return { success: true };
}

async function updateShortUrl(shortCode, rawToken, updates) {
  const result = await db.query(
    `SELECT id, owner_token_hash, expires_at FROM urls WHERE short_code = $1 AND is_active = true`,
    [shortCode]
  );

  if (result.rows.length === 0) return { success: false, reason: 'not_found' };

  const row = result.rows[0];
  const valid = await verifyToken(rawToken, row.owner_token_hash);
  if (!valid) return { success: false, reason: 'unauthorized' };

  const { longUrl, expiresAt } = updates;
  const nextExpiresAt = expiresAt !== undefined ? expiresAt : row.expires_at;

  const updated = await db.query(
    `UPDATE urls SET long_url = COALESCE($1, long_url), expires_at = $2
     WHERE id = $3 RETURNING id, short_code, long_url, expires_at`,
    [longUrl || null, nextExpiresAt, row.id]
  );

  const delRes = await deleteCachedUrl(shortCode);
  if (!delRes?.ok) {
    await deferCacheInvalidation(shortCode);
  }

  return { success: true, url: updated.rows[0] };
}

module.exports = {
  createShortUrl,
  resolveShortCode,
  deleteShortUrl,
  updateShortUrl,
  sweepExpiredLinks,
};
