const crypto = require('crypto');

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function extractToken(req) {
  const auth = req.headers['authorization'] || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const headerKey = req.headers['x-admin-key'];
  return typeof headerKey === 'string' ? headerKey.trim() : '';
}

function requireAdminAuth(req, res, next) {
  const configuredKey = process.env.ADMIN_API_KEY;
  if (!configuredKey) {
    return res.status(503).json({ error: 'Admin API is not configured' });
  }

  const provided = extractToken(req);
  if (!provided || !safeEqual(provided, configuredKey)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  next();
}

function requireCronOrAdminAuth(req, res, next) {
  const provided = extractToken(req);
  const cronSecret = process.env.CRON_SECRET;
  const adminKey = process.env.ADMIN_API_KEY;

  if (!cronSecret && !adminKey) {
    return res.status(503).json({ error: 'Worker/Cron authentication is not configured' });
  }

  const matchesCron = cronSecret && provided && safeEqual(provided, cronSecret);
  const matchesAdmin = adminKey && provided && safeEqual(provided, adminKey);

  if (!matchesCron && !matchesAdmin) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  next();
}

module.exports = { requireAdminAuth, requireCronOrAdminAuth, safeEqual };
