const { verifyToken } = require('../utils/tokenUtils');
const db = require('../db/connection');

function extractBearerToken(req) {
  const auth = req.headers['authorization'] || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

async function verifyLinkOwnership(code, req) {
  const rawToken = extractBearerToken(req);
  if (!rawToken) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  const urlResult = await db.query(
    `SELECT id, short_code, long_url, owner_token_hash, created_at, expires_at
     FROM urls
     WHERE short_code = $1 AND is_active = true`,
    [code]
  );

  if (urlResult.rows.length === 0) {
    return { ok: false, status: 404, error: 'Link not found' };
  }

  const link = urlResult.rows[0];
  const valid = await verifyToken(rawToken, link.owner_token_hash);
  if (!valid) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  return { ok: true, link };
}

module.exports = { extractBearerToken, verifyLinkOwnership };
