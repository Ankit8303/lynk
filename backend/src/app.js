const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const routes = require('./routes');
const { requestCorrelationMiddleware } = require('./middleware/requestCorrelation');
const { errorHandler } = require('./middleware/errorHandler');

const app = express();

// Trust proxy for correct IP detection behind Render/Vercel
app.set('trust proxy', 1);

// Request correlation ID & structured HTTP access logging
app.use(requestCorrelationMiddleware);

// Security headers
app.use(
  helmet({
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
  })
);

// CORS
const envOrigins = [process.env.FRONTEND_URL, process.env.CORS_ORIGIN]
  .filter(Boolean)
  .flatMap((val) => val.split(','))
  .map((origin) => origin.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const allowedOrigins = [
  ...new Set([
    ...envOrigins,
    ...(process.env.NODE_ENV !== 'production'
      ? ['http://localhost:5173', 'http://localhost:3000']
      : []),
  ]),
];

const isLocalDevOrigin = (origin) =>
  process.env.NODE_ENV !== 'production' &&
  /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);

app.use(
  cors({
    origin: (origin, cb) => {
      const normalized = origin ? origin.replace(/\/+$/, '') : '';
      if (!origin || allowedOrigins.includes(normalized) || isLocalDevOrigin(normalized)) {
        return cb(null, true);
      }
      cb(new Error('Not allowed by CORS'));
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Admin-Key',
      'Idempotency-Key',
      'X-Request-Id',
      'Last-Event-ID',
      'Cache-Control',
    ],
    exposedHeaders: [
      'X-Request-Id',
      'Idempotency-Replayed',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'Retry-After',
    ],
  })
);

app.use(express.json({ limit: '10kb' }));

// Routes
app.use(routes);

// Global error handler
app.use(errorHandler);

module.exports = app;
