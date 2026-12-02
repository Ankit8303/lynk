const db = require('../db/connection');
const { safeHttpRequest, SsrfBlockedError } = require('../utils/ssrfGuard');
const { emitWebhookEvent } = require('./webhookService');
const { logger } = require('../utils/logger');

const DEFAULT_FAILURE_THRESHOLD = parseInt(process.env.HEALTH_FAILURE_THRESHOLD, 10) || 3;
const DEFAULT_TIMEOUT_MS = parseInt(process.env.HEALTH_CHECK_TIMEOUT_MS, 10) || 5000;
const DEFAULT_INTERVAL_MINUTES = parseInt(process.env.HEALTH_CHECK_INTERVAL_MINUTES, 10) || 15;

// Optional listener invoked on 'link.broken' / 'link.health_restored' (wired in Phase 5)
let lifecycleEventListener = null;
function setHealthLifecycleListener(fn) {
  lifecycleEventListener = fn;
}

async function probeTargetUrl(longUrl, { timeoutMs = DEFAULT_TIMEOUT_MS, allowPrivateInTest = false } = {}) {
  const startedAt = Date.now();
  try {
    let response = await safeHttpRequest(longUrl, {
      method: 'HEAD',
      timeoutMs,
      allowPrivateInTest,
      headers: { 'User-Agent': 'LynkHealthMonitor/1.0' },
    });

    if (response.statusCode === 403 || response.statusCode === 405 || response.statusCode === 501) {
      response = await safeHttpRequest(longUrl, {
        method: 'GET',
        timeoutMs,
        allowPrivateInTest,
        headers: { 'User-Agent': 'LynkHealthMonitor/1.0' },
      });
    }

    const responseTimeMs = Date.now() - startedAt;
    const isHealthy = response.statusCode >= 200 && response.statusCode < 400;

    return {
      ok: isHealthy,
      statusCode: response.statusCode,
      responseTimeMs,
      failureReason: isHealthy ? null : `HTTP ${response.statusCode}`,
    };
  } catch (err) {
    const responseTimeMs = Date.now() - startedAt;
    return {
      ok: false,
      statusCode: null,
      responseTimeMs,
      failureReason: err instanceof SsrfBlockedError
        ? `SSRF blocked: ${err.message}`
        : (err.message || 'Request failed'),
    };
  }
}

