const db = require('../db/connection');
const { getRedisClient } = require('../services/cacheService');
const {
  DEFAULT_QUEUE_PREFIX,
  getKeys,
  enqueueJob,
  getQueueStats,
} = require('../queues/durableQueue');
const { drainInServerlessIfNeeded } = require('../queues/workerProcessor');
const { logger } = require('../utils/logger');

async function listDlq(req, res, next) {
  try {
    const { job_type: jobType, status = 'unreplayed', limit = '50', offset = '0' } = req.query;
    const parsedLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));
    const parsedOffset = Math.max(0, parseInt(offset, 10) || 0);

    const conditions = [];
    const params = [];

    if (jobType) {
      params.push(jobType);
      conditions.push(`job_type = $${params.length}`);
    }

    if (status === 'unreplayed') {
      conditions.push(`replayed_at IS NULL`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(parsedLimit, parsedOffset);

    const [rowsRes, countRes] = await Promise.all([
      db.query(
        `SELECT id, original_job_id, event_id, job_type, payload, correlation_id,
                attempts, max_attempts, error_message, retry_history,
                failed_at, replayed_at, replay_count
         FROM dead_letter_jobs
         ${whereClause}
         ORDER BY failed_at DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      db.query(
        `SELECT COUNT(*) AS total FROM dead_letter_jobs ${whereClause}`,
        params.slice(0, params.length - 2)
      ),
    ]);

    res.json({
      items: rowsRes.rows,
      total: parseInt(countRes.rows[0].total, 10),
      limit: parsedLimit,
      offset: parsedOffset,
    });
  } catch (err) {
    next(err);
  }
}

async function getDlqJob(req, res, next) {
  try {
    const { id } = req.params;
    const result = await db.query(
      `SELECT * FROM dead_letter_jobs
       WHERE id::text = $1 OR event_id::text = $1
       LIMIT 1`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'DLQ job not found' });
    }

    res.json(result.rows[0]);
  } catch (err) {
    next(err);
  }
}

async function retryDlqJob(req, res, next) {
  try {
    const { id } = req.params;
    const prefix = req.query.prefix || DEFAULT_QUEUE_PREFIX;
    const keys = getKeys(prefix);

    const found = await db.query(
      `SELECT * FROM dead_letter_jobs
       WHERE id::text = $1 OR event_id::text = $1
       LIMIT 1`,
      [id]
    );

    if (found.rows.length === 0) {
      return res.status(404).json({ error: 'DLQ job not found' });
    }

    const dlqRow = found.rows[0];
    const payload = typeof dlqRow.payload === 'string'
      ? JSON.parse(dlqRow.payload)
      : dlqRow.payload;

    // Re-enqueue preserving original eventId so processing remains idempotent
    const enqueued = await enqueueJob(dlqRow.job_type, payload, {
      eventId: dlqRow.event_id,
      correlationId: dlqRow.correlation_id,
      maxAttempts: dlqRow.max_attempts,
      prefix,
    });

    await db.query(
      `UPDATE dead_letter_jobs
       SET replayed_at = now(), replay_count = replay_count + 1
       WHERE id = $1`,
      [dlqRow.id]
    );

    await getRedisClient().hdel(keys.dlq, dlqRow.event_id).catch(() => {});

    await drainInServerlessIfNeeded(req, { driver: enqueued.driver, prefix, maxJobs: 10 });

    logger.info('DLQ job manually replayed', {
      event: 'queue.dlq.replayed',
      dlqId: dlqRow.id,
      eventId: dlqRow.event_id,
      jobType: dlqRow.job_type,
      driver: enqueued.driver,
    });

    res.json({
      message: 'DLQ job re-enqueued for processing',
      dlqId: dlqRow.id,
      eventId: dlqRow.event_id,
      jobType: dlqRow.job_type,
      driver: enqueued.driver,
    });
  } catch (err) {
    next(err);
  }
}

async function getQueueStatsHandler(req, res, next) {
  try {
    const prefix = req.query.prefix || DEFAULT_QUEUE_PREFIX;
    const [redisStats, pgDlqRes, pgJobsRes] = await Promise.all([
      getQueueStats({ prefix }).catch(() => ({
        pending: 0,
        retrying: 0,
        dlqRedis: 0,
        unavailable: true,
      })),
      db.query(`SELECT COUNT(*) AS unreplayed FROM dead_letter_jobs WHERE replayed_at IS NULL`),
      db.query(
        `SELECT status, COUNT(*) AS count
         FROM background_jobs
         GROUP BY status`
      ),
    ]);

    const jobCountsByStatus = pgJobsRes.rows.reduce((acc, r) => {
      acc[r.status] = parseInt(r.count, 10);
      return acc;
    }, {});

    res.json({
      queue: redisStats,
      dlqUnreplayed: parseInt(pgDlqRes.rows[0].unreplayed, 10),
      jobsByStatus: jobCountsByStatus,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listDlq,
  getDlqJob,
  retryDlqJob,
  getQueueStatsHandler,
};
