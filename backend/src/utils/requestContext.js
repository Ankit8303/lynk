const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');

const requestStorage = new AsyncLocalStorage();

const SAFE_REQUEST_ID = /^[a-zA-Z0-9._-]{1,128}$/;

function getRequestContext() {
  return requestStorage.getStore() || null;
}

function getRequestId() {
  return requestStorage.getStore()?.requestId || null;
}

function runWithContext(context, fn) {
  return requestStorage.run(context, fn);
}

function extractOrGenerateRequestId(req) {
  const incoming = req.headers['x-request-id'] || req.headers['x-correlation-id'];
  if (typeof incoming === 'string' && SAFE_REQUEST_ID.test(incoming.trim())) {
    return incoming.trim();
  }
  return crypto.randomUUID();
}

module.exports = {
  requestStorage,
  getRequestContext,
  getRequestId,
  runWithContext,
  extractOrGenerateRequestId,
};
