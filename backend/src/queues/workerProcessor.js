const db = require('../db/connection');
const { getRedisClient } = require('../services/cacheService');
const { runWithContext } = require('../utils/requestContext');
const { logger } = require('../utils/logger');
const {
  DEFAULT_QUEUE_PREFIX,
  getKeys,
  computeBackoffMs,
} = require('./durableQueue');
const { getJobHandler } = require('./jobHandlers');
const { markWebhookDeliveryStatus } = require('../services/webhookService');

function parseJob(raw) {
  if (!raw) return null;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

async function syncJobAudit(job, status, extra = {}) {
  try {
    await db.query(
      `INSERT INTO background_jobs (
         id, event_id, job_type, payload, correlation_id,
         status, attempts, max_attempts, next_run_at, last_error, retry_history, completed_at, updated_at
       )
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, now())
       ON CONFLICT (event_id) DO UPDATE SET
         status = EXCLUDED.status,
         attempts = EXCLUDED.attempts,
         next_run_at = EXCLUDED.next_run_at,
         last_error = EXCLUDED.last_error,
         retry_history = EXCLUDED.retry_history,
         completed_at = EXCLUDED.completed_at,
         updated_at = now()`,
      [
        job.id,
        job.eventId,
        job.jobType,
        JSON.stringify(job.payload),
        job.correlationId || null,
        status,
        job.attempts,
        job.maxAttempts,
        extra.nextRunAt ? new Date(extra.nextRunAt).toISOString() : new Date().toISOString(),
        extra.lastError || null,
        JSON.stringify(job.retryHistory || []),
        extra.completedAt ? new Date(extra.completedAt).toISOString() : null,
      ]
    );
  } catch (err) {
    logger.warn('Could not sync job audit record to PostgreSQL', {
      event: 'queue.audit_sync.failed',
      jobId: job.id,
      eventId: job.eventId,
      error: err,
    });
  }
}

async function moveToDeadLetterQueue(job, err, { prefix = DEFAULT_QUEUE_PREFIX, redisClient } = {}) {
  const keys = getKeys(prefix);
  const redis = redisClient || getRedisClient();
  const failedAt = new Date().toISOString();

  const dlqEntry = {
    originalJobId: job.id,
    eventId: job.eventId,
    jobType: job.jobType,
    payload: job.payload,
    correlationId: job.correlationId || null,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    errorMessage: err?.message || 'Unknown error',
    errorStack: err?.stack || null,
    retryHistory: job.retryHistory || [],
    failedAt,
  };

  // Persist in Redis DLQ hash first (survives even if PostgreSQL is down)
  try {
    await redis.hset(keys.dlq, { [job.eventId]: JSON.stringify(dlqEntry) });
  } catch (redisErr) {
    logger.warn('Could not persist DLQ entry to Redis hash', {
      event: 'queue.dlq.redis_persist_failed',
      jobId: job.id,
      eventId: job.eventId,
      error: redisErr,
    });
  }

  // Persist in PostgreSQL dead_letter_jobs
  try {
    await db.query(
      `INSERT INTO dead_letter_jobs (
         original_job_id, event_id, job_type, payload, correlation_id,
         attempts, max_attempts, error_message, error_stack, retry_history, failed_at
       )
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
      [
        dlqEntry.originalJobId,
        dlqEntry.eventId,
        dlqEntry.jobType,
        JSON.stringify(dlqEntry.payload),
        dlqEntry.correlationId,
        dlqEntry.attempts,
        dlqEntry.maxAttempts,
        dlqEntry.errorMessage,
        dlqEntry.errorStack,
        JSON.stringify(dlqEntry.retryHistory),
        dlqEntry.failedAt,
      ]
    );
    await syncJobAudit(job, 'dlq', { lastError: dlqEntry.errorMessage });
    if (job.jobType === 'webhook.deliver' && job.payload?.deliveryId) {
      await markWebhookDeliveryStatus(job.payload.deliveryId, 'dlq', null);
    }
  } catch (dbErr) {
    logger.error('Failed to persist DLQ entry to PostgreSQL (retained in Redis DLQ)', {
      event: 'queue.dlq.pg_persist_failed',
      jobId: job.id,
      eventId: job.eventId,
      error: dbErr,
    });
  }

  logger.error('Job exhausted retries and moved to DLQ', {
    event: 'queue.job.moved_to_dlq',
    jobId: job.id,
    eventId: job.eventId,
    jobType: job.jobType,
    attempts: job.attempts,
    error: err,
    correlationId: job.correlationId,
  });

  return dlqEntry;
}

async function processJob(job, options = {}) {
  const prefix = options.prefix || DEFAULT_QUEUE_PREFIX;
  const keys = getKeys(prefix);
  const redis = options.redisClient || getRedisClient();
  const customHandlers = options.handlers;

  const handler =
    (customHandlers && customHandlers.get(job.jobType)) ||
    getJobHandler(job.jobType);

  return runWithContext({ requestId: job.correlationId || null }, async () => {
    try {
      if (!handler) {
        throw new Error(`No handler registered for jobType: ${job.jobType}`);
      }

      const result = await handler(job);
      const completedJob = { ...job, attempts: job.attempts + 1 };
      await syncJobAudit(completedJob, 'completed', { completedAt: Date.now() });

      logger.info('Background job completed', {
        event: 'queue.job.completed',
        jobId: job.id,
        eventId: job.eventId,
        jobType: job.jobType,
        attempts: completedJob.attempts,
        correlationId: job.correlationId,
      });

      return { status: 'completed', job: completedJob, result };
    } catch (err) {
      const nextAttempt = job.attempts + 1;
      const nowIso = new Date().toISOString();
      const updatedJob = {
        ...job,
        attempts: nextAttempt,
      };

      if (nextAttempt >= job.maxAttempts) {
        updatedJob.retryHistory = [
          ...(job.retryHistory || []),
          { attempt: nextAttempt, timestamp: nowIso, error: err.message, nextRunAt: null },
        ];
        const dlqEntry = await moveToDeadLetterQueue(updatedJob, err, { prefix, redisClient: redis });
        return { status: 'dlq', job: updatedJob, dlqEntry, error: err.message };
      }

      const delayMs = computeBackoffMs(nextAttempt, job.baseDelayMs, job.maxDelayMs, {
        jitter: options.jitter !== false,
      });
      const nextRunAtMs = Date.now() + delayMs;
      const nextRunAtIso = new Date(nextRunAtMs).toISOString();

      updatedJob.retryHistory = [
        ...(job.retryHistory || []),
        { attempt: nextAttempt, timestamp: nowIso, error: err.message, delayMs, nextRunAt: nextRunAtIso },
      ];

      try {
        await redis.zadd(keys.retry, {
          score: nextRunAtMs,
          member: JSON.stringify(updatedJob),
        });
      } catch (redisRetryErr) {
        logger.warn('Could not schedule retry in Redis sorted set; relying on PostgreSQL audit schedule', {
          event: 'queue.retry.redis_unavailable',
          jobId: job.id,
          eventId: job.eventId,
          error: redisRetryErr,
        });
      }

      await syncJobAudit(updatedJob, 'retrying', {
        nextRunAt: nextRunAtMs,
        lastError: err.message,
      });
      if (updatedJob.jobType === 'webhook.deliver' && updatedJob.payload?.deliveryId) {
        await markWebhookDeliveryStatus(updatedJob.payload.deliveryId, 'retrying', nextRunAtMs);
      }

      logger.warn('Background job failed; scheduled retry with exponential backoff', {
        event: 'queue.job.retry_scheduled',
        jobId: job.id,
        eventId: job.eventId,
        jobType: job.jobType,
        attempt: nextAttempt,
        maxAttempts: job.maxAttempts,
        delayMs,
        nextRunAt: nextRunAtIso,
        error: err,
        correlationId: job.correlationId,
      });

      return { status: 'retrying', job: updatedJob, delayMs, nextRunAt: nextRunAtIso, error: err.message };
    }
  });
}

async function promoteDueRetries({ prefix = DEFAULT_QUEUE_PREFIX, redisClient, batchSize = 20, nowMs = Date.now() } = {}) {
  const keys = getKeys(prefix);
  const redis = redisClient || getRedisClient();

  const dueMembers = await redis.zrange(keys.retry, 0, nowMs, {
    byScore: true,
    offset: 0,
    count: batchSize,
  });

  let promoted = 0;
  for (const member of dueMembers || []) {
    const rawMember = typeof member === 'string' ? member : JSON.stringify(member);
    const removed = await redis.zrem(keys.retry, rawMember);
    if (removed === 1) {
      await redis.rpush(keys.pending, rawMember);
      promoted++;
    }
  }
  return promoted;
}

async function processNextJob(options = {}) {
  const prefix = options.prefix || DEFAULT_QUEUE_PREFIX;
  const keys = getKeys(prefix);
  const redis = options.redisClient || getRedisClient();

  const raw = await redis.lpop(keys.pending);
  if (!raw) return null;

  const job = parseJob(raw);
  return processJob(job, options);
}

async function drainPgFallbackJobs(options = {}) {
  const maxJobs = options.maxJobs || 25;
  const results = [];

  let rows = [];
  try {
    const claimed = await db.withClient(async (client) => {
      await client.query('BEGIN');
      try {
        const res = await client.query(
          `SELECT id, event_id, job_type, payload, correlation_id, attempts, max_attempts, retry_history, created_at
           FROM background_jobs
           WHERE status = 'pending' OR (status = 'retrying' AND next_run_at <= now())
           ORDER BY created_at ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED`,
          [maxJobs]
        );
        if (res.rows.length > 0) {
          const ids = res.rows.map((r) => r.id);
          await client.query(
            `UPDATE background_jobs SET status = 'processing', updated_at = now() WHERE id = ANY($1::uuid[])`,
            [ids]
          );
        }
        await client.query('COMMIT');
        return res.rows;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    });
    rows = claimed;
  } catch (err) {
    logger.warn('Skipping PostgreSQL fallback job drain', {
      event: 'queue.pg_fallback.drain_skipped',
      error: err,
    });
    return results;
  }

  for (const row of rows) {
    const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
    const job = {
      id: row.id,
      eventId: row.event_id,
      jobType: row.job_type,
      payload,
      correlationId: row.correlation_id,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      baseDelayMs: 1000,
      maxDelayMs: 60000,
      retryHistory: row.retry_history || [],
      createdAt: row.created_at,
    };
    const outcome = await processJob(job, options);
    results.push(outcome);
  }

  return results;
}

async function drainQueueBatch({
  prefix = DEFAULT_QUEUE_PREFIX,
  redisClient,
  maxJobs = 25,
  handlers,
  jitter = true,
  includePgFallback = true,
} = {}) {
  let promoted = 0;
  const results = [];

  try {
    promoted = await promoteDueRetries({ prefix, redisClient, batchSize: maxJobs });

    for (let i = 0; i < maxJobs; i++) {
      const outcome = await processNextJob({ prefix, redisClient, handlers, jitter });
      if (!outcome) break;
      results.push(outcome);
    }
  } catch (redisErr) {
    logger.warn('Redis queue drain failed; continuing to PostgreSQL fallback outbox', {
      event: 'queue.redis.drain_failed',
      prefix,
      error: redisErr,
    });
  }

  if (includePgFallback && prefix === DEFAULT_QUEUE_PREFIX && results.length < maxJobs) {
    const pgResults = await drainPgFallbackJobs({
      prefix,
      redisClient,
      maxJobs: maxJobs - results.length,
      handlers,
      jitter,
    });
    results.push(...pgResults);
  }

  return { promoted, processed: results.length, results };
}

/**
 * In serverless runtimes (e.g. Vercel) without QStash, there is no long-lived
 * embedded worker. Drain the queue via waitUntil when available, or a bounded
 * inline drain so events are not stranded until a daily cron runs.
 */
async function drainInServerlessIfNeeded(req, { driver, maxJobs = 10, timeoutMs = 1500, prefix, redisClient } = {}) {
  if (process.env.NODE_ENV === 'test') return null;
  const isServerless = Boolean(req?.app?.get('serverless') || process.env.VERCEL);
  if (!isServerless || driver === 'qstash') return null;

  const drainPromise = drainQueueBatch({
    ...(prefix ? { prefix } : {}),
    ...(redisClient ? { redisClient } : {}),
    maxJobs,
  }).catch((err) => {
    logger.warn('Serverless queue drain failed', {
      event: 'queue.serverless.drain_failed',
      error: err,
    });
    return null;
  });

  const vercelCtx = globalThis[Symbol.for('@vercel/request-context')]?.get?.();
  if (vercelCtx && typeof vercelCtx.waitUntil === 'function') {
    vercelCtx.waitUntil(drainPromise);
    return null;
  }

  let timer;
  try {
    return await Promise.race([
      drainPromise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  processJob,
  processNextJob,
  promoteDueRetries,
  drainQueueBatch,
  drainInServerlessIfNeeded,
  moveToDeadLetterQueue,
};
