const crypto = require('crypto');
const db = require('../db/connection');
const { safeHttpRequest, validateExternalUrlSyntax, resolveAndValidateTarget } = require('../utils/ssrfGuard');
const {
  SUPPORTED_WEBHOOK_EVENTS,
  generateWebhookSecret,
  signWebhookPayload,
  buildSignatureHeader,
} = require('../utils/webhookSignature');
const { enqueueJob } = require('../queues/durableQueue');
const { getRequestId } = require('../utils/requestContext');
const { logger } = require('../utils/logger');

const WEBHOOK_TIMEOUT_MS = parseInt(process.env.WEBHOOK_TIMEOUT_MS, 10) || 5000;

function getEncryptionKey() {
  const raw = process.env.WEBHOOK_ENCRYPTION_KEY;
  if (!raw) return null;
  return crypto.createHash('sha256').update(raw).digest();
}

function encryptSecret(secret) {
  const key = getEncryptionKey();
  if (!key) return `plain:${secret}`;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decryptSecret(stored) {
  if (!stored) return '';
  if (stored.startsWith('plain:')) return stored.slice(6);
  if (stored.startsWith('enc:v1:')) {
    const key = getEncryptionKey();
    if (!key) throw new Error('WEBHOOK_ENCRYPTION_KEY is required to decrypt webhook secret');
    const [, , ivHex, tagHex, encHex] = stored.split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const dec = Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]);
    return dec.toString('utf8');
  }
  return stored;
}

function maskSecret(secret) {
  if (!secret || secret.length < 10) return '••••';
  return `${secret.slice(0, 6)}••••${secret.slice(-4)}`;
}

async function validateWebhookConfig({ targetUrl, events, secret, allowPrivateInTest = false }) {
  if (!targetUrl || typeof targetUrl !== 'string') {
    return { error: 'target_url is required' };
  }

  try {
    validateExternalUrlSyntax(targetUrl);
    await resolveAndValidateTarget(targetUrl, { allowPrivateInTest });
  } catch (err) {
    return { error: err.message };
  }

  const normalizedEvents = events === undefined ? [...SUPPORTED_WEBHOOK_EVENTS] : events;
  if (!Array.isArray(normalizedEvents) || normalizedEvents.length === 0) {
    return { error: 'events must be a non-empty array' };
  }

  const invalid = normalizedEvents.filter((e) => !SUPPORTED_WEBHOOK_EVENTS.includes(e));
  if (invalid.length > 0) {
    return { error: `Unsupported webhook event(s): ${invalid.join(', ')}` };
  }

  if (secret !== undefined && (typeof secret !== 'string' || secret.trim().length < 16)) {
    return { error: 'secret must be at least 16 characters' };
  }

  return {
    targetUrl,
    events: [...new Set(normalizedEvents)],
    rawSecret: secret ? secret.trim() : generateWebhookSecret(),
  };
}

async function registerWebhook({ urlId, targetUrl, events, secret, allowPrivateInTest = false }) {
  const validated = await validateWebhookConfig({ targetUrl, events, secret, allowPrivateInTest });
  if (validated.error) {
    const err = new Error(validated.error);
    err.statusCode = 400;
    throw err;
  }

  const storedSecret = encryptSecret(validated.rawSecret);

  const res = await db.query(
    `INSERT INTO webhooks (url_id, target_url, signing_secret, events, is_active)
     VALUES ($1, $2, $3, $4::text[], true)
     RETURNING id, url_id, target_url, events, is_active, created_at, updated_at`,
    [urlId, validated.targetUrl, storedSecret, validated.events]
  );

  const row = res.rows[0];
  return {
    ...row,
    signing_secret: validated.rawSecret,
  };
}

