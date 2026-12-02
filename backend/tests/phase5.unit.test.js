import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const {
  SUPPORTED_WEBHOOK_EVENTS,
  generateWebhookSecret,
  signWebhookPayload,
  buildSignatureHeader,
  verifyWebhookSignature,
} = require('../src/utils/webhookSignature');
const { encryptSecret, decryptSecret } = require('../src/services/webhookService');

describe('Phase 5 Unit Tests — Webhook Signing & Secret Security', () => {
  const origEncKey = process.env.WEBHOOK_ENCRYPTION_KEY;

  beforeEach(() => {
    process.env.WEBHOOK_ENCRYPTION_KEY = 'unit-test-encryption-key-32-bytes';
  });

  afterEach(() => {
    if (origEncKey === undefined) delete process.env.WEBHOOK_ENCRYPTION_KEY;
    else process.env.WEBHOOK_ENCRYPTION_KEY = origEncKey;
  });

  it('supports all 6 required Lynk webhook events', () => {
    expect(SUPPORTED_WEBHOOK_EVENTS).toEqual([
      'link.created',
      'link.clicked',
      'link.deleted',
      'link.expired',
      'link.broken',
      'link.health_restored',
    ]);
  });

  it('signs and verifies HMAC-SHA256 webhook payloads and rejects tampered payloads/expired timestamps', () => {
    const secret = generateWebhookSecret();
    expect(secret.startsWith('whsec_')).toBe(true);

    const rawBody = JSON.stringify({ id: 'evt-1', type: 'link.created', data: { shortCode: 'abc' } });
    const ts = 1700000000;
    const sig = signWebhookPayload(secret, ts, rawBody);
    const header = buildSignatureHeader(ts, sig);

    expect(
      verifyWebhookSignature({ secret, signatureHeader: header, rawBody, nowSec: ts + 10 })
    ).toEqual({ valid: true });

    // Tampered body fails
    expect(
      verifyWebhookSignature({
        secret,
        signatureHeader: header,
        rawBody: rawBody.replace('abc', 'xyz'),
        nowSec: ts + 10,
      })
    ).toEqual({ valid: false, reason: 'signature_mismatch' });

    // Expired timestamp fails replay protection
    expect(
      verifyWebhookSignature({
        secret,
        signatureHeader: header,
        rawBody,
        toleranceSec: 300,
        nowSec: ts + 600,
      })
    ).toEqual({ valid: false, reason: 'timestamp_out_of_tolerance' });
  });

  it('encrypts and decrypts webhook signing secrets at rest with AES-256-GCM', () => {
    const secret = generateWebhookSecret();
    const stored = encryptSecret(secret);
    expect(stored.startsWith('enc:v1:')).toBe(true);
    expect(stored).not.toContain(secret);
    expect(decryptSecret(stored)).toBe(secret);
  });
});
