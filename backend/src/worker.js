require('dotenv').config();
const { drainQueueBatch } = require('./queues/workerProcessor');
const { pool } = require('./db/connection');
const { logger } = require('./utils/logger');

const POLL_INTERVAL_MS = parseInt(process.env.WORKER_POLL_INTERVAL_MS, 10) || 1000;
const BATCH_SIZE = parseInt(process.env.WORKER_BATCH_SIZE, 10) || 25;

let running = true;
let activeCycle = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startWorker() {
  logger.info('Lynk background worker started', {
    event: 'worker.started',
    pollIntervalMs: POLL_INTERVAL_MS,
    batchSize: BATCH_SIZE,
  });

  while (running) {
    try {
      activeCycle = drainQueueBatch({ maxJobs: BATCH_SIZE });
      const { processed } = await activeCycle;
      activeCycle = null;

      // Only sleep when queue is empty so backlogs drain immediately
      if (processed === 0 && running) {
        await sleep(POLL_INTERVAL_MS);
      }
    } catch (err) {
      activeCycle = null;
      logger.error('Worker cycle failed', {
        event: 'worker.cycle.error',
        error: err,
      });
      if (running) await sleep(POLL_INTERVAL_MS);
    }
  }
}

async function shutdown(signal) {
  if (!running) return;
  running = false;
  logger.info(`Worker shutting down (${signal})`, { event: 'worker.stopping', signal });
  if (activeCycle) {
    await activeCycle.catch(() => {});
  }
  await pool.end().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

if (require.main === module) {
  startWorker();
}

module.exports = { startWorker, shutdown };
