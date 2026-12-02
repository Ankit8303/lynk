const { logger } = require('../utils/logger');

function errorHandler(err, req, res, next) {
  if (err.code === '23505') {
    return res.status(409).json({ error: 'This alias is already taken' });
  }

  if (err.name === 'CircuitOpenError' || err.code === 'ECIRCUITOPEN') {
    const retryAfterSec = Math.max(1, Math.ceil((err.retryAfterMs || 5000) / 1000));
    res.setHeader('Retry-After', String(retryAfterSec));
    res.locals.error = { name: err.name, message: err.message, code: err.code };
    logger.warn('Request rejected by open circuit breaker', {
      event: 'http.circuit_open',
      breaker: err.breakerName,
      retryAfterSec,
    });
    return res.status(503).json({
      error: 'Service temporarily unavailable, please retry shortly.',
      dependency: err.breakerName,
    });
  }

  const status = err.status || err.statusCode || 500;
  const message = status < 500 ? err.message : 'Internal server error';

  res.locals.error = { name: err.name, message: err.message, code: err.code };

  if (status >= 500) {
    logger.error('Unhandled server error', {
      event: 'http.error',
      statusCode: status,
      error: err,
    });
  }

  res.status(status).json({ error: message });
}

module.exports = { errorHandler };
