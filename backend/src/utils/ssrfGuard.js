const dns = require('dns').promises;
const net = require('net');
const http = require('http');
const https = require('https');

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
]);

function ipv4ToInt(ip) {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function inCidr4(ipInt, baseIp, maskBits) {
  const baseInt = ipv4ToInt(baseIp);
  const mask = maskBits === 0 ? 0 : (~0 << (32 - maskBits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

function isPrivateOrReservedIpv4(ip) {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return true;

  return (
    inCidr4(ipInt, '0.0.0.0', 8) ||       // "This" network
    inCidr4(ipInt, '10.0.0.0', 8) ||      // RFC1918
    inCidr4(ipInt, '100.64.0.0', 10) ||   // Shared Address Space / CGNAT
    inCidr4(ipInt, '127.0.0.0', 8) ||     // Loopback
    inCidr4(ipInt, '169.254.0.0', 16) ||  // Link-local / Cloud metadata
    inCidr4(ipInt, '172.16.0.0', 12) ||   // RFC1918
    inCidr4(ipInt, '192.0.0.0', 24) ||    // IETF Protocol Assignments
    inCidr4(ipInt, '192.168.0.0', 16) ||  // RFC1918
    inCidr4(ipInt, '198.18.0.0', 15) ||   // Benchmarking
    inCidr4(ipInt, '224.0.0.0', 4) ||     // Multicast
    inCidr4(ipInt, '240.0.0.0', 4)        // Reserved / Broadcast
  );
}

function normalizeIpv6(ip) {
  return ip.toLowerCase().split('%')[0];
}

function extractMappedIpv4(ipv6) {
  const norm = normalizeIpv6(ipv6);
  // Dotted form: ::ffff:127.0.0.1 or ::127.0.0.1
  const dottedMatch = norm.match(/^(?:::(?:ffff:)?|0:0:0:0:0:(?:ffff|0):)(\d+\.\d+\.\d+\.\d+)$/i);
  if (dottedMatch) return dottedMatch[1];

  // Hex form: ::ffff:7f00:1
  const hexMatch = norm.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hexMatch) {
    const hi = parseInt(hexMatch[1], 16);
    const lo = parseInt(hexMatch[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function isPrivateOrReservedIp(rawIp) {
  if (!rawIp || typeof rawIp !== 'string') return true;
  const ip = normalizeIpv6(rawIp.replace(/^\[|\]$/g, ''));
  const family = net.isIP(ip);

  if (family === 4) {
    return isPrivateOrReservedIpv4(ip);
  }

  if (family === 6) {
    if (ip === '::' || ip === '::1') return true;

    const mappedV4 = extractMappedIpv4(ip);
    if (mappedV4) return isPrivateOrReservedIpv4(mappedV4);

    // Unique local (fc00::/7 => fc.. or fd..)
    if (/^f[cd][0-9a-f]{2}:/i.test(ip) || /^f[cd][0-9a-f]{0,2}$/i.test(ip)) return true;
    // Link-local (fe80::/10 => fe80..febf)
    if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true;
    // Multicast (ff00::/8)
    if (/^ff[0-9a-f]{2}:/i.test(ip)) return true;

    return false;
  }

  return true;
}

class SsrfBlockedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SsrfBlockedError';
    this.code = 'ESSRFBLOCKED';
    this.statusCode = 400;
  }
}

function validateExternalUrlSyntax(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new SsrfBlockedError('Invalid URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfBlockedError('Only http:// and https:// URLs are allowed');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname) {
    throw new SsrfBlockedError('URL hostname is missing');
  }

  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new SsrfBlockedError(`Blocked private or internal hostname: ${hostname}`);
  }

  return { parsed, hostname };
}

async function resolveAndValidateTarget(urlString, { allowPrivateInTest = false } = {}) {
  const { parsed, hostname } = validateExternalUrlSyntax(urlString);

  if (allowPrivateInTest && process.env.NODE_ENV === 'test') {
    const ipFamily = net.isIP(hostname);
    if (ipFamily) {
      return { parsed, address: hostname, family: ipFamily };
    }
    const looked = await dns.lookup(hostname);
    return { parsed, address: looked.address, family: looked.family };
  }

  const ipFamily = net.isIP(hostname);
  if (ipFamily) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new SsrfBlockedError(`Blocked private/reserved IP address: ${hostname}`);
    }
    return { parsed, address: hostname, family: ipFamily };
  }

  let addresses;
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch (err) {
    const dnsErr = new Error(`DNS lookup failed for ${hostname}: ${err.message}`);
    dnsErr.code = err.code || 'EDNSLOOKUP';
    throw dnsErr;
  }

  if (!addresses || addresses.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${hostname}`);
  }

  for (const entry of addresses) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new SsrfBlockedError(`Hostname ${hostname} resolved to private/reserved IP ${entry.address}`);
    }
  }

  return { parsed, address: addresses[0].address, family: addresses[0].family };
}

function singlePinnedRequest(targetUrl, resolved, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    timeoutMs = 5000,
    maxResponseBytes = 65536,
  } = options;

  const isHttps = resolved.parsed.protocol === 'https:';
  const transport = isHttps ? https : http;

  return new Promise((resolve, reject) => {
    const req = transport.request(
      targetUrl,
      {
        method,
        headers,
        timeout: timeoutMs,
        // Pin socket to the already-validated IP address (prevents DNS rebinding)
        lookup: (_hostname, _opts, cb) => {
          if (typeof _opts === 'function') {
            return _opts(null, resolved.address, resolved.family);
          }
          if (_opts && _opts.all) {
            return cb(null, [{ address: resolved.address, family: resolved.family }]);
          }
          return cb(null, resolved.address, resolved.family);
        },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          if (total < maxResponseBytes) {
            chunks.push(chunk.slice(0, maxResponseBytes - total));
          }
          total += chunk.length;
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      }
    );

    req.on('timeout', () => {
      const err = new Error(`Request timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });

    req.on('error', reject);

    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

async function safeHttpRequest(urlString, options = {}) {
  const {
    maxRedirects = 5,
    followRedirects = true,
    allowPrivateInTest = false,
    allowInitialPrivateInTest = false,
    ...reqOptions
  } = options;

  let currentUrl = urlString;
  let redirects = 0;

  while (true) {
    const allowPrivateThisHop = allowPrivateInTest || (allowInitialPrivateInTest && redirects === 0);
    const resolved = await resolveAndValidateTarget(currentUrl, { allowPrivateInTest: allowPrivateThisHop });
    const response = await singlePinnedRequest(currentUrl, resolved, reqOptions);

    const isRedirect =
      followRedirects &&
      [301, 302, 303, 307, 308].includes(response.statusCode) &&
      response.headers.location;

    if (!isRedirect) {
      return { ...response, finalUrl: currentUrl, redirects };
    }

    if (redirects >= maxRedirects) {
      throw new Error(`Exceeded maximum redirects (${maxRedirects})`);
    }

    currentUrl = new URL(response.headers.location, currentUrl).toString();
    redirects++;
  }
}

module.exports = {
  isPrivateOrReservedIp,
  isPrivateOrReservedIpv4,
  validateExternalUrlSyntax,
  resolveAndValidateTarget,
  safeHttpRequest,
  SsrfBlockedError,
};
