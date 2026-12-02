const { verifyLinkOwnership } = require('../utils/linkAuth');
const { sweepExpiredLinks } = require('../services/urlService');
const { isQStashConfigured } = require('../queues/durableQueue');
const { drainInServerlessIfNeeded } = require('../queues/workerProcessor');
const {
  getLinkHealth,
  checkUrlHealth,
  setMonitoringEnabled,
  runScheduledHealthChecks,
} = require('../services/healthCheckService');

async function getHealth(req, res, next) {
  try {
    const auth = await verifyLinkOwnership(req.params.code, req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    const health = await getLinkHealth(req.params.code);
    if (!health) return res.status(404).json({ error: 'Link not found' });

    res.json(health);
  } catch (err) {
    next(err);
  }
}

async function triggerHealthCheck(req, res, next) {
  try {
    const auth = await verifyLinkOwnership(req.params.code, req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    await checkUrlHealth(auth.link);
    await drainInServerlessIfNeeded(req, {
      driver: isQStashConfigured() ? 'qstash' : 'redis',
      maxJobs: 10,
    });
    const health = await getLinkHealth(req.params.code);
    res.json(health);
  } catch (err) {
    next(err);
  }
}

async function updateHealthMonitoring(req, res, next) {
  try {
    const auth = await verifyLinkOwnership(req.params.code, req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    const { monitoring_enabled: enabled } = req.body;
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'monitoring_enabled must be a boolean' });
    }

    await setMonitoringEnabled(auth.link.id, enabled);
    const health = await getLinkHealth(req.params.code);
    res.json(health);
  } catch (err) {
    next(err);
  }
}

async function runScheduledChecksHandler(req, res, next) {
  try {
    const batchSize = Math.min(50, Math.max(1, parseInt(req.query.batchSize, 10) || 20));
    const staleMinutes = Math.max(0, parseInt(req.query.staleMinutes, 10) || 15);
    const [summary, expiredCount] = await Promise.all([
      runScheduledHealthChecks({ batchSize, staleMinutes }),
      sweepExpiredLinks(batchSize),
    ]);
    await drainInServerlessIfNeeded(req, {
      driver: isQStashConfigured() ? 'qstash' : 'redis',
      maxJobs: 25,
    });
    res.json({
      checkedCount: summary.checkedCount,
      expiredNotifiedCount: expiredCount,
      results: summary.results.map((r) => ({
        url_id: r.url_id,
        status: r.status,
        last_status_code: r.last_status_code,
        last_response_time_ms: r.last_response_time_ms,
        consecutive_failures: r.consecutive_failures,
        last_failure_reason: r.last_failure_reason,
      })),
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getHealth,
  triggerHealthCheck,
  updateHealthMonitoring,
  runScheduledChecksHandler,
};
