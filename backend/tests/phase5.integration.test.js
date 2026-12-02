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
const { getRedisClient, deleteCachedUrl } = require('../src/services/cacheService');
const { verifyWebhookSignature } = require('../src/utils/webhookSignature');
const { emitWebhookEvent } = require('../src/services/webhookService');
const { getKeys } = require('../src/queues/durableQueue');
const { drainQueueBatch } = require('../src/queues/workerProcessor');
const { checkUrlHealth } = require('../src/services/healthCheckService');

const createdShortCodes = [];
const testPrefixes = [];
const origAdminKey = process.env.ADMIN_API_KEY;

function uniqueIp() {
  return `203.0.${Math.floor(Math.random() * 200) + 10}.${Math.floor(Math.random() * 200) + 10}`;
}

describe('Phase 5 Integration Tests — Reliable Webhook System', () => {
  let webhookServer;
  let webhookPort;
  let webhookMode = 'ok';
  let receivedRequests = [];

  let healthTargetServer;
  let healthTargetPort;
  let healthMode = 'healthy';

  beforeAll(async () => {
    process.env.ADMIN_API_KEY = process.env.ADMIN_API_KEY || 'test-admin-secret-phase5';
    await runMigrations({ logger: { info: () => {} } });

    webhookServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        receivedRequests.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          rawBody,
        });

        if (webhookMode === 'fail') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'downstream error' }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ received: true }));
      });
    });
    await new Promise((resolve) => webhookServer.listen(0, '127.0.0.1', resolve));
    webhookPort = webhookServer.address().port;

    healthTargetServer = http.createServer((_req, res) => {
      if (healthMode === 'broken') {
        res.writeHead(503);
        return res.end('down');
      }
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise((resolve) => healthTargetServer.listen(0, '127.0.0.1', resolve));
    healthTargetPort = healthTargetServer.address().port;
  });

  afterAll(async () => {
    const redis = getRedisClient();
    for (const prefix of testPrefixes) {
      const keys = getKeys(prefix);
      await Promise.all([redis.del(keys.pending), redis.del(keys.retry), redis.del(keys.dlq)]).catch(() => {});
    }
    for (const code of createdShortCodes) {
      await db.query('DELETE FROM urls WHERE short_code = $1', [code]).catch(() => {});
      await deleteCachedUrl(code).catch(() => {});
    }
    if (webhookServer) await new Promise((resolve) => webhookServer.close(resolve));
    if (healthTargetServer) await new Promise((resolve) => healthTargetServer.close(resolve));
    if (origAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = origAdminKey;
  });

  it('prevents unauthorized webhook access and blocks SSRF webhook URLs', async () => {
    const createRes = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', uniqueIp())
      .send({ long_url: 'https://example.com/webhook-auth' });
    expect(createRes.status).toBe(201);
    const { short_code: code, owner_token: ownerToken } = createRes.body;
    createdShortCodes.push(code);

    // Unauthenticated rejected
    const noAuth = await request(app)
      .post(`/api/links/${code}/webhooks`)
      .send({ target_url: 'https://example.com/hook', events: ['link.clicked'] });
    expect(noAuth.status).toBe(401);

    const wrongAuth = await request(app)
      .get(`/api/links/${code}/webhooks`)
      .set('Authorization', 'Bearer wrong-token');
    expect(wrongAuth.status).toBe(401);

    // SSRF target blocked in production check
    const ssrfRes = await request(app)
      .post(`/api/links/${code}/webhooks`)
      .set('X-Forwarded-For', uniqueIp())
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ target_url: 'http://169.254.169.254/latest/meta-data', events: ['link.clicked'] });
    expect(ssrfRes.status).toBe(400);
    expect(ssrfRes.body.error).toMatch(/Blocked/i);

    // Valid external target accepted and secret masked on GET
    const validRes = await request(app)
      .post(`/api/links/${code}/webhooks`)
      .set('X-Forwarded-For', uniqueIp())
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ target_url: 'https://example.com/webhook-receiver', events: ['link.created', 'link.deleted'] });
    expect(validRes.status).toBe(201);
    expect(validRes.body.signing_secret).toMatch(/^whsec_/);

    const listRes = await request(app)
      .get(`/api/links/${code}/webhooks`)
      .set('X-Forwarded-For', uniqueIp())
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.webhooks).toHaveLength(1);
    expect(listRes.body.webhooks[0].signing_secret).toBeUndefined();
    expect(listRes.body.webhooks[0].signing_secret_preview).toContain('••••');
  });

  it('delivers signed HMAC webhooks, verifies signature, records history, and covers all 6 event types', async () => {
    const prefix = `lynk:q:wh:ok:${crypto.randomUUID().slice(0, 8)}`;
    testPrefixes.push(prefix);
    receivedRequests = [];
    webhookMode = 'ok';

    // Create link with inline webhook so link.created is emitted immediately
    const createRes = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', uniqueIp())
      .send({
        long_url: 'https://example.com/webhook-all-events',
        webhook: {
          target_url: `http://127.0.0.1:${webhookPort}/hook`,
          events: [
            'link.created',
            'link.clicked',
            'link.deleted',
            'link.expired',
            'link.broken',
            'link.health_restored',
          ],
          allowPrivateInTest: true,
        },
      });

    expect(createRes.status).toBe(201);
    const { short_code: code, owner_token: ownerToken, webhook } = createRes.body;
    createdShortCodes.push(code);
    expect(webhook.id).toBeDefined();
    const secret = webhook.signing_secret;

    const urlRow = await db.query('SELECT id, short_code, long_url FROM urls WHERE short_code = $1', [code]);
    const urlRecord = urlRow.rows[0];

    // Emit remaining events via durable queue (using isolated test queuePrefix + allowPrivateInTest)
    for (const evtType of ['link.clicked', 'link.expired', 'link.broken', 'link.health_restored', 'link.deleted']) {
      await emitWebhookEvent(evtType, {
        urlId: urlRecord.id,
        shortCode: code,
        longUrl: urlRecord.long_url,
        data: { testEvent: evtType },
        allowPrivateInTest: true,
        queuePrefix: prefix,
      });
    }

    // Drain both default queue (link.created) and isolated queue
    await drainQueueBatch({ maxJobs: 20 });
    await drainQueueBatch({ prefix, maxJobs: 20 });

    const deliveredTypes = new Set(receivedRequests.map((r) => r.headers['x-lynk-event']));
    expect(deliveredTypes).toEqual(
      new Set([
        'link.created',
        'link.clicked',
        'link.deleted',
        'link.expired',
        'link.broken',
        'link.health_restored',
      ])
    );

    // Verify HMAC signatures & headers on every received POST request
    for (const reqItem of receivedRequests) {
      expect(reqItem.method).toBe('POST');
      expect(reqItem.headers['x-lynk-event-id']).toMatch(/^[0-9a-f-]{36}$/i);
      expect(reqItem.headers['x-lynk-delivery-id']).toMatch(/^[0-9a-f-]{36}$/i);
      const check = verifyWebhookSignature({
        secret,
        signatureHeader: reqItem.headers['x-lynk-signature'],
        rawBody: reqItem.rawBody,
      });
      expect(check.valid).toBe(true);
    }

    // Check delivery history API
    const historyRes = await request(app)
      .get(`/api/links/${code}/webhooks/${webhook.id}/deliveries`)
      .set('X-Forwarded-For', uniqueIp())
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(historyRes.status).toBe(200);
    expect(historyRes.body.items.length).toBeGreaterThanOrEqual(6);
    expect(historyRes.body.items.every((d) => d.status === 'delivered' && d.last_status_code === 200)).toBe(true);
  });

  it('retries failed webhook deliveries with exponential backoff, moves to DLQ, and supports manual recovery', async () => {
    const prefix = `lynk:q:wh:dlq:${crypto.randomUUID().slice(0, 8)}`;
    testPrefixes.push(prefix);
    receivedRequests = [];
    webhookMode = 'fail';

    const createRes = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', uniqueIp())
      .send({ long_url: 'https://example.com/webhook-dlq-target' });
    expect(createRes.status).toBe(201);
    const { short_code: code, owner_token: ownerToken } = createRes.body;
    createdShortCodes.push(code);

    const hookRes = await request(app)
      .post(`/api/links/${code}/webhooks`)
      .set('X-Forwarded-For', uniqueIp())
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('x-test-allow-private', 'true')
      .send({
        target_url: `http://127.0.0.1:${webhookPort}/failing-hook`,
        events: ['link.broken'],
      });
    expect(hookRes.status).toBe(201);
    const webhookId = hookRes.body.id;
    const secret = hookRes.body.signing_secret;

    const urlRow = await db.query('SELECT id, long_url FROM urls WHERE short_code = $1', [code]);
    const deliveries = await emitWebhookEvent('link.broken', {
      urlId: urlRow.rows[0].id,
      shortCode: code,
      longUrl: urlRow.rows[0].long_url,
      allowPrivateInTest: true,
      queuePrefix: prefix,
    });
    const deliveryId = deliveries[0].deliveryId;

    // Force short maxAttempts/baseDelay for fast deterministic retry -> DLQ in test
    const redis = getRedisClient();
    const keys = getKeys(prefix);
    const rawJob = await redis.lpop(keys.pending);
    const jobObj = typeof rawJob === 'string' ? JSON.parse(rawJob) : rawJob;
    jobObj.maxAttempts = 3;
    jobObj.baseDelayMs = 60;
    await redis.rpush(keys.pending, JSON.stringify(jobObj));

    // Attempt 1 -> fails (500) -> retrying
    const a1 = await drainQueueBatch({ prefix, jitter: false, includePgFallback: false });
    expect(a1.results[0].status).toBe('retrying');
    await new Promise((r) => setTimeout(r, 100));

    // Attempt 2 -> fails (500) -> retrying
    const a2 = await drainQueueBatch({ prefix, jitter: false, includePgFallback: false });
    expect(a2.results[0].status).toBe('retrying');
    await new Promise((r) => setTimeout(r, 160));

    // Attempt 3 -> fails (500) -> exhausted -> DLQ
    const a3 = await drainQueueBatch({ prefix, jitter: false, includePgFallback: false });
    expect(a3.results[0].status).toBe('dlq');

    const dlqHistory = await request(app)
      .get(`/api/links/${code}/webhooks/${webhookId}/deliveries?status=dlq`)
      .set('X-Forwarded-For', uniqueIp())
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(dlqHistory.status).toBe(200);
    expect(dlqHistory.body.items).toHaveLength(1);
    expect(dlqHistory.body.items[0].id).toBe(deliveryId);
    expect(dlqHistory.body.items[0].attempt_count).toBe(3);
    expect(dlqHistory.body.items[0].last_status_code).toBe(500);
    expect(dlqHistory.body.items[0].attempt_history).toHaveLength(3);

    // Fix webhook receiver and manually retry via owner-authorized endpoint
    webhookMode = 'ok';
    receivedRequests = [];

    const manualRetry = await request(app)
      .post(`/api/links/${code}/webhooks/${webhookId}/deliveries/${deliveryId}/retry?prefix=${encodeURIComponent(prefix)}`)
      .set('X-Forwarded-For', uniqueIp())
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('x-test-allow-private', 'true');
    expect(manualRetry.status).toBe(200);
    expect(manualRetry.body.deliveryId).toBe(deliveryId);

    const processed = await drainQueueBatch({ prefix, includePgFallback: false });
    expect(processed.processed).toBe(1);
    expect(processed.results[0].status).toBe('completed');

    expect(receivedRequests).toHaveLength(1);
    expect(
      verifyWebhookSignature({
        secret,
        signatureHeader: receivedRequests[0].headers['x-lynk-signature'],
        rawBody: receivedRequests[0].rawBody,
      }).valid
    ).toBe(true);

    const finalHistory = await request(app)
      .get(`/api/links/${code}/webhooks/${webhookId}/deliveries`)
      .set('X-Forwarded-For', uniqueIp())
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(finalHistory.body.items[0].status).toBe('delivered');
    expect(finalHistory.body.items[0].last_status_code).toBe(200);
    expect(finalHistory.body.items[0].attempt_count).toBe(4);
  });

  it('triggers link.broken and link.health_restored automatically from healthCheckService', async () => {
    const createRes = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', uniqueIp())
      .send({ long_url: 'https://example.com/health-webhook-placeholder' });
    const { short_code: code, owner_token: ownerToken } = createRes.body;
    createdShortCodes.push(code);

    const urlRes = await db.query(
      `UPDATE urls SET long_url = $1 WHERE short_code = $2 RETURNING id, short_code, long_url`,
      [`http://127.0.0.1:${healthTargetPort}/probe`, code]
    );
    const urlRecord = urlRes.rows[0];

    const hookRes = await request(app)
      .post(`/api/links/${code}/webhooks`)
      .set('X-Forwarded-For', uniqueIp())
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('x-test-allow-private', 'true')
      .send({
        target_url: `http://127.0.0.1:${webhookPort}/health-events`,
        events: ['link.broken', 'link.health_restored'],
      });
    expect(hookRes.status).toBe(201);

    receivedRequests = [];
    webhookMode = 'ok';
    healthMode = 'broken';

    // 3 consecutive failures -> link.broken emitted
    await checkUrlHealth(urlRecord, { failureThreshold: 3, allowPrivateInTest: true });
    await checkUrlHealth(urlRecord, { failureThreshold: 3, allowPrivateInTest: true });
    await checkUrlHealth(urlRecord, { failureThreshold: 3, allowPrivateInTest: true });

    // Recover -> link.health_restored emitted
    healthMode = 'healthy';
    await checkUrlHealth(urlRecord, { failureThreshold: 3, allowPrivateInTest: true });

    await drainQueueBatch({ maxJobs: 20 });

    const types = receivedRequests.map((r) => r.headers['x-lynk-event']);
    expect(types).toContain('link.broken');
    expect(types).toContain('link.health_restored');
  });
});
