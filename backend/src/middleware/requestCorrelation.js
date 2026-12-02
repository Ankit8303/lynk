const { extractOrGenerateRequestId, runWithContext } = require('../utils/requestContext');
const { logger } = require('../utils/logger');
const { getClientIp } = require('../utils/ipUtils');

function requestCorrelationMiddleware(req, res, next) {
  const requestId = extractOrGenerateRequestId(req);
  const startedAt = process.hrtime.bigint();
  const endpoint = `${req.method} ${req.originalUrl || req.url}`;

  res.setHeader('X-Request-Id', requestId);

  const context = {
    requestId,
    method: req.method,
    endpoint,
    startedAt,
  };

  runWithContext(context, () => {
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      const statusCode = res.statusCode;
      const level = statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info';

      logger[level]('HTTP request completed', {
        event: 'http.request',
        requestId,
        method: req.method,
        endpoint: req.originalUrl || req.url,
        route: req.route?.path ? `${req.baseUrl || ''}${req.route.path}` : undefined,
        statusCode,
        durationMs: Math.round(durationMs * 100) / 100,
        ip: getClientIp(req),
        ...(res.locals?.error ? { error: res.locals.error } : {}),
      });
    });

    next();
  });
}

module.exports = { requestCorrelationMiddleware };
