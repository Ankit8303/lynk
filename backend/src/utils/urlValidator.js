const validator = require('validator');
const { isPrivateOrReservedIp } = require('./ssrfGuard');

// Private/reserved hostname patterns to block (SSRF protection)
const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /\.localhost$/i,
  /\.local$/i,
  /\.internal$/i,
];

const RESERVED_CODES = new Set([
  'api', 'health', 'metrics', 'admin', 'static', 'assets',
  'favicon.ico', 'robots.txt', 'sitemap.xml',
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm',
  'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z',
]);

const ALIAS_REGEX = /^[a-zA-Z0-9_-]{2,50}$/;

function isPrivateUrl(urlString) {
  try {
    const { hostname } = new URL(urlString);
    const cleanHost = hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (PRIVATE_HOST_PATTERNS.some((re) => re.test(cleanHost))) {
      return true;
    }
    // If hostname is an IP literal, validate against all private/reserved IPv4 & IPv6 ranges
    if (/^[\d.]+$/.test(cleanHost) || cleanHost.includes(':')) {
      return isPrivateOrReservedIp(cleanHost);
    }
    return false;
  } catch {
    return true;
  }
}

function validateLongUrl(url) {
  if (!url || typeof url !== 'string') return 'URL is required';
  if (!validator.isURL(url, { require_protocol: true, protocols: ['http', 'https'] })) {
    return 'URL must start with http:// or https://';
  }
  if (isPrivateUrl(url)) return 'URL points to a private or reserved address';
  return null;
}

function validateAlias(alias) {
  if (!alias) return null;
  if (!ALIAS_REGEX.test(alias)) {
    return 'Alias must be 2–50 characters: letters, numbers, underscores, hyphens only';
  }
  if (RESERVED_CODES.has(alias.toLowerCase())) {
    return 'This alias is reserved';
  }
  return null;
}

module.exports = { validateLongUrl, validateAlias, isPrivateUrl, RESERVED_CODES };
