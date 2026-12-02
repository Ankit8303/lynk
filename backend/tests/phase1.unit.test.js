import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { hashRequestBody, canonicalize } = require('../src/middleware/idempotency');
const { runWithContext, getRequestId, extractOrGenerateRequestId } = require('../src/utils/requestContext');
const { logger } = require('../src/utils/logger');

describe('Phase 1 Unit Tests', () => {
  describe('Idempotency request canonicalization & hashing', () => {
    it('produces identical hashes regardless of JSON key order', () => {
      const h1 = hashRequestBody({ long_url: 'https://example.com', alias: 'abc' });
      const h2 = hashRequestBody({ alias: 'abc', long_url: 'https://example.com' });
      expect(h1).toBe(h2);
      expect(h1).toHaveLength(64);
    });

    it('produces different hashes for different payloads', () => {
      const h1 = hashRequestBody({ long_url: 'https://example.com/1' });
      const h2 = hashRequestBody({ long_url: 'https://example.com/2' });
      expect(h1).not.toBe(h2);
    });

    it('canonicalizes nested objects and ignores undefined fields', () => {
      expect(canonicalize({ b: 2, a: undefined, c: { y: 1, x: 2 } })).toEqual({
        b: 2,
        c: { x: 2, y: 1 },
      });
    });
  });

  describe('Correlation ID & Structured JSON Logger', () => {
    it('accepts valid incoming X-Request-Id and rejects unsafe values', () => {
      const validId = extractOrGenerateRequestId({ headers: { 'x-request-id': 'req-123_abc.xyz' } });
      expect(validId).toBe('req-123_abc.xyz');

      const generated = extractOrGenerateRequestId({ headers: { 'x-request-id': 'bad id with spaces!' } });
      expect(generated).toMatch(/^[0-9a-f-]{36}$/i);
    });

    it('propagates requestId across AsyncLocalStorage and setImmediate', async () => {
      const correlationId = 'corr-async-test-001';
      const captured = await new Promise((resolve) => {
        runWithContext({ requestId: correlationId }, () => {
          setImmediate(() => {
            resolve(getRequestId());
          });
        });
      });
      expect(captured).toBe(correlationId);
    });

    it('emits structured JSON log lines containing timestamp, level, requestId, and error details', () => {
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

      try {
        runWithContext({ requestId: 'req-log-test', endpoint: 'POST /api/shorten' }, () => {
          logger.info('Created link', { event: 'url.created', shortCode: 'xyz' });
          logger.error('Failed operation', { event: 'url.failed', error: new Error('boom') });
        });

        expect(stdoutSpy).toHaveBeenCalledTimes(1);
        const infoLine = JSON.parse(stdoutSpy.mock.calls[0][0]);
        expect(infoLine).toMatchObject({
          level: 'info',
          service: 'lynk-api',
          requestId: 'req-log-test',
          endpoint: 'POST /api/shorten',
          event: 'url.created',
          shortCode: 'xyz',
          message: 'Created link',
        });
        expect(Date.parse(infoLine.timestamp)).not.toBeNaN();

        expect(stderrSpy).toHaveBeenCalledTimes(1);
        const errorLine = JSON.parse(stderrSpy.mock.calls[0][0]);
        expect(errorLine.level).toBe('error');
        expect(errorLine.requestId).toBe('req-log-test');
        expect(errorLine.error.message).toBe('boom');
      } finally {
        stdoutSpy.mockRestore();
        stderrSpy.mockRestore();
      }
    });
  });
});
