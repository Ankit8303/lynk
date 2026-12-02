import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import request from 'supertest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
require('dotenv').config();

const app = require('../src/app');
const db = require('../src/db/connection');
const { runMigrations } = require('../src/db/migrate');
const { deleteCachedUrl } = require('../src/services/cacheService');
const {
  checkUrlHealth,
  runScheduledHealthChecks,
  probeTargetUrl,
} = require('../src/services/healthCheckService');
const { drainQueueBatch } = require('../src/queues/workerProcessor');

const createdShortCodes = [];
const origAdminKey = process.env.ADMIN_API_KEY;
const origCronSecret = process.env.CRON_SECRET;

function uniqueIp() {
  return `198.51.${Math.floor(Math.random() * 200) + 10}.${Math.floor(Math.random() * 200) + 10}`;
}

function createSseReader(reader) {
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];

  async function readUntil(predicate, timeoutMs = 8000) {
    if (predicate(events)) return events;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const remaining = Math.max(50, deadline - Date.now());
      const result = await Promise.race([
        reader.read(),
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), remaining)),
      ]);
      if (result.timeout || result.done) break;

      buffer += decoder.decode(result.value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() || '';

      for (const frame of frames) {
        if (!frame.trim()) continue;
        const evt = { id: null, event: 'message', data: null };
        for (const line of frame.split('\n')) {
          if (line.startsWith('id: ')) evt.id = line.slice(4).trim();
          else if (line.startsWith('event: ')) evt.event = line.slice(7).trim();
          else if (line.startsWith('data: ')) {
            try {
              evt.data = JSON.parse(line.slice(6));
            } catch {
              evt.data = line.slice(6);
            }
          }
        }
        events.push(evt);
      }

      if (predicate(events)) return events;
    }

    return events;
  }

  return { events, readUntil };
}

