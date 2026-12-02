import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import { createRequire } from 'module';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
require('dotenv').config();

const app = require('../src/app');
const db = require('../src/db/connection');
const { runMigrations } = require('../src/db/migrate');
const { getRedisClient, deleteCachedUrl } = require('../src/services/cacheService');
const { enqueueJob, getKeys, getQueueStats } = require('../src/queues/durableQueue');
const { processJob, drainQueueBatch } = require('../src/queues/workerProcessor');

const createdShortCodes = [];
const createdEventIds = [];
const testPrefixes = [];
const origAdminKey = process.env.ADMIN_API_KEY;
const origCronSecret = process.env.CRON_SECRET;

function uniqueIp() {
  return `203.0.${Math.floor(Math.random() * 200) + 10}.${Math.floor(Math.random() * 200) + 10}`;
}

async function cleanupPrefix(prefix) {
  const redis = getRedisClient();
  const keys = getKeys(prefix);
  await Promise.all([
    redis.del(keys.pending),
    redis.del(keys.retry),
    redis.del(keys.dlq),
  ]).catch(() => {});
}

describe('Phase 2 Integration Tests (Durable Queue + Backoff + DLQ)', () => {
  beforeAll(async () => {
    process.env.ADMIN_API_KEY = process.env.ADMIN_API_KEY || 'test-admin-secret-phase2';
    process.env.CRON_SECRET = process.env.CRON_SECRET || 'test-cron-secret-phase2';
    await runMigrations({ logger: { info: () => {} } });
  });

  afterAll(async () => {
    for (const prefix of testPrefixes) {
      await cleanupPrefix(prefix);
    }
    for (const eventId of createdEventIds) {
      await db.query('DELETE FROM analytics WHERE event_id = $1', [eventId]).catch(() => {});
      await db.query('DELETE FROM background_jobs WHERE event_id = $1', [eventId]).catch(() => {});
      await db.query('DELETE FROM dead_letter_jobs WHERE event_id = $1', [eventId]).catch(() => {});
    }
    for (const code of createdShortCodes) {
      await db.query('DELETE FROM urls WHERE short_code = $1', [code]).catch(() => {});
      await deleteCachedUrl(code).catch(() => {});
    }
    if (origAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = origAdminKey;
    if (origCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = origCronSecret;
  });

  it('redirects immediately without writing analytics synchronously, then processes event via worker', async () => {
    const ip = uniqueIp();
    const createRes = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', ip)
      .send({ long_url: 'https://example.com/phase2-fast-redirect' });

    expect(createRes.status).toBe(201);
    const { short_code: code, owner_token: ownerToken } = createRes.body;
    createdShortCodes.push(code);

    const start = Date.now();
    const redirectRes = await request(app)
      .get(`/${code}`)
      .set('X-Forwarded-For', ip)
      .set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0');
    const redirectMs = Date.now() - start;

    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.location).toBe('https://example.com/phase2-fast-redirect');
    expect(redirectMs).toBeLessThan(2000);

    // Before worker processes the durable queue, analytics count is still 0
    const beforeAnalytics = await request(app)
      .get(`/api/analytics/${code}`)
      .set('X-Forwarded-For', ip)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(beforeAnalytics.status).toBe(200);
    expect(beforeAnalytics.body.totalClicks).toBe(0);

    // Trigger worker batch endpoint
    const workerRes = await request(app)
      .post('/api/workers/process?maxJobs=25')
      .set('Authorization', `Bearer ${process.env.ADMIN_API_KEY}`);
    expect(workerRes.status).toBe(200);
    expect(workerRes.body.processed).toBeGreaterThanOrEqual(1);

    const afterAnalytics = await request(app)
      .get(`/api/analytics/${code}`)
      .set('X-Forwarded-For', ip)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(afterAnalytics.status).toBe(200);
    expect(afterAnalytics.body.totalClicks).toBe(1);
    expect(afterAnalytics.body.deviceBreakdown.desktop).toBe(1);
  });

  it('survives application/process restarts via Upstash Redis durable queue', async () => {
    const prefix = `lynk:q:restart:${crypto.randomUUID().slice(0, 8)}`;
    testPrefixes.push(prefix);

    const createRes = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', uniqueIp())
      .send({ long_url: 'https://example.com/restart-survival' });
    expect(createRes.status).toBe(201);
    createdShortCodes.push(createRes.body.short_code);

    const urlRow = await db.query('SELECT id FROM urls WHERE short_code = $1', [createRes.body.short_code]);
    const urlId = urlRow.rows[0].id;
    const eventId = crypto.randomUUID();
    createdEventIds.push(eventId);

    // Enqueue in process 1 (current test process)
    await enqueueJob(
      'analytics.click',
      { urlId, referrer: 'https://news.ycombinator.com', userAgent: 'curl/8.0', ipHash: 'abc' },
      { eventId, prefix, useQStash: false }
    );

    const statsBefore = await getQueueStats({ prefix });
    expect(statsBefore.pending).toBe(1);

    // Process in a completely separate Node.js child process (simulating restart / separate worker runtime)
    const backendDir = path.resolve(__dirname, '..');
    const script = `
      require('dotenv').config();
      const { drainQueueBatch } = require('./src/queues/workerProcessor');
      const { pool } = require('./src/db/connection');
      drainQueueBatch({ prefix: ${JSON.stringify(prefix)}, maxJobs: 5 })
        .then(async (res) => { console.log(JSON.stringify(res)); await pool.end(); })
        .catch(async (e) => { console.error(e); await pool.end(); process.exit(1); });
    `;
    const { stdout } = await execFileAsync(process.execPath, ['-e', script], { cwd: backendDir });
    const lines = stdout.trim().split('\n').filter(Boolean);
    const workerSummary = JSON.parse(lines[lines.length - 1]);
    expect(workerSummary.processed).toBe(1);
    expect(workerSummary.results[0].status).toBe('completed');

    const analyticsRows = await db.query('SELECT event_id, referrer FROM analytics WHERE event_id = $1', [eventId]);
    expect(analyticsRows.rows).toHaveLength(1);
    expect(analyticsRows.rows[0].referrer).toBe('https://news.ycombinator.com');
  });

  it('guarantees idempotent analytics processing using stable event_id', async () => {
    const createRes = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', uniqueIp())
      .send({ long_url: 'https://example.com/idempotent-analytics' });
    createdShortCodes.push(createRes.body.short_code);

    const urlRow = await db.query('SELECT id FROM urls WHERE short_code = $1', [createRes.body.short_code]);
    const urlId = urlRow.rows[0].id;
    const eventId = crypto.randomUUID();
    createdEventIds.push(eventId);

    const job = {
      id: crypto.randomUUID(),
      eventId,
      jobType: 'analytics.click',
      payload: { eventId, urlId, referrer: 'https://github.com', userAgent: 'Mozilla/5.0' },
      correlationId: 'corr-dedup-test',
      attempts: 0,
      maxAttempts: 3,
      baseDelayMs: 100,
      maxDelayMs: 1000,
      retryHistory: [],
    };

    const first = await processJob(job);
    const second = await processJob(job);

    expect(first.status).toBe('completed');
    expect(first.result.inserted).toBe(true);
    expect(second.status).toBe('completed');
    expect(second.result.inserted).toBe(false);

    const countRes = await db.query('SELECT COUNT(*) AS cnt FROM analytics WHERE event_id = $1', [eventId]);
    expect(parseInt(countRes.rows[0].cnt, 10)).toBe(1);
  });

  it('retries failed jobs with exponential backoff and recovers when transient error clears', async () => {
    const prefix = `lynk:q:retry:${crypto.randomUUID().slice(0, 8)}`;
    testPrefixes.push(prefix);

    const eventId = crypto.randomUUID();
    createdEventIds.push(eventId);

    let callCount = 0;
    const customHandlers = new Map([
      [
        'test.flaky',
        async () => {
          callCount++;
          if (callCount < 3) {
            throw new Error(`Simulated DB timeout #${callCount}`);
          }
          return { recovered: true };
        },
      ],
    ]);

    await enqueueJob(
      'test.flaky',
      { sample: true },
      { eventId, prefix, maxAttempts: 4, baseDelayMs: 1200, maxDelayMs: 5000, useQStash: false }
    );

    // Attempt 1 -> fails -> scheduled with delay = 1200ms
    const attempt1 = await drainQueueBatch({ prefix, handlers: customHandlers, jitter: false });
    expect(attempt1.processed).toBe(1);
    expect(attempt1.results[0].status).toBe('retrying');
    expect(attempt1.results[0].delayMs).toBe(1200);

    // Immediate drain before 1200ms backoff expires should not run it early
    const tooEarly = await drainQueueBatch({ prefix, handlers: customHandlers, jitter: false });
    expect(tooEarly.processed).toBe(0);

    // Wait for attempt 1 backoff (1200ms), then attempt 2 fails -> delay = 2400ms
    await new Promise((r) => setTimeout(r, 1300));
    const attempt2 = await drainQueueBatch({ prefix, handlers: customHandlers, jitter: false });
    expect(attempt2.promoted).toBe(1);
    expect(attempt2.processed).toBe(1);
    expect(attempt2.results[0].status).toBe('retrying');
    expect(attempt2.results[0].delayMs).toBe(2400);

    // Wait for attempt 2 backoff (2400ms), then attempt 3 succeeds
    await new Promise((r) => setTimeout(r, 2500));
    const attempt3 = await drainQueueBatch({ prefix, handlers: customHandlers, jitter: false });
    expect(attempt3.promoted).toBe(1);
    expect(attempt3.processed).toBe(1);
    expect(attempt3.results[0].status).toBe('completed');
    expect(callCount).toBe(3);

    const jobRow = await db.query('SELECT status, attempts, retry_history FROM background_jobs WHERE event_id = $1', [eventId]);
    expect(jobRow.rows[0].status).toBe('completed');
    expect(jobRow.rows[0].attempts).toBe(3);
    expect(jobRow.rows[0].retry_history).toHaveLength(2);
  });

  it('moves exhausted jobs on failed DB operations into DLQ and supports authorized manual recovery', async () => {
    const prefix = `lynk:q:dlq:${crypto.randomUUID().slice(0, 8)}`;
    testPrefixes.push(prefix);

    const createRes = await request(app)
      .post('/api/shorten')
      .set('X-Forwarded-For', uniqueIp())
      .send({ long_url: 'https://example.com/dlq-recovery' });
    createdShortCodes.push(createRes.body.short_code);

    const urlRow = await db.query('SELECT id FROM urls WHERE short_code = $1', [createRes.body.short_code]);
    const validUrlId = urlRow.rows[0].id;
    const nonexistentUrlId = crypto.randomUUID();
    const eventId = crypto.randomUUID();
    createdEventIds.push(eventId);

    // Enqueue real analytics.click targeting a non-existent url_id -> triggers real Postgres FK constraint error
    await enqueueJob(
      'analytics.click',
      { urlId: nonexistentUrlId, referrer: 'https://dlq.test', userAgent: 'Mozilla/5.0' },
      { eventId, prefix, maxAttempts: 3, baseDelayMs: 60, maxDelayMs: 500, useQStash: false }
    );

    // Attempt 1
    const r1 = await drainQueueBatch({ prefix, jitter: false });
    expect(r1.results[0].status).toBe('retrying');
    await new Promise((r) => setTimeout(r, 100));

    // Attempt 2
    const r2 = await drainQueueBatch({ prefix, jitter: false });
    expect(r2.results[0].status).toBe('retrying');
    await new Promise((r) => setTimeout(r, 160));

    // Attempt 3 -> exhausted -> DLQ
    const r3 = await drainQueueBatch({ prefix, jitter: false });
    expect(r3.results[0].status).toBe('dlq');

    // Unauthorized access blocked
    const unauthDlq = await request(app).get('/api/admin/dlq');
    expect(unauthDlq.status).toBe(401);

    // Authorized inspection
    const listRes = await request(app)
      .get('/api/admin/dlq?job_type=analytics.click')
      .set('Authorization', `Bearer ${process.env.ADMIN_API_KEY}`);
    expect(listRes.status).toBe(200);
    const dlqItem = listRes.body.items.find((i) => i.event_id === eventId);
    expect(dlqItem).toBeDefined();
    expect(dlqItem.attempts).toBe(3);
    expect(dlqItem.error_message).toMatch(/foreign key constraint/i);
    expect(dlqItem.retry_history).toHaveLength(3);

    // Update DLQ payload to valid URL ID (simulating root-cause fix before replay) and manually retry via API
    await db.query(
      `UPDATE dead_letter_jobs SET payload = jsonb_set(payload, '{urlId}', to_jsonb($1::text)) WHERE id = $2`,
      [validUrlId, dlqItem.id]
    );

    const retryRes = await request(app)
      .post(`/api/admin/dlq/${dlqItem.id}/retry?prefix=${encodeURIComponent(prefix)}`)
      .set('Authorization', `Bearer ${process.env.ADMIN_API_KEY}`);
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.eventId).toBe(eventId);

    // Process replayed job via worker endpoint
    const processRes = await request(app)
      .post(`/api/workers/process?prefix=${encodeURIComponent(prefix)}`)
      .set('Authorization', `Bearer ${process.env.ADMIN_API_KEY}`);
    expect(processRes.status).toBe(200);
    expect(processRes.body.processed).toBe(1);
    expect(processRes.body.results[0].status).toBe('completed');

    // Verify recovery persisted analytics and updated DLQ metadata
    const [analyticsCheck, dlqCheck] = await Promise.all([
      db.query('SELECT url_id FROM analytics WHERE event_id = $1', [eventId]),
      db.query('SELECT replayed_at, replay_count FROM dead_letter_jobs WHERE id = $1', [dlqItem.id]),
    ]);
    expect(analyticsCheck.rows).toHaveLength(1);
    expect(analyticsCheck.rows[0].url_id).toBe(validUrlId);
    expect(dlqCheck.rows[0].replayed_at).not.toBeNull();
    expect(dlqCheck.rows[0].replay_count).toBe(1);
  });
});
