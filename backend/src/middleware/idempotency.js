const crypto = require('crypto');
const db = require('../db/connection');
const { logger } = require('../utils/logger');

const STALE_LOCK_SECONDS = 30;
const POLL_INTERVAL_MS = 60;
const MAX_WAIT_MS = 4000;

function canonicalize(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) {
      sorted[key] = canonicalize(value[key]);
    }
  }
  return sorted;
}

function hashRequestBody(body) {
  const canonical = JSON.stringify(canonicalize(body || {}));
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireOrReadKey(client, { key, method, path, requestHash }) {
  await client.query('BEGIN');
  try {
    // Purge expired or stale in-progress entries so retries can proceed cleanly
    await client.query(
      `DELETE FROM idempotency_keys
       WHERE idempotency_key = $1 AND method = $2 AND path = $3
         AND (
           expires_at <= now()
           OR (status = 'in_progress' AND locked_at < now() - ($4 * interval '1 second'))
           OR status = 'failed'
         )`,
      [key, method, path, STALE_LOCK_SECONDS]
    );

    const inserted = await client.query(
      `INSERT INTO idempotency_keys (idempotency_key, method, path, request_hash, status)
       VALUES ($1, $2, $3, $4, 'in_progress')
       ON CONFLICT (idempotency_key, method, path) DO NOTHING
       RETURNING *`,
      [key, method, path, requestHash]
    );

    if (inserted.rows.length > 0) {
      await client.query('COMMIT');
      return { acquired: true, row: inserted.rows[0] };
    }

    const existing = await client.query(
      `SELECT * FROM idempotency_keys
       WHERE idempotency_key = $1 AND method = $2 AND path = $3`,
      [key, method, path]
    );
    await client.query('COMMIT');
    return { acquired: false, row: existing.rows[0] || null };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

async function completeKey({ key, method, path, statusCode, body }) {
  if (statusCode >= 500) {
    // Allow retries after transient server errors
    await db.query(
      `DELETE FROM idempotency_keys
       WHERE idempotency_key = $1 AND method = $2 AND path = $3`,
      [key, method, path]
    );
    return;
  }

  await db.query(
    `UPDATE idempotency_keys
     SET status = 'completed',
         response_status = $1,
         response_body = $2::jsonb
     WHERE idempotency_key = $3 AND method = $4 AND path = $5`,
    [statusCode, JSON.stringify(body), key, method, path]
  );
}

async function deleteInProgressKey({ key, method, path }) {
  try {
    await db.query(
      `DELETE FROM idempotency_keys
       WHERE idempotency_key = $1 AND method = $2 AND path = $3 AND status = 'in_progress'`,
      [key, method, path]
    );
  } catch (err) {
    logger.warn('Failed to release in-progress idempotency key', {
      event: 'idempotency.release_failed',
      error: err,
    });
  }
}

function idempotencyMiddleware(req, res, next) {
  const rawKey = req.get('Idempotency-Key');
  if (rawKey === undefined) return next();

  const key = rawKey.trim();
  if (!key || key.length > 255) {
    return res.status(400).json({ error: 'Invalid Idempotency-Key header' });
  }

  const method = req.method.toUpperCase();
  const path = req.baseUrl ? `${req.baseUrl}${req.path}` : req.path;
  const requestHash = hashRequestBody(req.body);

  (async () => {
    const result = await db.withClient((client) =>
      acquireOrReadKey(client, { key, method, path, requestHash })
    );

    if (!result.acquired) {
      let existing = result.row;
      const deadline = Date.now() + MAX_WAIT_MS;

      while (existing && existing.status === 'in_progress' && Date.now() < deadline) {
        if (existing.request_hash !== requestHash) {
          return res.status(422).json({
            error: 'Idempotency-Key already used with a different request payload',
          });
        }
        await sleep(POLL_INTERVAL_MS);
        const pollRes = await db.query(
          `SELECT * FROM idempotency_keys
           WHERE idempotency_key = $1 AND method = $2 AND path = $3`,
          [key, method, path]
        );
        existing = pollRes.rows[0] || null;
      }

      if (!existing) {
        // The first request failed transiently and removed the key; client can retry
        return res.status(409).json({
          error: 'Previous request with this Idempotency-Key failed; please retry',
        });
      }

      if (existing.request_hash !== requestHash) {
        return res.status(422).json({
          error: 'Idempotency-Key already used with a different request payload',
        });
      }

      if (existing.status === 'in_progress') {
        res.setHeader('Retry-After', '1');
        return res.status(409).json({
          error: 'Request with this Idempotency-Key is currently in progress',
        });
      }

      res.setHeader('Idempotency-Replayed', 'true');
      return res.status(existing.response_status).json(existing.response_body);
    }

    // Acquired: wrap res.json so we persist the response before sending to the client
    const originalJson = res.json.bind(res);
    let persisted = false;

    res.json = function interceptedJson(body) {
      if (persisted) return originalJson(body);
      persisted = true;

      const statusCode = res.statusCode || 200;
      completeKey({ key, method, path, statusCode, body })
        .catch((err) => {
          logger.error('Failed to persist idempotency response', {
            event: 'idempotency.persist_failed',
            error: err,
          });
        })
        .finally(() => {
          originalJson(body);
        });
      return res;
    };

    res.on('close', () => {
      if (!persisted && !res.writableEnded) {
        deleteInProgressKey({ key, method, path });
      }
    });

    next();
  })().catch((err) => next(err));
}

module.exports = {
  idempotencyMiddleware,
  hashRequestBody,
  canonicalize,
};
