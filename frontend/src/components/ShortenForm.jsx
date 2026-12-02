import { useState } from 'react';
import { shortenUrl } from '../services/api';

function makeKey() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `lynk-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export default function ShortenForm({ onSuccess }) {
  const [longUrl, setLongUrl] = useState('');
  const [alias, setAlias] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState(() => makeKey());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);

  function updateField(setter, value) {
    setter(value);
    setIdempotencyKey(makeKey());
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');

    if (!longUrl.trim()) return setError('Please enter a URL');

    setLoading(true);
    try {
      const expiresIso = expiresAt ? new Date(expiresAt).toISOString() : undefined;
      const data = await shortenUrl({
        longUrl: longUrl.trim(),
        alias: alias.trim() || undefined,
        expiresAt: expiresIso,
        idempotencyKey: idempotencyKey.trim() || undefined,
      });
      onSuccess(data);
      setLongUrl('');
      setAlias('');
      setExpiresAt('');
      setIdempotencyKey(makeKey());
    } catch (err) {
      const status = err.response?.status;
      if (status && status >= 400 && status < 500) {
        setIdempotencyKey(makeKey());
      }
      setError(err.response?.data?.error || 'Something went wrong. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div>
        <label htmlFor="shorten-long-url" className="block text-[11px] font-mono uppercase tracking-[0.08em] text-ink-dim mb-1.5">
          Long URL
        </label>
        <input
          id="shorten-long-url"
          type="url"
          value={longUrl}
          onChange={(e) => updateField(setLongUrl, e.target.value)}
          placeholder="https://example.com/very-long-url-here"
          className="field-input"
          required
        />
      </div>

      <button
        type="button"
        onClick={() => setShowAdvanced((v) => !v)}
        className="text-[12px] font-mono text-ink-muted hover:text-brand-500 transition-colors"
      >
        {showAdvanced ? '− hide options' : '+ alias, expiration & idempotency'}
      </button>

      {showAdvanced && (
        <div className="space-y-3 p-3.5 rounded-lg bg-surface-elevated border border-surface-line">
          <div>
            <label htmlFor="shorten-alias" className="block text-[11px] font-mono uppercase tracking-[0.08em] text-ink-dim mb-1.5">
              Custom alias
            </label>
            <div className="flex items-center gap-2">
              <span className="text-[12px] font-mono text-ink-dim">lynk.io/</span>
              <input
                id="shorten-alias"
                type="text"
                value={alias}
                onChange={(e) => updateField(setAlias, e.target.value)}
                placeholder="my-link"
                pattern="[a-zA-Z0-9_-]{2,50}"
                title="2–50 characters: letters, numbers, underscores, hyphens only"
                className="field-input py-2"
              />
            </div>
          </div>
          <div>
            <label htmlFor="shorten-expires" className="block text-[11px] font-mono uppercase tracking-[0.08em] text-ink-dim mb-1.5">
              Expires at
            </label>
            <input
              id="shorten-expires"
              type="datetime-local"
              value={expiresAt}
              onChange={(e) => updateField(setExpiresAt, e.target.value)}
              className="field-input py-2"
            />
          </div>
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label htmlFor="shorten-idempotency" className="text-[11px] font-mono uppercase tracking-[0.08em] text-ink-dim">
                Idempotency-Key
              </label>
              <button
                type="button"
                onClick={() => setIdempotencyKey(makeKey())}
                className="text-[10px] font-mono text-ink-muted hover:text-brand-500 transition-colors"
              >
                regenerate
              </button>
            </div>
            <input
              id="shorten-idempotency"
              type="text"
              value={idempotencyKey}
              onChange={(e) => setIdempotencyKey(e.target.value)}
              placeholder="auto-generated key"
              className="field-input py-2 text-[11px]"
            />
            <p className="text-[10px] font-mono text-ink-dim mt-1">
              Re-submitting the same key &amp; payload replays the original link safely.
            </p>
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
  );
}
