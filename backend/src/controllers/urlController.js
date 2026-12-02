const crypto = require('crypto');
const { createShortUrl, resolveShortCode, deleteShortUrl, updateShortUrl } = require('../services/urlService');
const { enqueueClickEvent } = require('../queues/analyticsQueue');
const { isQStashConfigured } = require('../queues/durableQueue');
const { drainInServerlessIfNeeded } = require('../queues/workerProcessor');
const { extractBearerToken } = require('../utils/linkAuth');
const { validateLongUrl, validateAlias } = require('../utils/urlValidator');
const { hashIp, getClientIp } = require('../utils/ipUtils');
const { getRequestId } = require('../utils/requestContext');
const { logger } = require('../utils/logger');
const db = require('../db/connection');

function extractCountryCode(req) {
  const candidates = [
    req.headers['x-vercel-ip-country'],
    req.headers['cf-ipcountry'],
    req.headers['cloudfront-viewer-country'],
    req.headers['x-country-code'],
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const code = raw.trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'T1') {
      return code;
    }
  }
  return null;
}

async function shorten(req, res, next) {
  try {
    const { long_url, alias, expires_at, webhook } = req.body;

    const urlError = validateLongUrl(long_url);
    if (urlError) return res.status(400).json({ error: urlError });

    if (alias) {
      const aliasError = validateAlias(alias);
      if (aliasError) return res.status(400).json({ error: aliasError });

      const existing = await db.query(
        'SELECT id FROM urls WHERE short_code = $1 OR custom_alias = $1',
        [alias]
      );
      if (existing.rows.length > 0) {
        return res.status(409).json({ error: 'This alias is already taken' });
      }
    }

    const result = await createShortUrl({
      longUrl: long_url,
      alias: alias || null,
      expiresAt: expires_at || null,
      webhook: webhook || null,
    });

    if (webhook) {
      await drainInServerlessIfNeeded(req, {
        driver: isQStashConfigured() ? 'qstash' : 'redis',
        maxJobs: 10,
      });
    }

    const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
    const shortUrl = `${baseUrl}/${result.short_code}`;

    res.status(201).json({
      short_url: shortUrl,
      short_code: result.short_code,
      long_url: result.long_url,
      owner_token: result.ownerToken,
      created_at: result.created_at,
      expires_at: result.expires_at,
      ...(result.webhook ? { webhook: result.webhook } : {}),
    });
  } catch (err) {
    next(err);
  }
}

async function redirect(req, res, next) {
  try {
    const { code } = req.params;
    const url = await resolveShortCode(code);

    if (!url) return res.status(404).json({ error: 'Short link not found or expired' });

    // Publish click event to durable queue without blocking on DB analytics processing
    const ip = getClientIp(req);
    let enqueueResult = null;
    try {
      enqueueResult = await enqueueClickEvent({
        eventId: crypto.randomUUID(),
        urlId: url.urlId,
        shortCode: code,
        longUrl: url.longUrl,
        referrer: req.headers['referer'] || req.headers['referrer'] || null,
        userAgent: req.headers['user-agent'] || null,
        country: extractCountryCode(req),
        ipHash: hashIp(ip),
        clickedAt: new Date().toISOString(),
        correlationId: getRequestId(),
      });
    } catch (queueErr) {
      // Never block or break user redirect if queue publish transiently fails
      logger.error('Failed to enqueue click analytics event', {
        event: 'analytics.click.enqueue_failed',
        urlId: url.urlId,
        error: queueErr,
      });
    }

    if (enqueueResult) {
      await drainInServerlessIfNeeded(req, { driver: enqueueResult.driver, maxJobs: 10 });
    }

    res.redirect(302, url.longUrl);
  } catch (err) {
    next(err);
  }
}

async function deleteLink(req, res, next) {
  try {
    const { code } = req.params;
    const rawToken = extractBearerToken(req);

    if (!rawToken) return res.status(401).json({ error: 'Unauthorized' });

    const result = await deleteShortUrl(code, rawToken);

    if (result.reason === 'not_found') return res.status(404).json({ error: 'Link not found' });
    if (result.reason === 'unauthorized') return res.status(401).json({ error: 'Unauthorized' });

    await drainInServerlessIfNeeded(req, {
      driver: isQStashConfigured() ? 'qstash' : 'redis',
      maxJobs: 10,
    });

    res.json({ message: 'Link deleted successfully' });
  } catch (err) {
    next(err);
  }
}

async function updateLink(req, res, next) {
  try {
    const { code } = req.params;
    const rawToken = extractBearerToken(req);

    if (!rawToken) return res.status(401).json({ error: 'Unauthorized' });

    const { long_url, expires_at } = req.body || {};

    if (long_url !== undefined && long_url !== null) {
      const urlError = validateLongUrl(long_url);
      if (urlError) return res.status(400).json({ error: urlError });
    }

    const result = await updateShortUrl(code, rawToken, { longUrl: long_url, expiresAt: expires_at });

    if (result.reason === 'not_found') return res.status(404).json({ error: 'Link not found' });
    if (result.reason === 'unauthorized') return res.status(401).json({ error: 'Unauthorized' });

    res.json({ message: 'Link updated', url: result.url });
  } catch (err) {
    next(err);
  }
}

module.exports = { shorten, redirect, deleteLink, updateLink };
