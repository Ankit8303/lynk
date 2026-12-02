import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import express from 'express';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
require('dotenv').config();

const app = require('../src/app');
const db = require('../src/db/connection');
const { runMigrations } = require('../src/db/migrate');
const { makeRateLimiter } = require('../src/middleware/rateLimiter');
const { getRedisClient, deleteCachedUrl } = require('../src/services/cacheService');
const { drainQueueBatch } = require('../src/queues/workerProcessor');

const createdShortCodes = [];
const createdIdempotencyKeys = [];

function uniqueIp() {
  const oct3 = Math.floor(Math.random() * 200) + 10;
  const oct4 = Math.floor(Math.random() * 200) + 10;
  return `198.51.${oct3}.${oct4}`;
}

describe('Phase 1 Integration Tests (Postgres + Upstash Redis)', () => {
  beforeAll(async () => {
    await runMigrations({ logger: { info: () => {} } });
  });

  afterAll(async () => {
    for (const code of createdShortCodes) {
      await db.query('DELETE FROM urls WHERE short_code = $1', [code]).catch(() => {});
      await deleteCachedUrl(code).catch(() => {});
    }
    for (const key of createdIdempotencyKeys) {
      await db.query('DELETE FROM idempotency_keys WHERE idempotency_key = $1', [key]).catch(() => {});
    }
  });

  describe('Idempotency-Key Support', () => {
    it('rejects empty Idempotency-Key header with 400', async () => {
      const res = await request(app)
        .post('/api/shorten')
        .set('X-Forwarded-For', uniqueIp())
        .set('Idempotency-Key', '   ')
        .send({ long_url: 'https://example.com/empty-key' });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Idempotency-Key/i);
    });

    it('prevents duplicate URL creation on repeated requests and replays original response', async () => {
      const idempKey = `test-dup-${crypto.randomUUID()}`;
      createdIdempotencyKeys.push(idempKey);
      const ip = uniqueIp();

      const first = await request(app)
        .post('/api/shorten')
        .set('X-Forwarded-For', ip)
        .set('Idempotency-Key', idempKey)
        .send({ long_url: 'https://example.com/idempotent-target' });

      expect(first.status).toBe(201);
      expect(first.headers['idempotency-replayed']).toBeUndefined();
      createdShortCodes.push(first.body.short_code);

      const second = await request(app)
        .post('/api/shorten')
        .set('X-Forwarded-For', ip)
        .set('Idempotency-Key', idempKey)
        .send({ long_url: 'https://example.com/idempotent-target' });

      expect(second.status).toBe(201);
      expect(second.headers['idempotency-replayed']).toBe('true');
      expect(second.body).toEqual(first.body);

      const dbRows = await db.query('SELECT id FROM urls WHERE short_code = $1', [first.body.short_code]);
      expect(dbRows.rows).toHaveLength(1);
    });

    it('returns 422 when reusing an Idempotency-Key with a different payload', async () => {
      const idempKey = `test-mismatch-${crypto.randomUUID()}`;
      createdIdempotencyKeys.push(idempKey);
      const ip = uniqueIp();

      const first = await request(app)
        .post('/api/shorten')
        .set('X-Forwarded-For', ip)
        .set('Idempotency-Key', idempKey)
        .send({ long_url: 'https://example.com/first' });

      expect(first.status).toBe(201);
      createdShortCodes.push(first.body.short_code);

      const second = await request(app)
        .post('/api/shorten')
        .set('X-Forwarded-For', ip)
        .set('Idempotency-Key', idempKey)
        .send({ long_url: 'https://example.com/different' });

      expect(second.status).toBe(422);
      expect(second.body.error).toMatch(/different request payload/i);
    });

    it('handles simultaneous concurrent requests safely and creates only one URL', async () => {
      const idempKey = `test-concurrent-${crypto.randomUUID()}`;
      createdIdempotencyKeys.push(idempKey);
      const ip = uniqueIp();
      const payload = { long_url: `https://example.com/concurrent-${Date.now()}` };

      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          request(app)
            .post('/api/shorten')
            .set('X-Forwarded-For', ip)
            .set('Idempotency-Key', idempKey)
            .send(payload)
        )
      );

      for (const r of responses) {
        expect(r.status).toBe(201);
      }

      const uniqueCodes = new Set(responses.map((r) => r.body.short_code));
      expect(uniqueCodes.size).toBe(1);
      const [shortCode] = [...uniqueCodes];
      createdShortCodes.push(shortCode);

      const replayedCount = responses.filter((r) => r.headers['idempotency-replayed'] === 'true').length;
      expect(replayedCount).toBe(4);

      const dbRows = await db.query('SELECT id FROM urls WHERE short_code = $1', [shortCode]);
      expect(dbRows.rows).toHaveLength(1);
    });
  });

  describe('Distributed Upstash Redis Rate Limiting', () => {
    it('enforces atomic limits across independent limiter instances (simulating multiple Vercel instances)', async () => {
      const prefix = `rl:test:${crypto.randomUUID().slice(0, 8)}`;
      const redis = getRedisClient();

      const instanceA = express();
      instanceA.set('trust proxy', 1);
      instanceA.get('/test', makeRateLimiter({ window: '1 m', max: 3, prefix, redisClient: redis }), (_req, res) => {
        res.json({ ok: true, instance: 'A' });
      });

      const instanceB = express();
      instanceB.set('trust proxy', 1);
      instanceB.get('/test', makeRateLimiter({ window: '1 m', max: 3, prefix, redisClient: redis }), (_req, res) => {
        res.json({ ok: true, instance: 'B' });
      });

      const clientIp = uniqueIp();

      const r1 = await request(instanceA).get('/test').set('X-Forwarded-For', clientIp);
      expect(r1.status).toBe(200);
      expect(r1.headers['x-ratelimit-limit']).toBe('3');
      expect(r1.headers['x-ratelimit-remaining']).toBe('2');

      const r2 = await request(instanceB).get('/test').set('X-Forwarded-For', clientIp);
      expect(r2.status).toBe(200);
      expect(r2.headers['x-ratelimit-remaining']).toBe('1');

      const r3 = await request(instanceA).get('/test').set('X-Forwarded-For', clientIp);
      expect(r3.status).toBe(200);
      expect(r3.headers['x-ratelimit-remaining']).toBe('0');

      const r4 = await request(instanceB).get('/test').set('X-Forwarded-For', clientIp);
      expect(r4.status).toBe(429);
      expect(Number(r4.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    });

    it('applies distributed Redis rate limit headers on redirect and protected endpoints', async () => {
      const ip = uniqueIp();
      const createRes = await request(app)
        .post('/api/shorten')
        .set('X-Forwarded-For', ip)
        .send({ long_url: 'https://example.com/rl-redirect' });

      expect(createRes.status).toBe(201);
      expect(createRes.headers['x-ratelimit-limit']).toBe('10');
      createdShortCodes.push(createRes.body.short_code);

      const redirectRes = await request(app)
        .get(`/${createRes.body.short_code}`)
        .set('X-Forwarded-For', ip);

      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers['x-ratelimit-limit']).toBe('120');

      const analyticsRes = await request(app)
        .get(`/api/analytics/${createRes.body.short_code}`)
        .set('X-Forwarded-For', ip)
        .set('Authorization', `Bearer ${createRes.body.owner_token}`);

      expect(analyticsRes.status).toBe(200);
      expect(analyticsRes.headers['x-ratelimit-limit']).toBe('30');
    });
  });

  describe('Correlation IDs & Structured Request Logging', () => {
    it('generates X-Request-Id, echoes custom correlation IDs, and logs structured JSON including background click propagation', async () => {
      const logs = [];
      const origStdoutWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk, encoding, cb) => {
        const str = typeof chunk === 'string' ? chunk : chunk.toString();
        for (const line of str.split('\n').filter(Boolean)) {
          try {
            logs.push(JSON.parse(line));
          } catch {
            // ignore non-JSON test runner output
          }
        }
        return origStdoutWrite(chunk, encoding, cb);
      };

      try {
        const healthRes = await request(app).get('/health');
        expect(healthRes.status).toBe(200);
        expect(healthRes.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/i);

        const customReqId = `trace-${crypto.randomUUID()}`;
        const shortenRes = await request(app)
          .post('/api/shorten')
          .set('X-Forwarded-For', uniqueIp())
          .set('X-Request-Id', customReqId)
          .send({ long_url: 'https://example.com/log-trace' });

        expect(shortenRes.status).toBe(201);
        expect(shortenRes.headers['x-request-id']).toBe(customReqId);
        createdShortCodes.push(shortenRes.body.short_code);

        const redirectTraceId = `redir-${crypto.randomUUID()}`;
        const redirectRes = await request(app)
          .get(`/${shortenRes.body.short_code}`)
          .set('X-Forwarded-For', uniqueIp())
          .set('X-Request-Id', redirectTraceId);

        expect(redirectRes.status).toBe(302);

        // Drain durable analytics queue and verify correlationId propagates end-to-end
        await drainQueueBatch({ maxJobs: 10 });

        const shortenLog = logs.find(
          (l) => l.event === 'http.request' && l.requestId === customReqId
        );
        expect(shortenLog).toBeDefined();
        expect(shortenLog.statusCode).toBe(201);
        expect(typeof shortenLog.durationMs).toBe('number');
        expect(shortenLog.endpoint).toBe('/api/shorten');

        const enqueueLog = logs.find(
          (l) => l.event === 'queue.job.enqueued' && l.correlationId === redirectTraceId
        );
        expect(enqueueLog).toBeDefined();

        const clickLog = logs.find(
          (l) => l.event === 'analytics.click.persisted' && l.requestId === redirectTraceId
        );
        expect(clickLog).toBeDefined();
        expect(clickLog.correlationId).toBe(redirectTraceId);
      } finally {
        process.stdout.write = origStdoutWrite;
      }
    });
  });
});
