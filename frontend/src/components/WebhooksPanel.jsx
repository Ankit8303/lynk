import { useEffect, useState } from 'react';
import {
  createWebhook,
  deleteWebhook,
  fetchWebhookDeliveries,
  fetchWebhooks,
  retryWebhookDelivery,
} from '../services/api';
import { copyToClipboard } from '../utils/clipboard';

const ALL_EVENTS = [
  'link.created',
  'link.clicked',
  'link.deleted',
  'link.expired',
  'link.broken',
  'link.health_restored',
];

const DELIVERY_BADGE = {
  delivered: 'text-accent-green bg-accent-green/10 border-accent-green/25',
  retrying: 'text-accent-amber bg-accent-amber/10 border-accent-amber/25',
  dlq: 'text-accent-rose bg-accent-rose/10 border-accent-rose/25',
  pending: 'text-ink-dim bg-surface-elevated border-surface-line',
};

export default function WebhooksPanel({ code, ownerToken, totalClicks }) {
  const [webhooks, setWebhooks] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const [showForm, setShowForm] = useState(false);
  const [targetUrl, setTargetUrl] = useState('');
  const [selectedEvents, setSelectedEvents] = useState(['link.clicked', 'link.broken', 'link.health_restored']);
  const [submitting, setSubmitting] = useState(false);
  const [newSecret, setNewSecret] = useState('');
  const [secretCopied, setSecretCopied] = useState(false);

  const [expandedId, setExpandedId] = useState(null);
  const [deliveriesByHook, setDeliveriesByHook] = useState({});
  const [loadingDeliveries, setLoadingDeliveries] = useState(false);
  const [retryingId, setRetryingId] = useState('');

  async function loadWebhooks() {
    if (!code || !ownerToken) return;
    setLoading(true);
    try {
      const res = await fetchWebhooks(code, ownerToken);
      setWebhooks(res.webhooks || []);
      setError('');
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to load webhooks');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setExpandedId(null);
    setDeliveriesByHook({});
    setNewSecret('');
    loadWebhooks();
  }, [code, ownerToken]);

  useEffect(() => {
    if (!expandedId) return;
    const timer = setTimeout(() => {
      loadDeliveries(expandedId);
    }, 600);
    return () => clearTimeout(timer);
  }, [totalClicks, expandedId]);

  function toggleEvent(evt) {
    setSelectedEvents((prev) =>
      prev.includes(evt) ? prev.filter((e) => e !== evt) : [...prev, evt]
    );
  }

  async function handleCreate(e) {
    e.preventDefault();
    if (!targetUrl.trim() || selectedEvents.length === 0) {
      return setError('Target URL and at least one event are required');
    }
    setSubmitting(true);
    setError('');
    try {
      const created = await createWebhook(code, ownerToken, {
        targetUrl: targetUrl.trim(),
        events: selectedEvents,
      });
      setNewSecret(created.signing_secret || '');
      setTargetUrl('');
      setShowForm(false);
      await loadWebhooks();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to register webhook');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDelete(webhookId) {
    if (!window.confirm('Delete this webhook configuration?')) return;
    try {
      await deleteWebhook(code, ownerToken, webhookId);
      if (expandedId === webhookId) setExpandedId(null);
      await loadWebhooks();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to delete webhook');
    }
  }

  async function loadDeliveries(webhookId) {
    setLoadingDeliveries(true);
    try {
      const res = await fetchWebhookDeliveries(code, ownerToken, webhookId);
      setDeliveriesByHook((prev) => ({ ...prev, [webhookId]: res.items || [] }));
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to load delivery history');
    } finally {
      setLoadingDeliveries(false);
    }
  }

  async function toggleExpand(webhookId) {
    if (expandedId === webhookId) {
      setExpandedId(null);
      return;
    }
    setExpandedId(webhookId);
    await loadDeliveries(webhookId);
  }

  async function handleRetryDelivery(webhookId, deliveryId) {
    setRetryingId(deliveryId);
    setError('');
    try {
      await retryWebhookDelivery(code, ownerToken, webhookId, deliveryId);
      await loadDeliveries(webhookId);
      setTimeout(() => {
        loadDeliveries(webhookId);
      }, 900);
    } catch (err) {
      setError(err.response?.data?.error || 'Retry failed');
    } finally {
      setRetryingId('');
    }
  }

  async function copySecret() {
    const ok = await copyToClipboard(newSecret);
    if (ok) {
      setSecretCopied(true);
      setTimeout(() => setSecretCopied(false), 1500);
    }
  }

  return (
    <div className="card p-5 space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <span className="text-[10px] font-mono uppercase tracking-[0.12em] text-ink-dim block">
            webhooks &amp; deliveries
          </span>
          <p className="text-[12px] text-ink-muted mt-0.5">
            Receive HMAC-SHA256 signed POST events with durable retries and DLQ recovery.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowForm((v) => !v)}
          className="btn-secondary py-1.5 px-3 text-[11px] font-mono"
        >
          {showForm ? 'cancel' : '+ add webhook'}
        </button>
      </div>

      {newSecret && (
        <div className="p-3.5 rounded-lg bg-surface-elevated border border-accent-amber/40 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-mono text-accent-amber">
              signing_secret — copy now (shown once)
            </span>
            <button
              type="button"
              onClick={() => setNewSecret('')}
              className="text-[10px] font-mono text-ink-dim hover:text-ink"
            >
              dismiss
            </button>
          </div>
          <div className="flex items-center gap-2">
            <code className="flex-1 font-mono text-[11px] bg-surface-base px-2.5 py-1.5 rounded border border-surface-line text-ink truncate">
              {newSecret}
            </code>
            <button type="button" onClick={copySecret} className="btn-secondary py-1 px-2.5 text-[11px] font-mono">
              {secretCopied ? 'copied' : 'copy'}
            </button>
          </div>
        </div>
      )}

      {showForm && (
        <form onSubmit={handleCreate} className="p-4 rounded-lg bg-surface-elevated border border-surface-line space-y-3">
          <div>
            <label htmlFor="webhook-target-url" className="block text-[10px] font-mono uppercase tracking-[0.08em] text-ink-dim mb-1">
              Target URL
            </label>
            <input
              id="webhook-target-url"
              type="url"
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
              placeholder="https://your-app.com/webhooks/lynk"
              className="field-input py-2"
              required
            />
          </div>

          <div>
            <span className="block text-[10px] font-mono uppercase tracking-[0.08em] text-ink-dim mb-1.5">
              Subscribed events
            </span>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {ALL_EVENTS.map((evt) => {
                const checked = selectedEvents.includes(evt);
                return (
                  <label
                    key={evt}
                    className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-[11px] font-mono cursor-pointer transition-colors ${
                      checked
                        ? 'bg-brand-500/10 border-brand-500/40 text-ink'
                        : 'bg-surface-base border-surface-line text-ink-muted'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleEvent(evt)}
                      className="accent-brand-500"
                    />
                    <span className="truncate">{evt}</span>
                  </label>
                );
              })}
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="btn-primary py-2 px-4 text-[12px] font-mono disabled:opacity-50"
          >
            {submitting ? 'Registering…' : 'Register webhook'}
          </button>
        </form>
      )}

      {error && (
        <p className="text-[12px] font-mono text-accent-rose">{error}</p>
      )}

      {loading ? (
        <p className="text-[12px] font-mono text-ink-dim py-4 text-center">loading webhooks…</p>
      ) : webhooks.length === 0 ? (
        <p className="text-[12px] font-mono text-ink-dim py-4 text-center">
          no webhooks registered for this link yet
        </p>
      ) : (
        <div className="space-y-2.5">
          {webhooks.map((hook) => {
            const isExpanded = expandedId === hook.id;
            const deliveries = deliveriesByHook[hook.id] || [];
            return (
              <div key={hook.id} className="border border-surface-line rounded-lg bg-surface-base overflow-hidden">
                <div className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="font-mono text-[12px] text-ink truncate">{hook.target_url}</div>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {hook.events.map((evt) => (
                        <span
                          key={evt}
                          className="px-1.5 py-0.5 rounded bg-surface-elevated border border-surface-line text-[10px] font-mono text-ink-muted"
                        >
                          {evt}
                        </span>
                      ))}
                      <span className="text-[10px] font-mono text-ink-dim">
                        · secret {hook.signing_secret_preview}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => toggleExpand(hook.id)}
                      className="btn-secondary py-1 px-2.5 text-[11px] font-mono"
                    >
                      {isExpanded ? 'hide deliveries' : 'deliveries'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDelete(hook.id)}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-mono text-accent-rose hover:bg-accent-rose/10 border border-accent-rose/25"
                    >
                      delete
                    </button>
                  </div>
                </div>

                {isExpanded && (
                  <div className="border-t border-surface-line bg-surface-elevated p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-mono uppercase tracking-[0.12em] text-ink-dim">
                        delivery history
                      </span>
                      <button
                        type="button"
                        onClick={() => loadDeliveries(hook.id)}
                        className="text-[10px] font-mono text-ink-muted hover:text-ink"
                      >
                        refresh
                      </button>
                    </div>

                    {loadingDeliveries ? (
                      <p className="text-[11px] font-mono text-ink-dim py-2">loading…</p>
                    ) : deliveries.length === 0 ? (
                      <p className="text-[11px] font-mono text-ink-dim py-2">no deliveries recorded yet</p>
                    ) : (
                      <div className="space-y-1.5 max-h-72 overflow-y-auto">
                        {deliveries.map((del) => (
                          <div
                            key={del.id}
                            className="p-2.5 rounded bg-surface-base border border-surface-line flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px] font-mono"
                          >
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span
                                  className={`px-1.5 py-0.5 rounded border text-[10px] ${
                                    DELIVERY_BADGE[del.status] || DELIVERY_BADGE.pending
                                  }`}
                                >
                                  {del.status}
                                </span>
                                <span className="text-ink">{del.event_type}</span>
                                <span className="text-ink-dim">
                                  attempts={del.attempt_count}
                                  {del.last_status_code ? ` · HTTP ${del.last_status_code}` : ''}
                                </span>
                              </div>
                              {del.last_error && (
                                <p className="text-[10px] text-accent-rose truncate">{del.last_error}</p>
                              )}
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <span className="text-[10px] text-ink-dim">
                                {new Date(del.created_at).toLocaleTimeString()}
                              </span>
                              {del.status !== 'delivered' && (
                                <button
                                  type="button"
                                  disabled={retryingId === del.id}
                                  onClick={() => handleRetryDelivery(hook.id, del.id)}
                                  className="btn-secondary py-1 px-2 text-[10px] font-mono disabled:opacity-50"
                                >
                                  {retryingId === del.id ? 'retrying…' : 'retry'}
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