async function listWebhooksForUrl(urlId) {
  const res = await db.query(
    `SELECT id, url_id, target_url, signing_secret, events, is_active, created_at, updated_at
     FROM webhooks
     WHERE url_id = $1
     ORDER BY created_at DESC`,
    [urlId]
  );

  return res.rows.map((r) => {
    let masked = '••••';
    try {
      masked = maskSecret(decryptSecret(r.signing_secret));
    } catch {
      masked = '••••';
    }
    return {
      id: r.id,
      url_id: r.url_id,
      target_url: r.target_url,
      signing_secret_preview: masked,
      events: r.events,
      is_active: r.is_active,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  });
}

async function deleteWebhook(webhookId, urlId) {
  const res = await db.query(
    `DELETE FROM webhooks WHERE id = $1 AND url_id = $2 RETURNING id`,
    [webhookId, urlId]
  );
  return res.rows.length > 0;
}

async function emitWebhookEvent(eventType, {
  urlId,
  shortCode,
  longUrl,
  data = {},
  correlationId = null,
  allowPrivateInTest = false,
  queuePrefix,
} = {}) {
  if (!SUPPORTED_WEBHOOK_EVENTS.includes(eventType)) {
    throw new Error(`Unsupported webhook event: ${eventType}`);
  }

  const hooksRes = await db.query(
    `SELECT id, target_url
     FROM webhooks
     WHERE url_id = $1 AND is_active = true AND $2 = ANY(events)`,
    [urlId, eventType]
  );

  if (hooksRes.rows.length === 0) return [];

  const corrId = correlationId || getRequestId() || null;
  const deliveries = [];

  for (const hook of hooksRes.rows) {
    const eventId = crypto.randomUUID();
    const deliveryId = crypto.randomUUID();
    const eventPayload = {
      id: eventId,
      type: eventType,
      createdAt: new Date().toISOString(),
      data: {
        shortCode,
        longUrl,
        ...data,
      },
    };

    await db.query(
      `INSERT INTO webhook_deliveries (id, event_id, webhook_id, url_id, event_type, payload, status)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'pending')`,
      [deliveryId, eventId, hook.id, urlId, eventType, JSON.stringify(eventPayload)]
    );

    const enqueued = await enqueueJob(
      'webhook.deliver',
      {
        deliveryId,
        webhookId: hook.id,
        urlId,
        shortCode,
        eventType,
        payload: eventPayload,
        allowPrivateInTest,
      },
      {
        eventId,
        correlationId: corrId,
        ...(queuePrefix ? { prefix: queuePrefix } : {}),
      }
    );

    deliveries.push({ deliveryId, eventId, webhookId: hook.id, driver: enqueued.driver });
  }

  return deliveries;
}

async function deliverWebhookJob(job) {
  const { deliveryId, webhookId, eventType, payload, allowPrivateInTest } = job.payload;
  const eventId = job.eventId;

  const [deliveryRes, webhookRes] = await Promise.all([
    db.query(`SELECT * FROM webhook_deliveries WHERE id = $1`, [deliveryId]),
    db.query(`SELECT * FROM webhooks WHERE id = $1`, [webhookId]),
  ]);

  if (deliveryRes.rows.length === 0 || webhookRes.rows.length === 0) {
    return { skipped: true, reason: 'missing_delivery_or_webhook' };
  }

  const delivery = deliveryRes.rows[0];
  const webhook = webhookRes.rows[0];

  if (!webhook.is_active) {
    return { skipped: true, reason: 'webhook_inactive' };
  }

  if (delivery.status === 'delivered') {
    return { skipped: true, reason: 'already_delivered' };
  }

  const secret = decryptSecret(webhook.signing_secret);
  const rawBody = JSON.stringify(payload);
  const timestampSec = Math.floor(Date.now() / 1000);
  const signatureHex = signWebhookPayload(secret, timestampSec, rawBody);
  const signatureHeader = buildSignatureHeader(timestampSec, signatureHex);

  const startedAt = Date.now();
  const attemptNumber = (delivery.attempt_count || 0) + 1;

  try {
    const response = await safeHttpRequest(webhook.target_url, {
      method: 'POST',
      followRedirects: false,
      timeoutMs: WEBHOOK_TIMEOUT_MS,
      allowPrivateInTest: Boolean(allowPrivateInTest),
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(rawBody),
        'User-Agent': 'LynkWebhook/1.0',
        'X-Lynk-Event': eventType,
        'X-Lynk-Event-Id': eventId,
        'X-Lynk-Delivery-Id': deliveryId,
        'X-Lynk-Signature': signatureHeader,
        ...(job.correlationId ? { 'X-Request-Id': job.correlationId } : {}),
      },
      body: rawBody,
    });

    const durationMs = Date.now() - startedAt;
    const responseSnippet = (response.body || '').slice(0, 1024);
    const attemptEntry = {
      attempt: attemptNumber,
      timestamp: new Date().toISOString(),
      statusCode: response.statusCode,
      durationMs,
      error: response.statusCode >= 200 && response.statusCode < 300
        ? null
        : `HTTP ${response.statusCode}`,
    };

    const nextHistory = [...(delivery.attempt_history || []), attemptEntry];

    if (response.statusCode >= 200 && response.statusCode < 300) {
      await db.query(
        `UPDATE webhook_deliveries
         SET status = 'delivered',
             attempt_count = $1,
             last_status_code = $2,
             last_response_body = $3,
             last_error = NULL,
             attempt_history = $4::jsonb,
             next_attempt_at = NULL,
             delivered_at = now(),
             updated_at = now()
         WHERE id = $5`,
        [attemptNumber, response.statusCode, responseSnippet, JSON.stringify(nextHistory), deliveryId]
      );

      logger.info('Webhook delivered successfully', {
        event: 'webhook.delivered',
        deliveryId,
        webhookId,
        eventId,
        eventType,
        statusCode: response.statusCode,
        durationMs,
      });

      return { delivered: true, statusCode: response.statusCode, durationMs };
    }

    const errMsg = `Webhook endpoint responded with HTTP ${response.statusCode}`;
    await db.query(
      `UPDATE webhook_deliveries
       SET status = 'retrying',
           attempt_count = $1,
           last_status_code = $2,
           last_response_body = $3,
           last_error = $4,
           attempt_history = $5::jsonb,
           updated_at = now()
       WHERE id = $6`,
      [attemptNumber, response.statusCode, responseSnippet, errMsg, JSON.stringify(nextHistory), deliveryId]
    );

    throw new Error(errMsg);
  } catch (err) {
    // Network/timeout/SSRF failures (where HTTP update above didn't already run)
    if (!err.message.startsWith('Webhook endpoint responded with HTTP')) {
      const durationMs = Date.now() - startedAt;
      const attemptEntry = {
        attempt: attemptNumber,
        timestamp: new Date().toISOString(),
        statusCode: null,
        durationMs,
        error: err.message,
      };
      const nextHistory = [...(delivery.attempt_history || []), attemptEntry];

      await db.query(
        `UPDATE webhook_deliveries
         SET status = 'retrying',
             attempt_count = $1,
             last_status_code = NULL,
             last_error = $2,
             attempt_history = $3::jsonb,
             updated_at = now()
         WHERE id = $4`,
        [attemptNumber, err.message, JSON.stringify(nextHistory), deliveryId]
      ).catch(() => {});
    }
    throw err;
  }
}

