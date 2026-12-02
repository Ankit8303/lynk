const { CircuitBreaker } = require('../utils/circuitBreaker');

function intEnv(name, fallback) {
  const val = parseInt(process.env[name], 10);
  return Number.isFinite(val) && val > 0 ? val : fallback;
}

const PG_INFRA_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '57P01',
  '57P02',
  '57P03',
  '53300',
]);

function isPostgresInfraError(err) {
  if (!err) return false;
  if (err.isInfraError) return true;
  if (err.code && PG_INFRA_CODES.has(String(err.code))) return true;
  const msg = String(err.message || '').toLowerCase();
  return (
    msg.includes('connection terminated') ||
    msg.includes('timeout') ||
    msg.includes('connect econnrefused') ||
    msg.includes('getaddrinfo') ||
    msg.includes('connection ended') ||
    msg.includes('cannot use a pool after calling end')
  );
}

const postgresBreaker = new CircuitBreaker({
  name: 'postgres',
  failureThreshold: intEnv('CB_POSTGRES_FAILURE_THRESHOLD', 5),
  resetTimeoutMs: intEnv('CB_POSTGRES_RESET_TIMEOUT_MS', 15000),
  halfOpenMaxCalls: intEnv('CB_POSTGRES_HALF_OPEN_CALLS', 2),
  callTimeoutMs: intEnv('CB_POSTGRES_TIMEOUT_MS', 5000),
  isFailure: isPostgresInfraError,
});

const redisBreaker = new CircuitBreaker({
  name: 'redis',
  failureThreshold: intEnv('CB_REDIS_FAILURE_THRESHOLD', 3),
  resetTimeoutMs: intEnv('CB_REDIS_RESET_TIMEOUT_MS', 10000),
  halfOpenMaxCalls: intEnv('CB_REDIS_HALF_OPEN_CALLS', 2),
  callTimeoutMs: intEnv('CB_REDIS_TIMEOUT_MS', 2500),
  isFailure: () => true,
});

const externalHttpBreaker = new CircuitBreaker({
  name: 'external-http',
  failureThreshold: intEnv('CB_HTTP_FAILURE_THRESHOLD', 5),
  resetTimeoutMs: intEnv('CB_HTTP_RESET_TIMEOUT_MS', 30000),
  halfOpenMaxCalls: intEnv('CB_HTTP_HALF_OPEN_CALLS', 2),
  callTimeoutMs: intEnv('CB_HTTP_TIMEOUT_MS', 5000),
  isFailure: (err) => {
    if (!err) return false;
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) return false;
    return true;
  },
});

function getAllBreakerSnapshots() {
  return {
    postgres: postgresBreaker.getSnapshot(),
    redis: redisBreaker.getSnapshot(),
    externalHttp: externalHttpBreaker.getSnapshot(),
  };
}

function resetAllBreakers() {
  postgresBreaker.reset();
  redisBreaker.reset();
  externalHttpBreaker.reset();
}

module.exports = {
  postgresBreaker,
  redisBreaker,
  externalHttpBreaker,
  isPostgresInfraError,
  getAllBreakerSnapshots,
  resetAllBreakers,
};
