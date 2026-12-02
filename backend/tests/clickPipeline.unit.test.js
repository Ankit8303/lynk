import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const db = require('../src/db/connection');
const { drainQueueBatch, drainInServerlessIfNeeded } = require('../src/queues/workerProcessor');
const { extractBearerToken } = require('../src/utils/linkAuth');

describe('Click Pipeline & Resilience Unit Tests', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('extracts bearer tokens case-insensitively', () => {
    expect(extractBearerToken({ headers: { authorization: 'Bearer tok-123' } })).toBe('tok-123');
    expect(extractBearerToken({ headers: { authorization: 'bearer tok-456' } })).toBe('tok-456');
    expect(extractBearerToken({ headers: {} })).toBe('');
  });

  it('continues draining PostgreSQL fallback outbox when Redis throws during batch drain', async () => {
    const failingRedis = {
      zrange: vi.fn().mockRejectedValue(new Error('Redis ECONNREFUSED')),
      lpop: vi.fn().mockRejectedValue(new Error('Redis ECONNREFUSED')),
      zadd: vi.fn().mockRejectedValue(new Error('Redis ECONNREFUSED')),
    };

    const pgRow = {
      id: '11111111-1111-1111-1111-111111111111',
      event_id: '22222222-2222-2222-2222-222222222222',
      job_type: 'analytics.click',
      payload: {
        eventId: '22222222-2222-2222-2222-222222222222',
        urlId: '33333333-3333-3333-3333-333333333333',
        shortCode: 'abc123',
        longUrl: 'https://example.com',
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0',
      },
      correlation_id: 'corr-1',
      attempts: 0,
      max_attempts: 5,
      retry_history: [],
      created_at: new Date().toISOString(),
    };

    const clientQuery = vi.fn()
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [pgRow] }) // SELECT ... FOR UPDATE SKIP LOCKED
      .mockResolvedValueOnce({}) // UPDATE status = 'processing'
      .mockResolvedValueOnce({}); // COMMIT

    vi.spyOn(db, 'withClient').mockImplementation(async (fn) =>
      fn({ query: clientQuery })
    );

    const dbQuerySpy = vi.spyOn(db, 'query').mockResolvedValue({ rows: [{ id: 'audit-1' }] });
    const handlerMock = vi.fn().mockResolvedValue({ inserted: true, deviceType: 'desktop' });
    const customHandlers = new Map([['analytics.click', handlerMock]]);

    const summary = await drainQueueBatch({
      redisClient: failingRedis,
      maxJobs: 10,
      handlers: customHandlers,
      includePgFallback: true,
    });

    expect(failingRedis.zrange).toHaveBeenCalled();
    expect(handlerMock).toHaveBeenCalledTimes(1);
    expect(summary.processed).toBe(1);
    expect(summary.results[0].status).toBe('completed');
    expect(dbQuerySpy).toHaveBeenCalled();
  });

  it('drains via Vercel waitUntil in serverless mode when driver is not qstash', async () => {
    const origNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const ctxSym = Symbol.for('@vercel/request-context');
    const origCtx = globalThis[ctxSym];
    const waitUntil = vi.fn();
    globalThis[ctxSym] = { get: () => ({ waitUntil }) };

    const failingRedis = {
      zrange: vi.fn().mockResolvedValue([]),
      lpop: vi.fn().mockResolvedValue(null),
    };
    vi.spyOn(db, 'withClient').mockResolvedValue([]);

    try {
      const fakeReq = { app: { get: (k) => k === 'serverless' } };

      // Skips when driver is qstash
      await drainInServerlessIfNeeded(fakeReq, { driver: 'qstash' });
      expect(waitUntil).not.toHaveBeenCalled();

      // Schedules waitUntil when driver is redis
      await drainInServerlessIfNeeded({
        ...fakeReq,
      }, { driver: 'redis', prefix: 'test:no-pg', redisClient: failingRedis });
      expect(waitUntil).toHaveBeenCalledTimes(1);
    } finally {
      process.env.NODE_ENV = origNodeEnv;
      if (origCtx === undefined) delete globalThis[ctxSym];
      else globalThis[ctxSym] = origCtx;
    }
  });
});
