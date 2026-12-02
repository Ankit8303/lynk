import { describe, it, expect } from 'vitest';
import http from 'http';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const {
  isPrivateOrReservedIp,
  validateExternalUrlSyntax,
  safeHttpRequest,
  SsrfBlockedError,
} = require('../src/utils/ssrfGuard');
const { validateLongUrl } = require('../src/utils/urlValidator');

describe('Phase 4 Unit Tests — SSRF Protection', () => {
  it('blocks private, loopback, link-local, metadata, CGNAT, and IPv4-mapped IPv6 addresses', () => {
    const privateIps = [
      '127.0.0.1',
      '127.255.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:7f00:1',
    ];

    for (const ip of privateIps) {
      expect(isPrivateOrReservedIp(ip), `Expected ${ip} to be blocked`).toBe(true);
    }

    const publicIps = ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111'];
    for (const ip of publicIps) {
      expect(isPrivateOrReservedIp(ip), `Expected ${ip} to be allowed`).toBe(false);
    }
  });

  it('rejects non-HTTP schemes and internal hostnames in syntax and URL validation', () => {
    expect(() => validateExternalUrlSyntax('file:///etc/passwd')).toThrow(SsrfBlockedError);
    expect(() => validateExternalUrlSyntax('ftp://example.com')).toThrow(SsrfBlockedError);
    expect(() => validateExternalUrlSyntax('http://localhost/admin')).toThrow(SsrfBlockedError);
    expect(() => validateExternalUrlSyntax('http://metadata.google.internal/computeMetadata/v1/')).toThrow(SsrfBlockedError);
    expect(() => validateExternalUrlSyntax('http://internal.local/status')).toThrow(SsrfBlockedError);

    expect(validateLongUrl('http://169.254.169.254/latest/meta-data')).toMatch(/private or reserved/i);
    expect(validateLongUrl('http://[::ffff:127.0.0.1]/admin')).toMatch(/private or reserved/i);
    expect(validateLongUrl('https://example.com/valid-path')).toBeNull();
  });

  it('blocks SSRF when an external server redirects to a private metadata address', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      // Direct private target is blocked immediately
      await expect(
        safeHttpRequest(`http://127.0.0.1:${port}/redirect-ssrf`, {
          allowPrivateInTest: false,
          followRedirects: true,
        })
      ).rejects.toThrow(SsrfBlockedError);

      // Even when hop 0 is reached, a 302 redirect to 169.254.169.254 is blocked
      await expect(
        safeHttpRequest(`http://127.0.0.1:${port}/redirect-ssrf`, {
          allowInitialPrivateInTest: true,
          followRedirects: true,
        })
      ).rejects.toThrow(/169\.254\.169\.254/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
