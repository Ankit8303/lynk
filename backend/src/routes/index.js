const { Router } = require('express');
const { shorten, redirect, deleteLink, updateLink } = require('../controllers/urlController');
const { analytics } = require('../controllers/analyticsController');
const { root, health, ping } = require('../controllers/healthController');
const { createLimiter, redirectLimiter, mutateLimiter } = require('../middleware/rateLimiter');

const router = Router();

// Root info endpoint
router.get('/', root);
router.get('/favicon.ico', (_req, res) => res.status(204).end());

// Liveness probe — cheap, always returns 200 if the process is up (UptimeRobot, load balancers)
router.get('/health', ping);

// Readiness probe — actively probes Postgres, Redis, and the queue. Returns 503 if any dep is down.
router.get('/health/ready', health);

// API routes
router.post('/api/shorten', createLimiter, shorten);
router.get('/api/analytics/:code', createLimiter, analytics);
router.delete('/api/links/:code', mutateLimiter, deleteLink);
router.patch('/api/links/:code', mutateLimiter, updateLink);

// Redirect — must be last (catches /:code)
router.get('/:code', redirectLimiter, redirect);

module.exports = router;
