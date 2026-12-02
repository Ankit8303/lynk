const { Redis } = require('@upstash/redis');

let redis;

function getRedisClient() {
  if (!redis) {
    redis = Redis.fromEnv();
  }
  return redis;
}

const REDIRECT_TTL = 86400; // 24 hours in seconds

async function getCachedUrl(shortCode) {
  try {
    const client = getRedisClient();
    const value = await client.get(`url:${shortCode}`);
    if (!value) return null;
    return typeof value === 'string' ? JSON.parse(value) : value;
  } catch (err) {
    console.error('Cache get error:', err.message);
    return null;
  }
}

async function setCachedUrl(shortCode, urlData) {
  try {
    const client = getRedisClient();
    await client.set(`url:${shortCode}`, urlData, { ex: REDIRECT_TTL });
  } catch (err) {
    console.error('Cache set error:', err.message);
  }
}

async function deleteCachedUrl(shortCode) {
  try {
    const client = getRedisClient();
    await client.del(`url:${shortCode}`);
  } catch (err) {
    console.error('Cache delete error:', err.message);
  }
}

module.exports = { getRedisClient, getCachedUrl, setCachedUrl, deleteCachedUrl };
