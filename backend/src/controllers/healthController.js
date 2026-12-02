const db = require('../db/connection');
const { getRedisClient } = require('../services/cacheService');
const { getAllBreakerSnapshots, postgresBreaker, redisBreaker, externalHttpBreaker } = require('../services/circuitBreakers');
const { getQueueStats } = require('../queues/durableQueue');

const startedAt = Date.now();

async function check(promise, timeoutMs = 5000) {
  const start = Date.now();
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
    });
    const result = await Promise.race([promise, timeout]);
    return { ok: true, latencyMs: Date.now() - start, ...result };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - start, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

async function checkPostgres() {
  return check(
    db.rawQuery('SELECT 1 AS ok').then(() => ({}))
  );
}

async function checkRedis() {
  return check(
    getRedisClient().ping().then(() => ({}))
  );
}

async function checkQueue() {
  return check(getQueueStats());
}

async function health(req, res) {
  const [postgres, redis, queue] = await Promise.all([
    checkPostgres(),
    checkRedis(),
    checkQueue(),
  ]);
  const breakers = getAllBreakerSnapshots();
  const allOk = postgres.ok && redis.ok && breakers.postgres.state !== 'OPEN';

  res.status(allOk ? 200 : 503).json({
    status: allOk ? 'ok' : 'degraded',
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    timestamp: new Date().toISOString(),
    checks: { postgres, redis, queue },
    circuitBreakers: breakers,
  });
}

function getCircuitBreakersStatus(req, res) {
  res.json({ circuitBreakers: getAllBreakerSnapshots() });
}

function resetCircuitBreaker(req, res) {
  const { name } = req.params;
  const map = {
    postgres: postgresBreaker,
    redis: redisBreaker,
    externalHttp: externalHttpBreaker,
    'external-http': externalHttpBreaker,
  };
  const breaker = map[name];
  if (!breaker) {
    return res.status(404).json({ error: `Unknown circuit breaker: ${name}` });
  }
  breaker.reset();
  res.json({ message: `Circuit breaker '${breaker.name}' reset`, breaker: breaker.getSnapshot() });
}

function root(req, res) {
  res.json({
    service: 'Lynk API',
    status: 'ok',
    frontend: process.env.FRONTEND_URL || null,
    endpoints: {
      health: '/health',
      ready: '/health/ready',
      shorten: 'POST /api/shorten',
      analytics: 'GET /api/analytics/:code',
      analyticsStream: 'GET /api/analytics/:code/stream',
      linkHealth: 'GET /api/links/:code/health',
      webhooks: 'GET|POST /api/links/:code/webhooks',
      update: 'PATCH /api/links/:code',
      delete: 'DELETE /api/links/:code',
      dlqList: 'GET /api/admin/dlq',
      dlqRetry: 'POST /api/admin/dlq/:id/retry',
      queueStats: 'GET /api/admin/jobs/stats',
      circuitBreakers: 'GET /api/admin/circuit-breakers',
      redirect: 'GET /:code',
    },
  });
}

// Lightweight liveness probe — used by uptime monitors that just need a 200
function ping(req, res) {
  res.json({ status: 'ok', ts: Date.now() });
}

module.exports = {
  root,
  health,
  ping,
  getCircuitBreakersStatus,
  resetCircuitBreaker,
};
