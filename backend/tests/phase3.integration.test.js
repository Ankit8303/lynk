import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
require('dotenv').config();

const app = require('../src/app');
const db = require('../src/db/connection');
const { runMigrations } = require('../src/db/migrate');
const { getRedisClient, deleteCachedUrl } = require('../src/services/cacheService');
const {
  postgresBreaker,
  redisBreaker,
  resetAllBreakers,
} = require('../src/services/circuitBreakers');
const { drainQueueBatch } = require('../src/queues/workerProcessor');

const createdShortCodes = [];
const origAdminKey = process.env.ADMIN_API_KEY;

function uniqueIp() {
  return `192.0.2.${Math.floor(Math.random() * 200) + 10}`;
}

describe('Phase 3 Integration Tests — Circuit Breakers & Safe Fallbacks', () => {
  beforeAll(async () => {
    process.env.ADMIN_API_KEY = process.env.ADMIN_API_KEY || 'test-admin-secret-phase3';
    await runMigrations({ logger: { info: () => {} } });
    resetAllBreakers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetAllBreakers();
  });

  afterAll(async () => {
    for (const code of createdShortCodes) {
      await db.query('DELETE FROM urls WHERE short_code = $1', [code]).catch(() => {});
      await deleteCachedUrl(code).catch(() => {});
    }
    if (origAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = origAdminKey;
  });

  it('trips Redis circuit breaker on Redis failure, falls back to PostgreSQL for redirects & outbox, then recovers', async () => {
    const createRes = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', uniqueIp())
      .send({ long_url: 'https://example.com/redis-fallback-target' });

    expect(createRes.status).toBe(201);
    const { short_code: code, owner_token: ownerToken } = createRes.body;
    createdShortCodes.push(code);

    const redisClient = getRedisClient();
    const requestSpy = vi
      .spyOn(redisClient.client, 'request')
      .mockRejectedValue(new Error('Redis connection refused'));

    // Trigger failures until redisBreaker opens (threshold = 3)
    const r1 = await request(app).get(`/${code}`).set('X-Forwarded-For', uniqueIp());
    expect(r1.status).toBe(302);
    expect(r1.headers.location).toBe('https://example.com/redis-fallback-target');
    expect(redisBreaker.getState()).toBe('OPEN');

    // Subsequent redirect while Redis breaker is OPEN does NOT call Redis transport and still redirects accurately via PostgreSQL
    const callsAtOpen = requestSpy.mock.calls.length;

    const r2 = await request(app).get(`/${code}`).set('X-Forwarded-For', uniqueIp());
    expect(r2.status).toBe(302);
    expect(r2.headers.location).toBe('https://example.com/redis-fallback-target');
    expect(r2.headers['x-ratelimit-mode']).toBe('fallback');
    expect(requestSpy.mock.calls.length).toBe(callsAtOpen);

    // Restore Redis health and transition OPEN -> HALF-OPEN -> CLOSED
    requestSpy.mockRestore();

    redisBreaker.openedAt = Date.now() - redisBreaker.resetTimeoutMs - 10;
    expect(redisBreaker.getState()).toBe('HALF-OPEN');

    // Two healthy requests close the circuit again (halfOpenMaxCalls = 2)
    const recover1 = await request(app).get(`/${code}`).set('X-Forwarded-For', uniqueIp());
    expect(recover1.status).toBe(302);

    // Drain any PostgreSQL-fallback click events saved while Redis was down
    await drainQueueBatch({ maxJobs: 20 });

    const analyticsRes = await request(app)
      .get(`/api/analytics/${code}`)
      .set('X-Forwarded-For', uniqueIp())
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(analyticsRes.status).toBe(200);
    expect(analyticsRes.body.totalClicks).toBeGreaterThanOrEqual(2);
    expect(redisBreaker.getState()).toBe('CLOSED');
  });

  it('trips PostgreSQL circuit breaker on DB outage, keeps cached redirects working, fast-fails uncached/writes with 503, and recovers', async () => {
    // 1. Create and cache a link while healthy
    const createRes = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', uniqueIp())
      .send({ long_url: 'https://example.com/pg-outage-cached' });

    expect(createRes.status).toBe(201);
    const cachedCode = createRes.body.short_code;
    createdShortCodes.push(cachedCode);

    // 2. Simulate PostgreSQL outages (ECONNREFUSED) until postgresBreaker opens (threshold = 5)
    const connErr = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
    const poolSpy = vi.spyOn(db.pool, 'query').mockRejectedValue(connErr);

    for (let i = 0; i < postgresBreaker.failureThreshold; i++) {
      const failRes = await request(app)
        .post('/api/shorten')
        .set('X-Forwarded-For', uniqueIp())
        .send({ long_url: 'https://example.com/pg-down' });
      expect(failRes.status).toBe(500);
    }

    expect(postgresBreaker.getState()).toBe('OPEN');

    // 3. Cached redirect STILL serves 302 from Redis without calling PostgreSQL
    const callsAtOpen = poolSpy.mock.calls.length;
    const cachedRedirect = await request(app)
      .get(`/${cachedCode}`)
      .set('X-Forwarded-For', uniqueIp());
    expect(cachedRedirect.status).toBe(302);
    expect(cachedRedirect.headers.location).toBe('https://example.com/pg-outage-cached');
    expect(poolSpy.mock.calls.length).toBe(callsAtOpen);

    // 4. Uncached redirect & write fast-fail with 503 + Retry-After (never returning wrong redirect or 404)
    const uncachedRedirect = await request(app)
      .get(`/uncached-${crypto.randomUUID().slice(0, 6)}`)
      .set('X-Forwarded-For', uniqueIp());
    expect(uncachedRedirect.status).toBe(503);
    expect(uncachedRedirect.body.dependency).toBe('postgres');
    expect(Number(uncachedRedirect.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(poolSpy.mock.calls.length).toBe(callsAtOpen);

    const writeBlocked = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', uniqueIp())
      .send({ long_url: 'https://example.com/should-503' });
    expect(writeBlocked.status).toBe(503);

    // 5. Readiness endpoint reflects degraded state and OPEN postgres breaker
    const readyDown = await request(app).get('/health/ready');
    expect(readyDown.status).toBe(503);
    expect(readyDown.body.status).toBe('degraded');
    expect(readyDown.body.circuitBreakers.postgres.state).toBe('OPEN');

    // 6. Restore PostgreSQL and verify HALF-OPEN -> CLOSED recovery
    poolSpy.mockRestore();
    postgresBreaker.openedAt = Date.now() - postgresBreaker.resetTimeoutMs - 10;
    expect(postgresBreaker.getState()).toBe('HALF-OPEN');

    const probe1 = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', uniqueIp())
      .send({ long_url: 'https://example.com/pg-recovered-1' });
    expect(probe1.status).toBe(201);
    createdShortCodes.push(probe1.body.short_code);

    const probe2 = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', uniqueIp())
      .send({ long_url: 'https://example.com/pg-recovered-2' });
    expect(probe2.status).toBe(201);
    createdShortCodes.push(probe2.body.short_code);

    expect(postgresBreaker.getState()).toBe('CLOSED');

    const readyHealthy = await request(app).get('/health/ready');
    expect(readyHealthy.status).toBe(200);
    expect(readyHealthy.body.status).toBe('ok');

    // Admin circuit breaker inspection works
    const cbRes = await request(app)
      .get('/api/admin/circuit-breakers')
      .set('Authorization', `Bearer ${process.env.ADMIN_API_KEY}`);
    expect(cbRes.status).toBe(200);
    expect(cbRes.body.circuitBreakers.postgres.state).toBe('CLOSED');
  });
});
