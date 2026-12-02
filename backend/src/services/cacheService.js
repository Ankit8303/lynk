const { Redis } = require('@upstash/redis');
const { logger } = require('../utils/logger');
const { redisBreaker } = require('./circuitBreakers');

let redis;

function getRedisClient() {
  if (!redis) {
    redis = Redis.fromEnv();
  }
  return redis;
}

const REDIRECT_TTL = 86400; // 24 hours in seconds

async function getCachedUrl(shortCode) {
  return redisBreaker.execute(
    async () => {
      const client = getRedisClient();
      const value = await client.get(`url:${shortCode}`);
      if (!value) return null;
      return typeof value === 'string' ? JSON.parse(value) : value;
    },
    (err) => {
      logger.warn('Redis cache read bypassed (fallback to PostgreSQL)', {
        event: 'cache.get.fallback',
        shortCode,
        breakerState: redisBreaker.getState(),
        error: err,
      });
      return null;
    }
  );
}

async function setCachedUrl(shortCode, urlData) {
  return redisBreaker.execute(
    async () => {
      const client = getRedisClient();
      await client.set(`url:${shortCode}`, urlData, { ex: REDIRECT_TTL });
      return true;
    },
    (err) => {
      logger.warn('Redis cache write skipped', {
        event: 'cache.set.skipped',
        shortCode,
        breakerState: redisBreaker.getState(),
        error: err,
      });
      return false;
    }
  );
}

async function deleteCachedUrl(shortCode) {
  return redisBreaker.execute(
    async () => {
      const client = getRedisClient();
      await client.del(`url:${shortCode}`);
      return { ok: true };
    },
    (err) => {
      logger.error('Redis cache delete failed', {
        event: 'cache.delete.failed',
        shortCode,
        breakerState: redisBreaker.getState(),
        error: err,
      });
      return { ok: false, error: err };
    }
  );
}

module.exports = { getRedisClient, getCachedUrl, setCachedUrl, deleteCachedUrl };
