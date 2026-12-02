const crypto = require('crypto');
const { nanoid } = require('nanoid');

const SUPPORTED_WEBHOOK_EVENTS = [
  'link.created',
  'link.clicked',
  'link.deleted',
  'link.expired',
  'link.broken',
  'link.health_restored',
];

function generateWebhookSecret() {
  return `whsec_${nanoid(32)}`;
}

function signWebhookPayload(secret, timestampSec, rawBody) {
  const payload = `${timestampSec}.${rawBody}`;
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

function buildSignatureHeader(timestampSec, signatureHex) {
  return `t=${timestampSec},v1=${signatureHex}`;
}

function parseSignatureHeader(header) {
  if (!header || typeof header !== 'string') return null;
  const parts = header.split(',').map((p) => p.trim());
  let timestamp = null;
  let signature = null;

  for (const part of parts) {
    if (part.startsWith('t=')) {
      const parsed = parseInt(part.slice(2), 10);
      if (Number.isFinite(parsed)) timestamp = parsed;
    } else if (part.startsWith('v1=')) {
      signature = part.slice(3).trim();
    }
  }

  if (timestamp === null || !signature) return null;
  return { timestamp, signature };
}

function verifyWebhookSignature({
  secret,
  signatureHeader,
  rawBody,
  toleranceSec = 300,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) return { valid: false, reason: 'invalid_header' };

  if (Math.abs(nowSec - parsed.timestamp) > toleranceSec) {
    return { valid: false, reason: 'timestamp_out_of_tolerance' };
  }

  const expected = signWebhookPayload(secret, parsed.timestamp, rawBody);
  const actualBuf = Buffer.from(parsed.signature, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');

  if (actualBuf.length !== expectedBuf.length) {
    return { valid: false, reason: 'signature_mismatch' };
  }

  const match = crypto.timingSafeEqual(actualBuf, expectedBuf);
  return match ? { valid: true } : { valid: false, reason: 'signature_mismatch' };
}

module.exports = {
  SUPPORTED_WEBHOOK_EVENTS,
  generateWebhookSecret,
  signWebhookPayload,
  buildSignatureHeader,
  parseSignatureHeader,
  verifyWebhookSignature,
};