describe('Phase 4 Integration Tests — Link Health Monitoring & Real-Time SSE Analytics', () => {
  let targetServer;
  let targetPort;
  let serverMode = 'healthy';
  let apiServer;
  let apiBaseUrl;

  beforeAll(async () => {
    process.env.ADMIN_API_KEY = process.env.ADMIN_API_KEY || 'test-admin-secret-phase4';
    process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret-phase4';
    await runMigrations({ logger: { info: () => {} } });

    targetServer = http.createServer((req, res) => {
      if (serverMode === 'head_405' && req.method === 'HEAD') {
        res.writeHead(405);
        return res.end();
      }
      if (serverMode === 'broken') {
        res.writeHead(503);
        return res.end('Service Unavailable');
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
    await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
    targetPort = targetServer.address().port;

    apiServer = http.createServer(app);
    await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
    apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;
  });

  afterAll(async () => {
    for (const code of createdShortCodes) {
      await db.query('DELETE FROM urls WHERE short_code = $1', [code]).catch(() => {});
      await deleteCachedUrl(code).catch(() => {});
    }
    if (targetServer) await new Promise((resolve) => targetServer.close(resolve));
    if (apiServer) await new Promise((resolve) => apiServer.close(resolve));
    if (origAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = origAdminKey;
    if (origCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = origCronSecret;
  });

  describe('Link Health Monitoring & SSRF Guard', () => {
    it('tracks healthy, degraded, broken (multi-failure threshold), and restored states', async () => {
      const createRes = await request(app)
        .post('/api/shorten')
        .set('X-Forwarded-For', uniqueIp())
        .send({ long_url: 'https://example.com/health-monitor-placeholder' });

      expect(createRes.status).toBe(201);
      const { short_code: code, owner_token: ownerToken } = createRes.body;
      createdShortCodes.push(code);

      // Point DB row to real local test HTTP server for deterministic status transitions
      const urlRowRes = await db.query(
        `UPDATE urls SET long_url = $1 WHERE short_code = $2 RETURNING id, short_code, long_url`,
        [`http://127.0.0.1:${targetPort}/health-check`, code]
      );
      const urlRecord = urlRowRes.rows[0];

      // 1. Healthy check (including HEAD 405 -> GET fallback)
      serverMode = 'head_405';
      const healthyRes = await checkUrlHealth(urlRecord, { failureThreshold: 3, allowPrivateInTest: true });
      expect(healthyRes.status).toBe('healthy');
      expect(healthyRes.last_status_code).toBe(200);
      expect(healthyRes.last_response_time_ms).toBeGreaterThanOrEqual(0);
      expect(healthyRes.last_success_at).not.toBeNull();
      expect(healthyRes.consecutive_failures).toBe(0);

      // 2. Broken destination: 1st & 2nd failures are 'degraded' (no false alarm)
      serverMode = 'broken';
      const fail1 = await checkUrlHealth(urlRecord, { failureThreshold: 3, allowPrivateInTest: true });
      expect(fail1.status).toBe('degraded');
      expect(fail1.consecutive_failures).toBe(1);
      expect(fail1.last_failure_reason).toBe('HTTP 503');

      const fail2 = await checkUrlHealth(urlRecord, { failureThreshold: 3, allowPrivateInTest: true });
      expect(fail2.status).toBe('degraded');
      expect(fail2.consecutive_failures).toBe(2);

      // 3. 3rd consecutive failure transitions to 'broken'
      const fail3 = await checkUrlHealth(urlRecord, { failureThreshold: 3, allowPrivateInTest: true });
      expect(fail3.status).toBe('broken');
      expect(fail3.consecutive_failures).toBe(3);

      // 4. Recovery transitions back to 'healthy'
      serverMode = 'healthy';
      const restored = await checkUrlHealth(urlRecord, { failureThreshold: 3, allowPrivateInTest: true });
      expect(restored.status).toBe('healthy');
      expect(restored.consecutive_failures).toBe(0);
      expect(restored.last_failure_reason).toBeNull();

      // 5. Authorized owner API returns health summary & check history
      const unauthHealth = await request(app).get(`/api/links/${code}/health`);
      expect(unauthHealth.status).toBe(401);

      const apiHealth = await request(app)
        .get(`/api/links/${code}/health`)
        .set('X-Forwarded-For', uniqueIp())
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(apiHealth.status).toBe(200);
      expect(apiHealth.body.status).toBe('healthy');
      expect(apiHealth.body.recentChecks).toHaveLength(5);
    });

    it('blocks SSRF against private networks during production-mode probes', async () => {
      const probe = await probeTargetUrl(`http://127.0.0.1:${targetPort}/secret`, {
        allowPrivateInTest: false,
      });
      expect(probe.ok).toBe(false);
      expect(probe.statusCode).toBeNull();
      expect(probe.failureReason).toMatch(/SSRF blocked/i);
    });

    it('runs scheduled monitoring via authorized cron endpoint and respects monitoring_enabled toggle', async () => {
      const createRes = await request(app)
        .post('/api/shorten')
        .set('X-Forwarded-For', uniqueIp())
        .send({ long_url: 'https://example.com/cron-target' });
      const { short_code: code, owner_token: ownerToken } = createRes.body;
      createdShortCodes.push(code);

      // Disable monitoring for this link via PATCH
      const toggleRes = await request(app)
        .patch(`/api/links/${code}/health`)
        .set('X-Forwarded-For', uniqueIp())
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ monitoring_enabled: false });
      expect(toggleRes.status).toBe(200);
      expect(toggleRes.body.monitoringEnabled).toBe(false);

      // Unauthorized cron rejected
      const unauthCron = await request(app).get('/api/cron/health-check');
      expect(unauthCron.status).toBe(401);

      // Authorized cron runs cleanly
      const cronRes = await request(app)
        .get('/api/cron/health-check?batchSize=5&staleMinutes=60')
        .set('Authorization', `Bearer ${process.env.CRON_SECRET}`);
      expect(cronRes.status).toBe(200);
      expect(typeof cronRes.body.checkedCount).toBe('number');

      // Re-enable monitoring, point to local test server, and verify runScheduledHealthChecks checks it
      await request(app)
        .patch(`/api/links/${code}/health`)
        .set('X-Forwarded-For', uniqueIp())
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ monitoring_enabled: true });

      const updatedRow = await db.query(
        `UPDATE urls SET long_url = $1 WHERE short_code = $2 RETURNING id`,
        [`http://127.0.0.1:${targetPort}/cron-ok`, code]
      );
      serverMode = 'healthy';

      const scheduled = await runScheduledHealthChecks({
        batchSize: 50,
        staleMinutes: 0,
        allowPrivateInTest: true,
      });
      const match = scheduled.results.find((r) => r.url_id === updatedRow.rows[0].id);
      expect(match).toBeDefined();
      expect(match.status).toBe('healthy');
    });
  });

  describe('Real-Time Analytics via SSE', () => {
    it('enforces authorization on SSE stream endpoint', async () => {
      const createRes = await request(app)
        .post('/api/shorten')
        .set('X-Forwarded-For', uniqueIp())
        .send({ long_url: 'https://example.com/sse-auth' });
      createdShortCodes.push(createRes.body.short_code);

      const noAuth = await fetch(`${apiBaseUrl}/api/analytics/${createRes.body.short_code}/stream`);
      expect(noAuth.status).toBe(401);

      const wrongAuth = await fetch(`${apiBaseUrl}/api/analytics/${createRes.body.short_code}/stream`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      expect(wrongAuth.status).toBe(401);
    });

    it('streams live click updates, closes cleanly for Vercel window, and supports Last-Event-ID reconnection & polling fallback', async () => {
      const createRes = await request(app)
        .post('/api/shorten')
        .set('X-Forwarded-For', uniqueIp())
        .send({ long_url: 'https://example.com/sse-live' });

      expect(createRes.status).toBe(201);
      const { short_code: code, owner_token: ownerToken } = createRes.body;
      createdShortCodes.push(code);

      // 1. Connect to SSE stream (bounded serverless window = 4500ms to test clean reconnect event)
      const controller = new AbortController();
      const sseRes = await fetch(`${apiBaseUrl}/api/analytics/${code}/stream?maxDurationMs=4500`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
        signal: controller.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('content-type')).toMatch(/text\/event-stream/);

      const stream1 = createSseReader(sseRes.body.getReader());

      // Receive initial connected + analytics snapshot (0 clicks)
      await stream1.readUntil(
        (evts) => evts.some((e) => e.event === 'analytics'),
        5000
      );
      expect(stream1.events.some((e) => e.event === 'connected')).toBe(true);
      const firstAnalytics = stream1.events.find((e) => e.event === 'analytics');
      expect(firstAnalytics).toBeDefined();
      expect(firstAnalytics.data.totalClicks).toBe(0);
      const cursor1 = firstAnalytics.id;

      // 2. Trigger a click and process durable queue -> stream pushes totalClicks: 1 without refresh
      const click1 = await request(app).get(`/${code}`).set('X-Forwarded-For', uniqueIp());
      expect(click1.status).toBe(302);
      await drainQueueBatch({ maxJobs: 20 });

      await stream1.readUntil(
        (evts) => evts.some((e) => e.event === 'analytics' && e.data.totalClicks >= 1),
        5000
      );
      const pushedUpdate = stream1.events.find((e) => e.event === 'analytics' && e.data.totalClicks >= 1);
      expect(pushedUpdate).toBeDefined();
      expect(pushedUpdate.data.totalClicks).toBe(1);
      expect(pushedUpdate.id).not.toBe(cursor1);

      // 3. Wait for bounded Vercel streaming window to emit 'reconnect' event
      await stream1.readUntil(
        (evts) => evts.some((e) => e.event === 'reconnect'),
        5500
      );
      expect(stream1.events.some((e) => e.event === 'reconnect')).toBe(true);
      controller.abort();

      // 4. Reconnect with Last-Event-ID -> trigger another click -> receives totalClicks: 2
      const click2 = await request(app).get(`/${code}`).set('X-Forwarded-For', uniqueIp());
      expect(click2.status).toBe(302);
      await drainQueueBatch({ maxJobs: 20 });

      const controller2 = new AbortController();
      const reconnectRes = await fetch(`${apiBaseUrl}/api/analytics/${code}/stream?maxDurationMs=3500`, {
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          'Last-Event-ID': pushedUpdate.id,
        },
        signal: controller2.signal,
      });
      expect(reconnectRes.status).toBe(200);
      const stream2 = createSseReader(reconnectRes.body.getReader());

      await stream2.readUntil(
        (evts) => evts.some((e) => e.event === 'analytics' && e.data.totalClicks >= 2),
        5000
      );
      const connectedEvt = stream2.events.find((e) => e.event === 'connected');
      expect(connectedEvt.data.reconnectedFrom).toBe(pushedUpdate.id);
      const latestAnalytics = stream2.events.find((e) => e.event === 'analytics' && e.data.totalClicks >= 2);
      expect(latestAnalytics).toBeDefined();
      expect(latestAnalytics.data.totalClicks).toBe(2);
      controller2.abort();

      // 5. Polling fallback endpoint works identically
      const pollRes = await request(app)
        .get(`/api/analytics/${code}`)
        .set('X-Forwarded-For', uniqueIp())
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(pollRes.status).toBe(200);
      expect(pollRes.body.totalClicks).toBe(2);
    });
  });
});
