const db = require('../db/connection');
const { getRedisClient } = require('../services/cacheService');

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
    db.query('SELECT 1 AS ok').then(() => ({}))
  );
}

async function checkRedis() {
  return check(
    getRedisClient().ping().then(() => ({}))
  );
}

async function health(req, res) {
  const [postgres, redis] = await Promise.all([checkPostgres(), checkRedis()]);
  const allOk = postgres.ok && redis.ok;

  res.status(allOk ? 200 : 503).json({
    status: allOk ? 'ok' : 'degraded',
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    timestamp: new Date().toISOString(),
    checks: { postgres, redis },
  });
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
      update: 'PATCH /api/links/:code',
      delete: 'DELETE /api/links/:code',
      redirect: 'GET /:code',
    },
  });
}

// Lightweight liveness probe — used by uptime monitors that just need a 200
function ping(req, res) {
  res.json({ status: 'ok', ts: Date.now() });
}

module.exports = { root, health, ping };
