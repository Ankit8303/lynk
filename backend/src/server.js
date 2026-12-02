require('dotenv').config();
const app = require('./app');
const { pool } = require('./db/connection');
const { ensureMigrations } = require('./db/migrate');
const { DEFAULT_QUEUE_PREFIX, queueEvents } = require('./queues/durableQueue');
const { drainQueueBatch } = require('./queues/workerProcessor');
const { logger } = require('./utils/logger');

const PORT = process.env.PORT || 3001;
const POLL_INTERVAL_MS = parseInt(process.env.WORKER_POLL_INTERVAL_MS, 10) || 1000;
const BATCH_SIZE = parseInt(process.env.WORKER_BATCH_SIZE, 10) || 25;

let embeddedWorkerTimer = null;
let draining = false;
let drainRequested = false;

async function runDrainCycle() {
  if (draining) {
    drainRequested = true;
    return;
  }
  draining = true;
  try {
    do {
      drainRequested = false;
      const { processed } = await drainQueueBatch({ maxJobs: BATCH_SIZE });
      if (processed >= BATCH_SIZE) {
        drainRequested = true;
      }
    } while (drainRequested);
  } catch (err) {
    logger.warn('Embedded background worker cycle failed', {
      event: 'worker.embedded.error',
      error: err,
    });
  } finally {
    draining = false;
  }
}

function startEmbeddedWorker() {
  if (process.env.DISABLE_EMBEDDED_WORKER === 'true') {
    app.set('embeddedWorkerActive', false);
    return () => {};
  }

  app.set('embeddedWorkerActive', true);
  const onEnqueued = ({ prefix }) => {
    if (prefix === DEFAULT_QUEUE_PREFIX) {
      setImmediate(runDrainCycle);
    }
  };

  queueEvents.on('enqueued', onEnqueued);
  embeddedWorkerTimer = setInterval(runDrainCycle, POLL_INTERVAL_MS);
  // Drain any jobs left pending from a previous run immediately on startup
  setImmediate(runDrainCycle);

  logger.info('Embedded background queue worker enabled', {
    event: 'worker.embedded.started',
    pollIntervalMs: POLL_INTERVAL_MS,
    batchSize: BATCH_SIZE,
  });

  return () => {
    queueEvents.off('enqueued', onEnqueued);
    if (embeddedWorkerTimer) {
      clearInterval(embeddedWorkerTimer);
      embeddedWorkerTimer = null;
    }
  };
}

const server = app.listen(PORT, () => {
  logger.info(`Lynk API running on port ${PORT}`, {
    event: 'server.started',
    port: Number(PORT),
    env: process.env.NODE_ENV || 'development',
  });
});

ensureMigrations({ logger })
  .then((applied) => {
    if (applied.length > 0) {
      logger.info('Applied pending database migrations on startup', {
        event: 'db.migrations.startup',
        applied,
      });
    }
  })
  .catch((err) => {
    logger.warn('Startup migration check failed', {
      event: 'db.migrations.startup_failed',
      error: err,
    });
  });

const stopEmbeddedWorker = startEmbeddedWorker();

function shutdown(signal) {
  logger.info(`Server shutting down (${signal})`, { event: 'server.stopping', signal });
  stopEmbeddedWorker();
  server.close(() => {
    pool.end().catch(() => {}).finally(() => process.exit(0));
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
