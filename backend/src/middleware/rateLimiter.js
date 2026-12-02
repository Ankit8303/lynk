const { Ratelimit } = require('@upstash/ratelimit');
const { getRedisClient } = require('../services/cacheService');
const { getClientIp } = require('../utils/ipUtils');

function makeRateLimiter({ window, max, prefix, message }) {
  let limiter;
  const ephemeralCache = new Map();

  function getLimiter() {
    if (!limiter) {
      limiter = new Ratelimit({
        redis: getRedisClient(),
        limiter: Ratelimit.slidingWindow(max, window),
        prefix,
        ephemeralCache,
        timeout: 2000,
        analytics: true,
      });
    }
    return limiter;
  }

  return async function (req, res, next) {
    try {
      const ip = getClientIp(req);
      const { success, limit, remaining, reset } = await getLimiter().limit(ip);

      res.setHeader('X-RateLimit-Limit', limit);
      res.setHeader('X-RateLimit-Remaining', Math.max(0, remaining));
      res.setHeader('X-RateLimit-Reset', reset);

      if (!success) {
        return res.status(429).json({ error: message || 'Too many requests, please try again later.' });
      }
      next();
    } catch (err) {
      console.error('Rate limiter error:', err.message);
      next();
    }
  };
}

// In-memory rate limiter for high-volume redirect endpoint (zero Redis cost)
const redirectCounts = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of redirectCounts) {
    if (now > entry.resetAt) redirectCounts.delete(key);
  }
}, 5 * 60 * 1000).unref();

function redirectLimiter(req, res, next) {
  const key = getClientIp(req);
  const now = Date.now();
  const windowMs = 60 * 1000;
  const max = 120;

  const entry = redirectCounts.get(key);
  if (!entry || now > entry.resetAt) {
    redirectCounts.set(key, { count: 1, resetAt: now + windowMs });
    res.setHeader('X-RateLimit-Limit', max);
    res.setHeader('X-RateLimit-Remaining', max - 1);
    return next();
  }

  entry.count++;
  res.setHeader('X-RateLimit-Limit', max);
  res.setHeader('X-RateLimit-Remaining', Math.max(0, max - entry.count));

  if (entry.count > max) {
    return res.status(429).json({ error: 'Too many requests.' });
  }
  next();
}

const createLimiter = makeRateLimiter({
  window: '1 m',
  max: 10,
  prefix: 'rl:create',
  message: 'Too many requests, please try again later.',
});

const mutateLimiter = makeRateLimiter({
  window: '15 m',
  max: 5,
  prefix: 'rl:mutate',
  message: 'Too many edit/delete attempts. Try again later.',
});

module.exports = { createLimiter, redirectLimiter, mutateLimiter };
