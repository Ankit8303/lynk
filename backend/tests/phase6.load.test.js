import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import request from 'supertest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
require('dotenv').config();

const app = require('../src/app');
const db = require('../src/db/connection');
const { runMigrations } = require('../src/db/migrate');
const { deleteCachedUrl } = require('../src/services/cacheService');
const { drainQueueBatch } = require('../src/queues/workerProcessor');

const createdShortCodes = [];

const runSeed = crypto.randomInt(1000, 50000);

function uniqueIp(seed) {
  const s = seed + runSeed;
  const oct3 = ((s >> 8) % 200) + 10;
  const oct4 = (s % 200) + 10;
  return `198.51.${oct3}.${oct4}`;
}

describe('Phase 6 Load & End-to-End Regression Tests', () => {
  let server;
  let baseUrl;

  beforeAll(async () => {
    await runMigrations({ logger: { info: () => {} } });
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    for (const code of createdShortCodes) {
      await db.query('DELETE FROM urls WHERE short_code = $1', [code]).catch(() => {});
      await deleteCachedUrl(code).catch(() => {});
    }
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('handles concurrent redirect load burst without blocking on analytics DB writes and preserves all click events', async () => {
    const createRes = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', uniqueIp(101))
      .send({ long_url: 'https://example.com/load-test-target' });

    expect(createRes.status).toBe(201);
    const { short_code: code, owner_token: ownerToken } = createRes.body;
    createdShortCodes.push(code);

    // Warm cache with 1 redirect
    const warmRes = await fetch(`${baseUrl}/${code}`, {
      redirect: 'manual',
      headers: { 'X-Forwarded-For': uniqueIp(102) },
    });
    expect(warmRes.status).toBe(302);

    // Fire 30 concurrent redirects in 3 batches of 10
    const latencies = [];
    const totalRequests = 30;
    const batchSize = 10;

    for (let b = 0; b < totalRequests / batchSize; b++) {
      const batchPromises = Array.from({ length: batchSize }, async (_, idx) => {
        const reqNum = b * batchSize + idx + 200;
        const start = Date.now();
        const res = await fetch(`${baseUrl}/${code}`, {
          redirect: 'manual',
          headers: {
            'X-Forwarded-For': uniqueIp(reqNum),
            'User-Agent': idx % 2 === 0
              ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0'
              : 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148',
          },
        });
        latencies.push(Date.now() - start);
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe('https://example.com/load-test-target');
      });
      await Promise.all(batchPromises);
    }

    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95)];
    expect(p95).toBeLessThan(3000);

    // Drain durable queue in batches until all 31 clicks are persisted
    let totalDrained = 0;
    for (let i = 0; i < 4; i++) {
      const batch = await drainQueueBatch({ maxJobs: 25 });
      totalDrained += batch.processed;
      if (batch.processed === 0) break;
    }
    expect(totalDrained).toBeGreaterThanOrEqual(31);

    const analyticsRes = await request(app)
      .get(`/api/analytics/${code}`)
      .set('X-Forwarded-For', uniqueIp(500))
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(analyticsRes.status).toBe(200);
    expect(analyticsRes.body.totalClicks).toBe(31);
  }, 60000);

  it('preserves existing core features: long custom alias (31-50 chars), update, expiration, and soft delete', async () => {
    const longAlias = `lynk-regression-${crypto.randomUUID().slice(0, 18)}`; // 34 chars
    expect(longAlias.length).toBeGreaterThan(30);
    const futureDate = new Date(Date.now() + 86400000).toISOString();
    const ip = uniqueIp(600);

    // 1. Create with 34-char custom alias & expiration
    const createRes = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', ip)
      .send({
        long_url: 'https://example.com/regression-v1',
        alias: longAlias,
        expires_at: futureDate,
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.short_code).toBe(longAlias);
    createdShortCodes.push(longAlias);
    const ownerToken = createRes.body.owner_token;

    // 2. Duplicate alias rejected with 409
    const dupAlias = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', ip)
      .send({ long_url: 'https://example.com/other', alias: longAlias });
    expect(dupAlias.status).toBe(409);

    // 3. Partial PATCH updates long_url without wiping expires_at
    const patchRes = await request(app)
      .patch(`/api/links/${longAlias}`)
      .set('X-Forwarded-For', ip)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ long_url: 'https://example.com/regression-v2' });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.url.long_url).toBe('https://example.com/regression-v2');
    expect(patchRes.body.url.expires_at).not.toBeNull();

    // Redirect reflects updated URL
    const redir1 = await request(app).get(`/${longAlias}`).set('X-Forwarded-For', ip);
    expect(redir1.status).toBe(302);
    expect(redir1.headers.location).toBe('https://example.com/regression-v2');

    // 4. Expire link -> redirect returns 404
    const pastDate = new Date(Date.now() - 60000).toISOString();
    const expirePatch = await request(app)
      .patch(`/api/links/${longAlias}`)
      .set('X-Forwarded-For', ip)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ expires_at: pastDate });
    expect(expirePatch.status).toBe(200);

    const expiredRedir = await request(app).get(`/${longAlias}`).set('X-Forwarded-For', ip);
    expect(expiredRedir.status).toBe(404);

    // 5. Soft delete with owner token -> subsequent access returns 404
    const unauthDel = await request(app).delete(`/api/links/${longAlias}`).set('X-Forwarded-For', ip);
    expect(unauthDel.status).toBe(401);

    const delRes = await request(app)
      .delete(`/api/links/${longAlias}`)
      .set('X-Forwarded-For', ip)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(delRes.status).toBe(200);

    const afterDel = await request(app).get(`/${longAlias}`).set('X-Forwarded-For', ip);
    expect(afterDel.status).toBe(404);
  });
});