async function checkUrlHealth(urlRecord, options = {}) {
  const failureThreshold = options.failureThreshold || DEFAULT_FAILURE_THRESHOLD;
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const allowPrivateInTest = Boolean(options.allowPrivateInTest);

  const prevRes = await db.query(
    `SELECT status, consecutive_failures, last_success_at
     FROM link_health
     WHERE url_id = $1`,
    [urlRecord.id]
  );

  const prev = prevRes.rows[0] || {
    status: 'unknown',
    consecutive_failures: 0,
    last_success_at: null,
  };

  const probe = await probeTargetUrl(urlRecord.long_url, { timeoutMs, allowPrivateInTest });
  const nowIso = new Date().toISOString();

  let nextStatus;
  let consecutiveFailures;
  let lastSuccessAt = prev.last_success_at;
  let lastFailureReason = null;

  if (probe.ok) {
    nextStatus = 'healthy';
    consecutiveFailures = 0;
    lastSuccessAt = nowIso;
    lastFailureReason = null;
  } else {
    consecutiveFailures = (prev.consecutive_failures || 0) + 1;
    nextStatus = consecutiveFailures >= failureThreshold ? 'broken' : 'degraded';
    lastFailureReason = probe.failureReason;
  }

  const upsertRes = await db.query(
    `INSERT INTO link_health (
       url_id, monitoring_enabled, status, last_status_code, last_response_time_ms,
       consecutive_failures, last_checked_at, last_success_at, last_failure_reason, updated_at
     )
     VALUES ($1, true, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (url_id) DO UPDATE SET
       status = EXCLUDED.status,
       last_status_code = EXCLUDED.last_status_code,
       last_response_time_ms = EXCLUDED.last_response_time_ms,
       consecutive_failures = EXCLUDED.consecutive_failures,
       last_checked_at = EXCLUDED.last_checked_at,
       last_success_at = COALESCE(EXCLUDED.last_success_at, link_health.last_success_at),
       last_failure_reason = EXCLUDED.last_failure_reason,
       updated_at = now()
     RETURNING *`,
    [
      urlRecord.id,
      nextStatus,
      probe.statusCode,
      probe.responseTimeMs,
      consecutiveFailures,
      nowIso,
      lastSuccessAt,
      lastFailureReason,
    ]
  );

  await db.query(
    `INSERT INTO link_health_checks (url_id, checked_at, status, http_status_code, response_time_ms, failure_reason)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      urlRecord.id,
      nowIso,
      probe.ok ? 'healthy' : 'broken',
      probe.statusCode,
      probe.responseTimeMs,
      probe.failureReason,
    ]
  );

  const healthRow = upsertRes.rows[0];

  if (prev.status !== 'broken' && nextStatus === 'broken') {
    logger.warn('Link detected as broken after consecutive failures', {
      event: 'link.health.broken',
      urlId: urlRecord.id,
      shortCode: urlRecord.short_code,
      consecutiveFailures,
      failureReason: lastFailureReason,
    });
    await emitWebhookEvent('link.broken', {
      urlId: urlRecord.id,
      shortCode: urlRecord.short_code,
      longUrl: urlRecord.long_url,
      allowPrivateInTest,
      data: {
        status: nextStatus,
        statusCode: probe.statusCode,
        consecutiveFailures,
        failureReason: lastFailureReason,
      },
    }).catch((err) => {
      logger.warn('Failed to emit link.broken webhook', { event: 'webhook.broken_emit_failed', error: err });
    });
    if (lifecycleEventListener) {
      await Promise.resolve(lifecycleEventListener('link.broken', { url: urlRecord, health: healthRow })).catch(() => {});
    }
  } else if (prev.status === 'broken' && nextStatus === 'healthy') {
    logger.info('Broken link health restored', {
      event: 'link.health.restored',
      urlId: urlRecord.id,
      shortCode: urlRecord.short_code,
      statusCode: probe.statusCode,
    });
    await emitWebhookEvent('link.health_restored', {
      urlId: urlRecord.id,
      shortCode: urlRecord.short_code,
      longUrl: urlRecord.long_url,
      allowPrivateInTest,
      data: {
        status: nextStatus,
        statusCode: probe.statusCode,
        responseTimeMs: probe.responseTimeMs,
      },
    }).catch((err) => {
      logger.warn('Failed to emit link.health_restored webhook', { event: 'webhook.restored_emit_failed', error: err });
    });
    if (lifecycleEventListener) {
      await Promise.resolve(lifecycleEventListener('link.health_restored', { url: urlRecord, health: healthRow })).catch(() => {});
    }
  }

  return healthRow;
}

async function runScheduledHealthChecks({
  batchSize = 20,
  staleMinutes = DEFAULT_INTERVAL_MINUTES,
  concurrency = 5,
  failureThreshold = DEFAULT_FAILURE_THRESHOLD,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  allowPrivateInTest = false,
} = {}) {
  const dueRes = await db.query(
    `SELECT u.id, u.short_code, u.long_url
     FROM urls u
     LEFT JOIN link_health lh ON lh.url_id = u.id
     WHERE u.is_active = true
       AND (u.expires_at IS NULL OR u.expires_at > now())
       AND COALESCE(lh.monitoring_enabled, true) = true
       AND (lh.last_checked_at IS NULL OR lh.last_checked_at <= now() - ($1 * interval '1 minute'))
     ORDER BY lh.last_checked_at ASC NULLS FIRST
     LIMIT $2`,
    [staleMinutes, batchSize]
  );

  const targets = dueRes.rows;
  const results = [];

  for (let i = 0; i < targets.length; i += concurrency) {
    const chunk = targets.slice(i, i + concurrency);
    const chunkResults = await Promise.all(
      chunk.map((target) =>
        checkUrlHealth(target, { failureThreshold, timeoutMs, allowPrivateInTest })
      )
    );
    results.push(...chunkResults);
  }

  logger.info('Scheduled link health checks completed', {
    event: 'link.health.batch_completed',
    checkedCount: results.length,
  });

  return { checkedCount: results.length, results };
}

async function getLinkHealth(shortCode) {
  const res = await db.query(
    `SELECT u.id, u.short_code, u.long_url,
            COALESCE(lh.monitoring_enabled, true) AS monitoring_enabled,
            COALESCE(lh.status, 'unknown') AS status,
            lh.last_status_code,
            lh.last_response_time_ms,
            COALESCE(lh.consecutive_failures, 0) AS consecutive_failures,
            lh.last_checked_at,
            lh.last_success_at,
            lh.last_failure_reason,
            lh.updated_at
     FROM urls u
     LEFT JOIN link_health lh ON lh.url_id = u.id
     WHERE u.short_code = $1 AND u.is_active = true`,
    [shortCode]
  );

  if (res.rows.length === 0) return null;
  const health = res.rows[0];

  const historyRes = await db.query(
    `SELECT id, checked_at, status, http_status_code, response_time_ms, failure_reason
     FROM link_health_checks
     WHERE url_id = $1
     ORDER BY checked_at DESC
     LIMIT 10`,
    [health.id]
  );

  return {
    shortCode: health.short_code,
    longUrl: health.long_url,
    monitoringEnabled: health.monitoring_enabled,
    status: health.status,
    lastStatusCode: health.last_status_code,
    lastResponseTimeMs: health.last_response_time_ms,
    consecutiveFailures: health.consecutive_failures,
    lastCheckedAt: health.last_checked_at,
    lastSuccessAt: health.last_success_at,
    lastFailureReason: health.last_failure_reason,
    recentChecks: historyRes.rows,
  };
}

async function setMonitoringEnabled(urlId, enabled) {
  const res = await db.query(
    `INSERT INTO link_health (url_id, monitoring_enabled, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (url_id) DO UPDATE SET
       monitoring_enabled = EXCLUDED.monitoring_enabled,
       updated_at = now()
     RETURNING *`,
    [urlId, Boolean(enabled)]
  );
  return res.rows[0];
}

module.exports = {
  probeTargetUrl,
  checkUrlHealth,
  runScheduledHealthChecks,
  getLinkHealth,
  setMonitoringEnabled,
  setHealthLifecycleListener,
  DEFAULT_FAILURE_THRESHOLD,
};
