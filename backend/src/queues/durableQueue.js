const crypto = require('crypto');
const { EventEmitter } = require('events');
const { Client: QStashClient } = require('@upstash/qstash');
const db = require('../db/connection');
const { getRedisClient } = require('../services/cacheService');
const { redisBreaker } = require('../services/circuitBreakers');
const { getRequestId } = require('../utils/requestContext');
const { logger } = require('../utils/logger');

const queueEvents = new EventEmitter();
queueEvents.setMaxListeners(50);

const DEFAULT_QUEUE_PREFIX = process.env.QUEUE_PREFIX || 'lynk:q';
const DEFAULT_MAX_ATTEMPTS = parseInt(process.env.QUEUE_MAX_ATTEMPTS, 10) || 5;
const DEFAULT_BASE_DELAY_MS = parseInt(process.env.QUEUE_BASE_DELAY_MS, 10) || 1000;
const DEFAULT_MAX_DELAY_MS = parseInt(process.env.QUEUE_MAX_DELAY_MS, 10) || 60000;

function getKeys(prefix = DEFAULT_QUEUE_PREFIX) {
  return {
    pending: `${prefix}:pending`,
    retry: `${prefix}:retry`,
    dlq: `${prefix}:dlq`,
  };
}

function computeBackoffMs(attempt, baseDelayMs = DEFAULT_BASE_DELAY_MS, maxDelayMs = DEFAULT_MAX_DELAY_MS, { jitter = true } = {}) {
  const safeAttempt = Math.max(1, attempt);
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, safeAttempt - 1));
  if (!jitter) return exp;
  const jitterMs = Math.floor(Math.random() * Math.max(1, Math.floor(exp * 0.2)));
  return exp + jitterMs;
}

function createJobEnvelope(jobType, payload, options = {}) {
  const eventId = options.eventId || payload.eventId || crypto.randomUUID();
  const correlationId = options.correlationId || payload.correlationId || getRequestId() || null;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;

  return {
    id: options.id || crypto.randomUUID(),
    eventId,
    jobType,
    payload: { ...payload, eventId },
    correlationId,
    attempts: options.attempts ?? 0,
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    retryHistory: options.retryHistory || [],
    createdAt: options.createdAt || new Date().toISOString(),
  };
}

function isQStashConfigured() {
  return Boolean(process.env.QSTASH_TOKEN && process.env.QSTASH_WORKER_URL);
}

let qstashClient;
function getQStashClient() {
  if (!qstashClient) {
    qstashClient = new QStashClient({
      token: process.env.QSTASH_TOKEN,
      ...(process.env.QSTASH_URL ? { baseUrl: process.env.QSTASH_URL } : {}),
    });
  }
  return qstashClient;
}

async function enqueueJob(jobType, payload, options = {}) {
  const prefix = options.prefix || DEFAULT_QUEUE_PREFIX;
  const keys = getKeys(prefix);
  const envelope = createJobEnvelope(jobType, payload, options);
  const redis = options.redisClient || getRedisClient();

  // If Upstash QStash is configured and caller doesn't force Redis transport, publish via QStash
  if (options.useQStash !== false && isQStashConfigured()) {
    try {
      const client = getQStashClient();
      const res = await client.publishJSON({
        url: process.env.QSTASH_WORKER_URL,
        body: envelope,
        deduplicationId: envelope.eventId,
        retries: Math.max(0, envelope.maxAttempts - 1),
        headers: envelope.correlationId
          ? { 'X-Request-Id': envelope.correlationId }
          : undefined,
      });

      logger.info('Job published to QStash', {
        event: 'queue.job.enqueued',
        driver: 'qstash',
        jobId: envelope.id,
        eventId: envelope.eventId,
        jobType,
        qstashMessageId: res.messageId,
        correlationId: envelope.correlationId,
      });

      return { driver: 'qstash', messageId: res.messageId, job: envelope };
    } catch (err) {
      logger.error('QStash publish failed, falling back to Upstash Redis queue', {
        event: 'queue.qstash.fallback',
        jobId: envelope.id,
        eventId: envelope.eventId,
        error: err,
      });
    }
  }

  try {
    await redisBreaker.execute(() => redis.rpush(keys.pending, JSON.stringify(envelope)));

    logger.info('Job published to durable Redis queue', {
      event: 'queue.job.enqueued',
      driver: 'redis',
      jobId: envelope.id,
      eventId: envelope.eventId,
      jobType,
      prefix,
      correlationId: envelope.correlationId,
    });

    queueEvents.emit('enqueued', { prefix, jobType, jobId: envelope.id });

    return { driver: 'redis', job: envelope };
  } catch (redisErr) {
    // Fallback to PostgreSQL background_jobs when Redis circuit breaker is OPEN or failing
    await db.query(
      `INSERT INTO background_jobs (id, event_id, job_type, payload, correlation_id, status, max_attempts)
       VALUES ($1, $2, $3, $4::jsonb, $5, 'pending', $6)
       ON CONFLICT (event_id) DO NOTHING`,
      [
        envelope.id,
        envelope.eventId,
        envelope.jobType,
        JSON.stringify(envelope.payload),
        envelope.correlationId,
        envelope.maxAttempts,
      ]
    );

    logger.warn('Redis queue unavailable; persisted job to PostgreSQL outbox fallback', {
      event: 'queue.job.pg_fallback',
      driver: 'postgres-fallback',
      jobId: envelope.id,
      eventId: envelope.eventId,
      jobType,
      breakerState: redisBreaker.getState(),
      error: redisErr,
    });

    queueEvents.emit('enqueued', { prefix, jobType, jobId: envelope.id });

    return { driver: 'postgres-fallback', job: envelope };
  }
}

async function getQueueStats({ prefix = DEFAULT_QUEUE_PREFIX, redisClient } = {}) {
  const keys = getKeys(prefix);
  const redis = redisClient || getRedisClient();
  return redisBreaker.execute(async () => {
    const [pending, retrying, dlqRedis] = await Promise.all([
      redis.llen(keys.pending),
      redis.zcard(keys.retry),
      redis.hlen(keys.dlq),
    ]);
    return { pending, retrying, dlqRedis };
  });
}

module.exports = {
  DEFAULT_QUEUE_PREFIX,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_BASE_DELAY_MS,
  DEFAULT_MAX_DELAY_MS,
  getKeys,
  computeBackoffMs,
  createJobEnvelope,
  isQStashConfigured,
  enqueueJob,
  getQueueStats,
  queueEvents,
};
