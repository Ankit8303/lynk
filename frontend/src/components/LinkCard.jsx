import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { deleteLink, fetchLinkHealth, triggerLinkHealthCheck, updateLink } from '../services/api';
import { copyToClipboard } from '../utils/clipboard';

const HEALTH_BADGE = {
  healthy: 'text-accent-green bg-accent-green/10 border-accent-green/25',
  degraded: 'text-accent-amber bg-accent-amber/10 border-accent-amber/25',
  broken: 'text-accent-rose bg-accent-rose/10 border-accent-rose/25',
  unknown: 'text-ink-dim bg-surface-elevated border-surface-line',
};

function toLocalDateTimeValue(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function LinkCard({ link, onUpdate, onDelete }) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [health, setHealth] = useState(null);
  const [checking, setChecking] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editUrl, setEditUrl] = useState(link.long_url);
  const [editExpiresAt, setEditExpiresAt] = useState(() => toLocalDateTimeValue(link.expires_at));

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
    if (!link.owner_token) {
      onDelete(link.short_code);
      return;
    }
    setDeleting(true);
    setError('');
    try {
      await deleteLink(link.short_code, link.owner_token);
      onDelete(link.short_code);
    } catch (err) {
      if (err.response?.status === 404) {
        onDelete(link.short_code);
        return;
      }
      setError(err.response?.data?.error || 'Delete failed');
      setDeleting(false);
    }
  }

  function startEdit() {
    setEditUrl(link.long_url);
    setEditExpiresAt(toLocalDateTimeValue(link.expires_at));
    setError('');
    setEditing((v) => !v);
  }

  async function handleSaveEdit(e) {
    e.preventDefault();
    if (!link.owner_token) return;
    if (!editUrl.trim()) return setError('Destination URL is required');
    setSaving(true);
    setError('');
    try {
      const res = await updateLink(link.short_code, link.owner_token, {
        long_url: editUrl.trim(),
        expires_at: editExpiresAt ? new Date(editExpiresAt).toISOString() : null,
      });
      onUpdate?.(link.short_code, {
        long_url: res.url.long_url,
        expires_at: res.url.expires_at,
      });
      setEditing(false);
    } catch (err) {
      setError(err.response?.data?.error || 'Update failed');
    } finally {
      setSaving(false);
    }
  }

  async function copyShort() {
    const ok = await copyToClipboard(link.short_url);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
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
              rel="noopener"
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
          <button
            type="button"
            onClick={startEdit}
            disabled={!link.owner_token}
            className="btn-secondary py-1.5 px-2.5 text-[11px] font-mono disabled:opacity-50"
          >
            {editing ? 'cancel' : 'edit'}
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
      {editing && (
        <form onSubmit={handleSaveEdit} className="mt-3 pt-3 border-t border-surface-line space-y-2.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label className="block text-[10px] font-mono uppercase tracking-[0.08em] text-ink-dim mb-1">
                Destination URL
              </label>
              <input
                type="url"
                value={editUrl}
                onChange={(e) => setEditUrl(e.target.value)}
                className="field-input py-1.5 text-[12px]"
                required
              />
            </div>
            <div>
              <label className="block text-[10px] font-mono uppercase tracking-[0.08em] text-ink-dim mb-1">
                Expires at (clear to remove)
              </label>
              <input
                type="datetime-local"
                value={editExpiresAt}
                onChange={(e) => setEditExpiresAt(e.target.value)}
                className="field-input py-1.5 text-[12px]"
              />
            </div>
          </div>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="btn-secondary py-1 px-2.5 text-[11px] font-mono"
            >
              cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="btn-primary py-1 px-3 text-[11px] font-mono disabled:opacity-50"
            >
              {saving ? 'saving…' : 'save changes'}
            </button>
          </div>
        </form>
      )}
      {error && (
        <p className="mt-2 text-[11px] font-mono text-accent-rose">{error}</p>
      )}
    </div>
  );
}
