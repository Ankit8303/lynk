const { Ratelimit } = require('@upstash/ratelimit');
const { getRedisClient } = require('../services/cacheService');
const { redisBreaker } = require('../services/circuitBreakers');
const { getClientIp } = require('../utils/ipUtils');
const { logger } = require('../utils/logger');

function parseWindowMs(windowStr) {
  const match = String(windowStr || '1 m').trim().match(/^(\d+)\s*(ms|s|m|h|d)$/i);
  if (!match) return 60000;
  const n = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  const multipliers = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
  return n * (multipliers[unit] || 60000);
}

function makeFallbackLimiter(prefix, max, windowMs) {
  const store = new Map();
  return function checkFallback(ip) {
    const now = Date.now();
    const key = `${prefix}:${ip}`;
    const entry = store.get(key);
    if (!entry || now > entry.reset) {
      if (store.size > 10000) store.clear();
      store.set(key, { count: 1, reset: now + windowMs });
      return { success: true, limit: max, remaining: max - 1, reset: now + windowMs };
    }
    entry.count++;
    return {
      success: entry.count <= max,
      limit: max,
      remaining: Math.max(0, max - entry.count),
      reset: entry.reset,
    };
  };
}

function makeRateLimiter({ window, max, prefix, message, redisClient }) {
  let limiter;
  const ephemeralCache = process.env.NODE_ENV === 'test' ? false : new Map();
  const checkFallback = makeFallbackLimiter(prefix, max, parseWindowMs(window));

  function getLimiter() {
    if (!limiter) {
      limiter = new Ratelimit({
        redis: redisClient || getRedisClient(),
        limiter: Ratelimit.slidingWindow(max, window),
        prefix,
        ephemeralCache,
        timeout: 2000,
        analytics: true,
      });
    }
    return limiter;
  }

  return async function rateLimitMiddleware(req, res, next) {
    const ip = getClientIp(req);
    const { success, limit, remaining, reset, fallback } = await redisBreaker.execute(
      async () => {
        const resLimit = await getLimiter().limit(ip);
        return { ...resLimit, fallback: false };
      },
      (err) => {
        logger.warn('Rate limiter falling back to per-instance guard (Redis unavailable)', {
          event: 'ratelimit.fallback',
          prefix,
          breakerState: redisBreaker.getState(),
          error: err,
        });
        return { ...checkFallback(ip), fallback: true };
      }
    );

    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, remaining)));
    res.setHeader('X-RateLimit-Reset', String(reset));
    if (fallback) {
      res.setHeader('X-RateLimit-Mode', 'fallback');
    }

    if (!success) {
      const retryAfterSec = Math.max(1, Math.ceil((reset - Date.now()) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      logger.warn('Rate limit exceeded', {
        event: 'ratelimit.exceeded',
        prefix,
        ip,
        limit,
        reset,
        fallback,
      });
      return res.status(429).json({ error: message || 'Too many requests, please try again later.' });
    }
    next();
  };
}

function intEnv(name, fallback) {
  const parsed = parseInt(process.env[name], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const createLimiter = makeRateLimiter({
  window: process.env.RATE_LIMIT_CREATE_WINDOW || '1 m',
  max: intEnv('RATE_LIMIT_CREATE_MAX', 10),
  prefix: 'rl:create',
  message: 'Too many requests, please try again later.',
});

const redirectLimiter = makeRateLimiter({
  window: process.env.RATE_LIMIT_REDIRECT_WINDOW || '1 m',
  max: intEnv('RATE_LIMIT_REDIRECT_MAX', 120),
  prefix: 'rl:redirect',
  message: 'Too many requests.',
});

const analyticsLimiter = makeRateLimiter({
  window: process.env.RATE_LIMIT_ANALYTICS_WINDOW || '1 m',
  max: intEnv('RATE_LIMIT_ANALYTICS_MAX', 30),
  prefix: 'rl:analytics',
  message: 'Too many analytics requests, please try again later.',
});

const mutateLimiter = makeRateLimiter({
  window: process.env.RATE_LIMIT_MUTATE_WINDOW || '15 m',
  max: intEnv('RATE_LIMIT_MUTATE_MAX', 5),
  prefix: 'rl:mutate',
  message: 'Too many edit/delete attempts. Try again later.',
});

const opsMutateLimiter = makeRateLimiter({
  window: process.env.RATE_LIMIT_OPS_WINDOW || '1 m',
  max: intEnv('RATE_LIMIT_OPS_MAX', 30),
  prefix: 'rl:ops',
  message: 'Too many health check or webhook requests, please try again shortly.',
});

module.exports = {
  makeRateLimiter,
  createLimiter,
  redirectLimiter,
  analyticsLimiter,
  mutateLimiter,
  opsMutateLimiter,
};
