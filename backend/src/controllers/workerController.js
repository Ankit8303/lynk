const { Receiver } = require('@upstash/qstash');
const { processJob, drainQueueBatch } = require('../queues/workerProcessor');
const { DEFAULT_QUEUE_PREFIX } = require('../queues/durableQueue');
const { logger } = require('../utils/logger');

let receiver;
function getQStashReceiver() {
  if (!receiver && process.env.QSTASH_CURRENT_SIGNING_KEY) {
    receiver = new Receiver({
      currentSigningKey: process.env.QSTASH_CURRENT_SIGNING_KEY,
      nextSigningKey: process.env.QSTASH_NEXT_SIGNING_KEY || process.env.QSTASH_CURRENT_SIGNING_KEY,
    });
  }
  return receiver;
}

async function processQStashJob(req, res, next) {
  try {
    const qstashReceiver = getQStashReceiver();
    if (qstashReceiver) {
      const signature = req.headers['upstash-signature'];
      if (!signature) {
        return res.status(401).json({ error: 'Missing Upstash-Signature header' });
      }
      const isValid = await qstashReceiver.verify({
        signature,
        body: typeof req.body === 'string' ? req.body : JSON.stringify(req.body),
      });
      if (!isValid) {
        return res.status(401).json({ error: 'Invalid QStash signature' });
      }
    } else if (process.env.NODE_ENV === 'production') {
      return res.status(503).json({ error: 'QStash signing keys not configured' });
    }

    const job = req.body;
    if (!job || !job.jobType || !job.eventId) {
      return res.status(400).json({ error: 'Invalid job payload' });
    }

    const outcome = await processJob(job);
    if (outcome.status === 'retrying') {
      // Returning 500 tells QStash to schedule its managed exponential retry
      return res.status(500).json({ status: 'retrying', error: outcome.error });
    }

    res.json(outcome);
  } catch (err) {
    logger.error('QStash worker error', { event: 'worker.qstash.error', error: err });
    next(err);
  }
}

async function processBatchHandler(req, res, next) {
  try {
    const prefix = req.query.prefix || DEFAULT_QUEUE_PREFIX;
    const maxJobs = Math.min(100, Math.max(1, parseInt(req.query.maxJobs, 10) || 25));
    const summary = await drainQueueBatch({ prefix, maxJobs });
    res.json(summary);
  } catch (err) {
    next(err);
  }
}

module.exports = { processQStashJob, processBatchHandler };
