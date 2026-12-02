import { useState } from 'react';
import { Link } from 'react-router-dom';
import { QRCodeSVG } from 'qrcode.react';
import { shortenUrl } from '../../services/api';
import { useLocalLinks } from '../../hooks/useLocalLinks';
import { copyToClipboard } from '../../utils/clipboard';

function makeIdempotencyKey() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `hero-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export default function HeroShortener() {
  const [longUrl, setLongUrl] = useState('');
  const [customSlug, setCustomSlug] = useState('');
  const [showSlug, setShowSlug] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState(() => makeIdempotencyKey());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [copied, setCopied] = useState(false);
  const [tokenCopied, setTokenCopied] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const { links, saveLink } = useLocalLinks();

  async function handleShorten(e) {
    e.preventDefault();
    setError('');
    if (!longUrl.trim()) return setError('Please enter a URL');

    setLoading(true);
    try {
      const data = await shortenUrl({
        longUrl: longUrl.trim(),
        alias: customSlug.trim() || undefined,
        idempotencyKey,
      });
      setResult(data);
      saveLink({
        short_code: data.short_code,
        short_url: data.short_url,
        long_url: data.long_url,
        owner_token: data.owner_token,
        created_at: data.created_at,
        expires_at: data.expires_at,
      });
    } catch (err) {
      const status = err.response?.status;
      if (status && status >= 400 && status < 500) {
        setIdempotencyKey(makeIdempotencyKey());
      }
      setError(err.response?.data?.error || 'Could not reach the API. Is the backend running?');
    } finally {
      setLoading(false);
    }
  }

  async function copyText(value, setter) {
    const ok = await copyToClipboard(value);
    if (ok) {
      setter(true);
      setTimeout(() => setter(false), 1800);
    }
  }

  function reset() {
    setResult(null);
    setError('');
    setCopied(false);
    setTokenCopied(false);
    setShowQr(false);
    setLongUrl('');
    setCustomSlug('');
    setShowSlug(false);
    setIdempotencyKey(makeIdempotencyKey());
  }

  const recent = links.slice(0, 3);

  return (
    <div className="space-y-4">
      <div className="studio-panel overflow-hidden">
        {/* Card header */}
        <div className="px-5 py-3.5 bg-surface-elevated border-b border-surface-line flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-[12px] font-semibold text-ink">
              {result ? 'Link ready' : 'Create a short link'}
            </span>
            {result?._meta?.replayed && (
              <span className="px-2 py-0.5 rounded-full bg-accent-teal/10 border border-accent-teal/25 text-[10px] font-mono text-accent-teal">
                idempotent replay
              </span>
            )}
          </div>
          <span className="text-[11px] font-mono text-ink-dim">
            {result ? `/${result.short_code}` : 'POST /api/shorten'}
          </span>
        </div>

        <div className="p-5 sm:p-6">
          {!result ? (
            <form onSubmit={handleShorten} className="space-y-4">
              <div>
                <label
                  htmlFor="hero-long-url"
                  className="block text-[11px] font-mono uppercase tracking-[0.08em] text-ink-dim mb-1.5"
                >
                  Destination URL
                </label>
                <input
                  id="hero-long-url"
                  type="url"
                  value={longUrl}
                  onChange={(e) => {
                    setLongUrl(e.target.value);
                    setIdempotencyKey(makeIdempotencyKey());
                  }}
                  disabled={loading}
                  placeholder="https://example.com/your-long-url"
                  className="field-input"
                  required
                />
              </div>

              {!showSlug ? (
                <button
                  type="button"
                  onClick={() => setShowSlug(true)}
                  className="text-[12px] font-mono text-ink-muted hover:text-brand-500 transition-colors"
                >
                  + add custom alias
                </button>
              ) : (
                <div className="p-3 rounded-lg bg-surface-elevated border border-surface-line space-y-2 animate-fade-in">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="hero-custom-slug"
                      className="text-[11px] font-mono uppercase tracking-[0.08em] text-ink-dim"
                    >
                      Custom alias
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        setShowSlug(false);
                        setCustomSlug('');
                        setIdempotencyKey(makeIdempotencyKey());
                      }}
                      className="text-[11px] font-mono text-ink-dim hover:text-ink transition-colors"
                    >
                      remove
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[12px] font-mono text-ink-dim shrink-0">lynk.io/</span>
                    <input
                      id="hero-custom-slug"
                      type="text"
                      value={customSlug}
                      onChange={(e) => {
                        setCustomSlug(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ''));
                        setIdempotencyKey(makeIdempotencyKey());
                      }}
                      placeholder="launch-day"
                      maxLength={50}
                      autoFocus
                      className="field-input py-2"
                    />
                  </div>
                </div>
              )}

              {error && (
                <div role="alert" className="text-[12px] font-mono text-accent-rose bg-accent-rose/10 border border-accent-rose/25 rounded-lg px-3 py-2">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="btn-primary w-full py-3 disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {loading ? 'Shortening…' : 'Shorten URL →'}
              </button>
            </form>
          ) : (
            <div className="space-y-4 animate-fade-in">
              <div>
                <div className="text-[11px] font-mono uppercase tracking-[0.08em] text-ink-dim mb-1.5">
                  Short URL
                </div>
                <div className="flex items-center gap-2 bg-surface-base border border-surface-line rounded-lg px-3.5 py-2.5">
                  <a
                    href={result.short_url}
                    target="_blank"
                    rel="noopener"
                    className="flex-1 text-[14px] font-mono text-ink hover:text-brand-500 truncate transition-colors"
                  >
                    {result.short_url}
                  </a>
                  <button
                    type="button"
                    onClick={() => copyText(result.short_url, setCopied)}
                    className="btn-secondary py-1 px-2.5 text-[11px] font-mono shrink-0"
                  >
                    {copied ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowQr((v) => !v)}
                  className="btn-secondary flex-1 text-[12px] font-mono"
                >
                  {showQr ? 'Hide QR code' : 'Show QR code'}
                </button>
                <Link
                  to={`/analytics/${result.short_code}`}
                  state={{ ownerToken: result.owner_token }}
                  className="btn-secondary flex-1 text-[12px] font-mono"
                >
                  View analytics →
                </Link>
              </div>

              {showQr && (
                <div className="flex justify-center p-4 bg-surface-elevated border border-surface-line rounded-lg">
                  <div className="p-3 bg-white rounded-lg border border-surface-line">
                    <QRCodeSVG value={result.short_url} size={136} />
                  </div>
                </div>
              )}

              <div className="p-3 rounded-lg bg-surface-elevated border border-surface-line space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-mono text-accent-amber">
                    Owner token (saved locally)
                  </span>
                  <button
                    type="button"
                    onClick={() => copyText(result.owner_token, setTokenCopied)}
                    className="text-[11px] font-mono text-ink-muted hover:text-ink transition-colors"
                  >
                    {tokenCopied ? 'Copied' : 'Copy token'}
                  </button>
                </div>
                <code className="block text-[11px] font-mono text-ink-muted truncate">
                  {result.owner_token}
                </code>
              </div>

              <div className="flex items-center justify-between pt-1">
                <button
                  type="button"
                  onClick={reset}
                  className="text-[12px] font-mono text-ink-muted hover:text-ink transition-colors"
                >
                  ← Shorten another
                </button>
                <Link
                  to="/dashboard"
                  className="text-[12px] font-mono text-ink-muted hover:text-ink transition-colors"
                >
                  All links →
                </Link>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Real recent links created in this browser */}
      {!result && recent.length > 0 && (
        <div className="card p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-mono uppercase tracking-[0.08em] text-ink-dim">
              Recent links
            </span>
            <Link
              to="/dashboard"
              className="text-[11px] font-mono text-ink-muted hover:text-brand-500 transition-colors"
            >
              Manage all →
            </Link>
          </div>
          <div className="divide-y divide-surface-line">
            {recent.map((link) => (
              <div key={link.short_code} className="py-2 first:pt-1 last:pb-0 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <a
                    href={link.short_url}
                    target="_blank"
                    rel="noopener"
                    className="block text-[12px] font-mono text-ink hover:text-brand-500 truncate transition-colors"
                  >
                    {link.short_url.replace(/^https?:\/\//, '')}
                  </a>
                  <span className="block text-[11px] text-ink-dim truncate">
                    {link.long_url}
                  </span>
                </div>
                <Link
                  to={`/analytics/${link.short_code}`}
                  state={{ ownerToken: link.owner_token }}
                  className="text-[11px] font-mono text-ink-muted hover:text-ink shrink-0"
                >
                  Stats
                </Link>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
