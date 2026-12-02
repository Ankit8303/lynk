const { EventEmitter } = require('events');
const { getRedisClient } = require('./cacheService');
const { redisBreaker } = require('./circuitBreakers');
const { logger } = require('../utils/logger');

const analyticsEmitter = new EventEmitter();
analyticsEmitter.setMaxListeners(200);

const VERSION_TTL_SEC = 86400;

function versionKey(urlId) {
  return `analytics:ver:${urlId}`;
}

async function notifyAnalyticsUpdate(urlId) {
  let version = null;
  try {
    version = await redisBreaker.execute(async () => {
      const redis = getRedisClient();
      const nextVer = await redis.incr(versionKey(urlId));
      await redis.expire(versionKey(urlId), VERSION_TTL_SEC);
      return nextVer;
    });
  } catch (err) {
    logger.warn('Failed to increment Redis analytics version', {
      event: 'analytics.version.incr_failed',
      urlId,
      error: err,
    });
  }

  analyticsEmitter.emit('update', { urlId, version, at: Date.now() });
  return version;
}

async function getAnalyticsVersion(urlId) {
  try {
    const val = await redisBreaker.execute(() => getRedisClient().get(versionKey(urlId)));
    return val ? parseInt(val, 10) : 0;
  } catch {
    return 0;
  }
}

module.exports = {
  analyticsEmitter,
  notifyAnalyticsUpdate,
  getAnalyticsVersion,
};
