const { getRequestId, getRequestContext } = require('./requestContext');

function serializeError(err) {
  if (!err) return undefined;
  if (err instanceof Error) {
    const out = {
      name: err.name,
      message: err.message,
    };
    if (err.code) out.code = err.code;
    if (process.env.NODE_ENV !== 'production' && err.stack) {
      out.stack = err.stack;
    }
    return out;
  }
  return typeof err === 'object' ? err : { message: String(err) };
}

function writeLog(level, messageOrMeta, maybeMeta) {
  let message = '';
  let meta = {};

  if (typeof messageOrMeta === 'string') {
    message = messageOrMeta;
    if (maybeMeta && typeof maybeMeta === 'object') meta = maybeMeta;
  } else if (messageOrMeta && typeof messageOrMeta === 'object') {
    meta = messageOrMeta;
    message = meta.message || '';
  }

  const ctx = getRequestContext();
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service: 'lynk-api',
    requestId: meta.requestId ?? getRequestId(),
    ...(ctx?.endpoint ? { endpoint: ctx.endpoint } : {}),
    ...meta,
    ...(message ? { message } : {}),
  };

  if (entry.error) {
    entry.error = serializeError(entry.error);
  }

  const line = JSON.stringify(entry) + '\n';
  if (level === 'error') {
    process.stderr.write(line);
  } else {
    process.stdout.write(line);
  }
}

const logger = {
  debug: (msg, meta) => writeLog('debug', msg, meta),
  info: (msg, meta) => writeLog('info', msg, meta),
  warn: (msg, meta) => writeLog('warn', msg, meta),
  error: (msg, meta) => writeLog('error', msg, meta),
};

module.exports = { logger, serializeError };
