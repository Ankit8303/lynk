import { useState } from 'react';
import { shortenUrl } from '../services/api';

export default function ShortenForm({ onSuccess }) {
  const [longUrl, setLongUrl] = useState('');
  const [alias, setAlias] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');

    if (!longUrl.trim()) return setError('Please enter a URL');

    setLoading(true);
    try {
      const data = await shortenUrl({
        longUrl: longUrl.trim(),
        alias: alias.trim() || undefined,
        expiresAt: expiresAt || undefined,
      });
      onSuccess(data);
      setLongUrl('');
      setAlias('');
      setExpiresAt('');
    } catch (err) {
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
          onChange={(e) => setLongUrl(e.target.value)}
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
        {showAdvanced ? '− hide options' : '+ alias & expiration'}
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
                onChange={(e) => setAlias(e.target.value)}
                placeholder="my-link"
                pattern="[a-zA-Z0-9_-]{2,50}"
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
              onChange={(e) => setExpiresAt(e.target.value)}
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
  );
}
