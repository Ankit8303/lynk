import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { deleteLink, fetchLinkHealth, triggerLinkHealthCheck } from '../services/api';

const HEALTH_BADGE = {
  healthy: 'text-accent-green bg-accent-green/10 border-accent-green/25',
  degraded: 'text-accent-amber bg-accent-amber/10 border-accent-amber/25',
  broken: 'text-accent-rose bg-accent-rose/10 border-accent-rose/25',
  unknown: 'text-ink-dim bg-surface-elevated border-surface-line',
};

export default function LinkCard({ link, onDelete }) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [health, setHealth] = useState(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    let active = true;
    if (!link.owner_token) return;
    fetchLinkHealth(link.short_code, link.owner_token)
      .then((res) => {
        if (active) setHealth(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [link.short_code, link.owner_token]);

  async function handleHealthCheck() {
    if (!link.owner_token) return;
    setChecking(true);
    setError('');
    try {
      const res = await triggerLinkHealthCheck(link.short_code, link.owner_token);
      setHealth(res);
    } catch (err) {
      setError(err.response?.data?.error || 'Health check failed');
    } finally {
      setChecking(false);
    }
  }

  async function handleDelete() {
    if (!window.confirm('Delete this link? This cannot be undone.')) return;
    setDeleting(true);
    try {
      await deleteLink(link.short_code, link.owner_token);
      onDelete(link.short_code);
    } catch (err) {
      setError(err.response?.data?.error || 'Delete failed');
      setDeleting(false);
    }
  }

  function copyShort() {
    navigator.clipboard.writeText(link.short_url).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }

  const expired = link.expires_at && new Date(link.expires_at) < new Date();
  const healthStatus = health?.status || 'unknown';

  return (
    <div className="card p-4 hover:border-brand-500/40 transition-colors">
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 mb-1 flex-wrap">
            <a
              href={link.short_url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[13px] font-mono text-ink hover:text-brand-500 transition-colors truncate"
            >
              {link.short_url}
            </a>
            <button
              type="button"
              onClick={copyShort}
              className="shrink-0 text-[10px] font-mono text-ink-dim hover:text-ink transition-colors"
            >
              {copied ? 'copied' : 'copy'}
            </button>
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-mono ${HEALTH_BADGE[healthStatus] || HEALTH_BADGE.unknown}`}
            >
              <span>{healthStatus}</span>
              {health?.lastResponseTimeMs != null && (
                <span className="opacity-75">· {health.lastResponseTimeMs}ms</span>
              )}
            </span>
          </div>
          <p className="text-ink-muted text-[12px] truncate">{link.long_url}</p>
          <div className="mt-2 flex items-center gap-3 flex-wrap text-[10px] font-mono text-ink-dim">
            <span>created {new Date(link.created_at).toLocaleDateString()}</span>
            {link.expires_at && (
              <span className={expired ? 'text-accent-rose' : 'text-accent-amber'}>
                · {expired ? 'expired' : `expires ${new Date(link.expires_at).toLocaleDateString()}`}
              </span>
            )}
            {health?.lastFailureReason && healthStatus !== 'healthy' && (
              <span className="text-accent-rose truncate max-w-[260px]">
                · {health.lastFailureReason}
              </span>
            )}
          </div>
        </div>
        <div className="flex gap-1.5 shrink-0 flex-wrap">
          <button
            type="button"
            onClick={handleHealthCheck}
            disabled={checking || !link.owner_token}
            className="btn-secondary py-1.5 px-2.5 text-[11px] font-mono disabled:opacity-50"
          >
            {checking ? 'checking…' : 'check'}
          </button>
          <Link
            to={`/analytics/${link.short_code}`}
            state={{ ownerToken: link.owner_token }}
            className="btn-secondary py-1.5 px-2.5 text-[11px] font-mono"
          >
            stats
          </Link>
          <button
            type="button"
            onClick={handleDelete}
            disabled={deleting}
            className="px-2.5 py-1.5 rounded-lg text-[11px] font-mono text-accent-rose hover:bg-accent-rose/10 border border-accent-rose/25 transition-colors disabled:opacity-50"
          >
            {deleting ? '…' : 'delete'}
          </button>
        </div>
      </div>
      {error && (
        <p className="mt-2 text-[11px] font-mono text-accent-rose">{error}</p>
      )}
    </div>
  );
}
