import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { computeBackoffMs, createJobEnvelope } = require('../src/queues/durableQueue');
const { parseDeviceType } = require('../src/queues/jobHandlers');
const { requireAdminAuth, safeEqual } = require('../src/middleware/adminAuth');

describe('Phase 2 Unit Tests', () => {
  describe('Exponential Backoff Calculation', () => {
    it('increases waiting delay exponentially across retry attempts and respects maxDelayMs', () => {
      const d1 = computeBackoffMs(1, 200, 5000, { jitter: false });
      const d2 = computeBackoffMs(2, 200, 5000, { jitter: false });
      const d3 = computeBackoffMs(3, 200, 5000, { jitter: false });
      const d10 = computeBackoffMs(10, 200, 5000, { jitter: false });

      expect(d1).toBe(200);
      expect(d2).toBe(400);
      expect(d3).toBe(800);
      expect(d10).toBe(5000);
    });

    it('adds bounded positive jitter when enabled', () => {
      for (let i = 0; i < 20; i++) {
        const d = computeBackoffMs(2, 100, 5000, { jitter: true });
        expect(d).toBeGreaterThanOrEqual(200);
        expect(d).toBeLessThanOrEqual(240);
      }
    });
  });

  describe('Job Envelope & Device Parsing', () => {
    it('assigns stable eventId and preserves correlationId', () => {
      const env = createJobEnvelope(
        'analytics.click',
        { urlId: 'url-1' },
        { eventId: 'evt-fixed', correlationId: 'corr-123', maxAttempts: 4 }
      );
      expect(env.eventId).toBe('evt-fixed');
      expect(env.payload.eventId).toBe('evt-fixed');
      expect(env.correlationId).toBe('corr-123');
      expect(env.maxAttempts).toBe(4);
      expect(env.attempts).toBe(0);
    });

    it('parses mobile, tablet, desktop, and unknown user agents', () => {
      expect(parseDeviceType('')).toBe('unknown');
      expect(parseDeviceType('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148')).toBe('mobile');
      expect(parseDeviceType('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15')).toBe('tablet');
      expect(parseDeviceType('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0')).toBe('desktop');
    });
  });

  describe('Admin Auth Middleware', () => {
    const origKey = process.env.ADMIN_API_KEY;

    beforeEach(() => {
      process.env.ADMIN_API_KEY = 'super-secret-admin-key';
    });

    afterEach(() => {
      if (origKey === undefined) delete process.env.ADMIN_API_KEY;
      else process.env.ADMIN_API_KEY = origKey;
    });

    it('validates admin credentials with constant-time comparison', async () => {
      const miniApp = express();
      miniApp.get('/admin', requireAdminAuth, (_req, res) => res.json({ ok: true }));

      const unauth = await request(miniApp).get('/admin');
      expect(unauth.status).toBe(401);

      const wrong = await request(miniApp).get('/admin').set('Authorization', 'Bearer wrong');
      expect(wrong.status).toBe(401);

      const valid = await request(miniApp).get('/admin').set('Authorization', 'Bearer super-secret-admin-key');
      expect(valid.status).toBe(200);
      expect(valid.body.ok).toBe(true);
    });

    it('returns 503 when ADMIN_API_KEY is not configured', async () => {
      delete process.env.ADMIN_API_KEY;
      const miniApp = express();
      miniApp.get('/admin', requireAdminAuth, (_req, res) => res.json({ ok: true }));

      const res = await request(miniApp).get('/admin').set('Authorization', 'Bearer anything');
      expect(res.status).toBe(503);
    });

    it('safeEqual handles mismatched lengths and types safely', () => {
      expect(safeEqual('abc', 'abc')).toBe(true);
      expect(safeEqual('abc', 'abcd')).toBe(false);
      expect(safeEqual('abc', null)).toBe(false);
    });
  });
});