async function markWebhookDeliveryStatus(deliveryId, status, nextAttemptAt = null) {
  if (!deliveryId) return;
  await db.query(
    `UPDATE webhook_deliveries
     SET status = $1, next_attempt_at = $2, updated_at = now()
     WHERE id = $3 AND status <> 'delivered'`,
    [status, nextAttemptAt ? new Date(nextAttemptAt).toISOString() : null, deliveryId]
  ).catch(() => {});
}

async function listDeliveries({ webhookId, urlId, status, limit = 50, offset = 0 }) {
  const hookCheck = await db.query(
    `SELECT id FROM webhooks WHERE id = $1 AND url_id = $2`,
    [webhookId, urlId]
  );
  if (hookCheck.rows.length === 0) return null;

  const params = [webhookId];
  let where = `WHERE webhook_id = $1`;
  if (status) {
    params.push(status);
    where += ` AND status = $${params.length}`;
  }
  params.push(limit, offset);

  const [rowsRes, countRes] = await Promise.all([
    db.query(
      `SELECT id, event_id, webhook_id, event_type, payload, status,
              attempt_count, last_status_code, last_response_body, last_error,
              attempt_history, next_attempt_at, delivered_at, created_at, updated_at
       FROM webhook_deliveries
       ${where}
       ORDER BY created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    ),
    db.query(
      `SELECT COUNT(*) AS total FROM webhook_deliveries ${where}`,
      params.slice(0, params.length - 2)
    ),
  ]);

  return {
    items: rowsRes.rows,
    total: parseInt(countRes.rows[0].total, 10),
    limit,
    offset,
  };
}

async function retryWebhookDelivery({ deliveryId, webhookId, urlId, allowPrivateInTest, queuePrefix }) {
  const found = await db.query(
    `SELECT d.*, w.is_active
     FROM webhook_deliveries d
     JOIN webhooks w ON w.id = d.webhook_id
     WHERE d.id = $1 AND d.webhook_id = $2 AND d.url_id = $3`,
    [deliveryId, webhookId, urlId]
  );

  if (found.rows.length === 0) return { ok: false, status: 404, error: 'Webhook delivery not found' };

  const delivery = found.rows[0];
  if (!delivery.is_active) {
    return { ok: false, status: 400, error: 'Webhook is inactive' };
  }
  if (delivery.status === 'delivered') {
    return { ok: false, status: 400, error: 'Delivery already succeeded' };
  }

  const payload = typeof delivery.payload === 'string'
    ? JSON.parse(delivery.payload)
    : delivery.payload;

  await db.query(
    `UPDATE webhook_deliveries
     SET status = 'pending', next_attempt_at = NULL, updated_at = now()
     WHERE id = $1`,
    [deliveryId]
  );

  await db.query(
    `UPDATE dead_letter_jobs
     SET replayed_at = now(), replay_count = replay_count + 1
     WHERE event_id = $1 AND replayed_at IS NULL`,
    [delivery.event_id]
  ).catch(() => {});

  const enqueued = await enqueueJob(
    'webhook.deliver',
    {
      deliveryId: delivery.id,
      webhookId: delivery.webhook_id,
      urlId: delivery.url_id,
      shortCode: payload?.data?.shortCode,
      eventType: delivery.event_type,
      payload,
      ...(allowPrivateInTest !== undefined ? { allowPrivateInTest } : {}),
    },
    {
      eventId: delivery.event_id,
      correlationId: getRequestId(),
      ...(queuePrefix ? { prefix: queuePrefix } : {}),
    }
  );

  return {
    ok: true,
    deliveryId: delivery.id,
    eventId: delivery.event_id,
    driver: enqueued.driver,
  };
}

module.exports = {
  validateWebhookConfig,
  registerWebhook,
  listWebhooksForUrl,
  deleteWebhook,
  emitWebhookEvent,
  deliverWebhookJob,
  markWebhookDeliveryStatus,
  listDeliveries,
  retryWebhookDelivery,
  encryptSecret,
  decryptSecret,
};
