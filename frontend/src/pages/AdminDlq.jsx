import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  fetchCircuitBreakers,
  fetchDlqJobs,
  fetchQueueStats,
  resetCircuitBreaker,
  retryDlqJob,
  triggerWorkerBatch,
} from '../services/api';

const BREAKER_BADGE = {
  CLOSED: 'text-accent-green bg-accent-green/10 border-accent-green/25',
  'HALF-OPEN': 'text-accent-amber bg-accent-amber/10 border-accent-amber/25',
  OPEN: 'text-accent-rose bg-accent-rose/10 border-accent-rose/25',
};

export default function AdminDlq() {
  const [adminKey, setAdminKey] = useState(() => sessionStorage.getItem('lynk_admin_key') || '');
  const [keyInput, setKeyInput] = useState('');
  const [statusFilter, setStatusFilter] = useState('unreplayed');
  const [jobTypeFilter, setJobTypeFilter] = useState('');

  const [dlqItems, setDlqItems] = useState([]);
  const [queueStats, setQueueStats] = useState(null);
  const [breakers, setBreakers] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [actionMsg, setActionMsg] = useState('');
  const [retryingId, setRetryingId] = useState('');

  async function loadAll(key = adminKey) {
    if (!key) return;
    setLoading(true);
    setError('');
    try {
      const [dlqResult, statsResult, cbResult] = await Promise.allSettled([
        fetchDlqJobs(key, { status: statusFilter, jobType: jobTypeFilter || undefined }),
        fetchQueueStats(key),
        fetchCircuitBreakers(key),
      ]);

      const errors = [];
      if (dlqResult.status === 'fulfilled') {
        setDlqItems(dlqResult.value.items || []);
      } else {
        errors.push(dlqResult.reason?.response?.data?.error || 'Failed to load DLQ jobs');
      }

      if (statsResult.status === 'fulfilled') {
        setQueueStats(statsResult.value);
      } else {
        errors.push(statsResult.reason?.response?.data?.error || 'Failed to load queue stats');
      }

      if (cbResult.status === 'fulfilled') {
        setBreakers(cbResult.value.circuitBreakers || null);
      } else {
        errors.push(cbResult.reason?.response?.data?.error || 'Failed to load circuit breakers');
      }

      if (errors.length > 0) {
        setError(errors[0]);
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (adminKey) loadAll(adminKey);
  }, [adminKey, statusFilter, jobTypeFilter]);

  function handleUnlock(e) {
    e.preventDefault();
    const trimmed = keyInput.trim();
    if (!trimmed) return;
    sessionStorage.setItem('lynk_admin_key', trimmed);
    setAdminKey(trimmed);
    setKeyInput('');
  }

  function handleLock() {
    sessionStorage.removeItem('lynk_admin_key');
    setAdminKey('');
    setDlqItems([]);
    setQueueStats(null);
    setBreakers(null);
    setError('');
  }

  async function handleRetryJob(id) {
    setRetryingId(id);
    setActionMsg('');
    setError('');
    try {
      const res = await retryDlqJob(adminKey, id);
      setActionMsg(`Re-enqueued DLQ job ${res.dlqId} (${res.jobType})`);
      await loadAll();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to retry job');
    } finally {
      setRetryingId('');
    }
  }

  async function handleDrainQueue() {
    setActionMsg('');
    setError('');
    try {
      const res = await triggerWorkerBatch(adminKey);
      setActionMsg(`Processed ${res.processed} job(s) (promoted ${res.promoted} retry item(s)).`);
      await loadAll();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to drain queue');
    }
  }

  async function handleResetBreaker(name) {
    setActionMsg('');
    setError('');
    try {
      await resetCircuitBreaker(adminKey, name);
      setActionMsg(`Circuit breaker '${name}' reset to CLOSED.`);
      await loadAll();
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to reset circuit breaker');
    }
  }

  return (
    <main className="min-h-[calc(100vh-4rem)] py-14 px-6">
      <div className="max-w-4xl mx-auto space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div>
            <Link to="/dashboard" className="inline-flex items-center text-[12px] font-mono text-ink-muted hover:text-ink transition-colors mb-3">
              ← my links
            </Link>
            <span className="section-eyebrow block">Operations</span>
            <h1 className="font-display text-[28px] sm:text-[32px] font-bold tracking-[-0.02em] text-ink leading-tight">
              Dead Letter Queue &amp; Resilience
            </h1>
          </div>
          {adminKey && (
            <div className="flex items-center gap-2 flex-wrap">
              <button type="button" onClick={handleDrainQueue} className="btn-secondary py-1.5 px-3 text-[11px] font-mono">
                drain queue
              </button>
              <button type="button" onClick={() => loadAll()} className="btn-secondary py-1.5 px-3 text-[11px] font-mono">
                refresh
              </button>
              <button type="button" onClick={handleLock} className="btn-secondary py-1.5 px-3 text-[11px] font-mono">
                lock
              </button>
            </div>
          )}
        </div>

        {!adminKey ? (
          <div className="studio-panel p-6">
            <p className="text-ink-muted text-[13px] mb-4">
              Enter your <code className="font-mono text-ink">ADMIN_API_KEY</code> to inspect failed background jobs, trigger DLQ retries, and view circuit breakers.
            </p>
            <form onSubmit={handleUnlock} className="flex flex-col sm:flex-row gap-2">
              <input
                type="password"
                value={keyInput}
                onChange={(e) => setKeyInput(e.target.value)}
                placeholder="paste ADMIN_API_KEY…"
                className="field-input py-2"
              />
              <button type="submit" className="btn-primary shrink-0">
                Unlock
              </button>
            </form>
          </div>
        ) : (
          <>
            {error && (
              <div className="card p-4 text-[12px] font-mono text-accent-rose">{error}</div>
            )}
            {actionMsg && (
              <div className="card p-4 text-[12px] font-mono text-accent-green">{actionMsg}</div>
            )}

            {queueStats && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-px bg-surface-line border border-surface-line rounded-xl overflow-hidden">
                <StatCell
                  label="pending queue"
                  value={queueStats.queue?.unavailable ? 'N/A' : (queueStats.queue?.pending ?? 0)}
                />
                <StatCell
                  label="scheduled retries"
                  value={queueStats.queue?.unavailable ? 'N/A' : (queueStats.queue?.retrying ?? 0)}
                />
                <StatCell label="dlq unreplayed" value={queueStats.dlqUnreplayed ?? 0} />
                <StatCell label="completed jobs" value={queueStats.jobsByStatus?.completed ?? 0} />
              </div>
            )}

            {breakers && (
              <div className="card p-5 space-y-3">
                <span className="text-[10px] font-mono uppercase tracking-[0.12em] text-ink-dim block">
                  circuit breakers
                </span>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {Object.entries(breakers).map(([key, b]) => (
                    <div key={key} className="p-3 rounded-lg bg-surface-elevated border border-surface-line space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[12px] text-ink">{b.name}</span>
                        <span className={`px-2 py-0.5 rounded-full border text-[10px] font-mono ${BREAKER_BADGE[b.state] || ''}`}>
                          {b.state}
                        </span>
                      </div>
                      <div className="text-[10px] font-mono text-ink-dim space-y-0.5">
                        <div>failures: {b.failureCount} / {b.failureThreshold}</div>
                        <div>ok={b.metrics?.totalSuccesses ?? 0} · err={b.metrics?.totalFailures ?? 0} · rej={b.metrics?.totalRejected ?? 0}</div>
                      </div>
                      {b.state !== 'CLOSED' && (
                        <button
                          type="button"
                          onClick={() => handleResetBreaker(key)}
                          className="btn-secondary py-1 px-2 text-[10px] font-mono w-full"
                        >
                          reset breaker
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="card p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <span className="text-[10px] font-mono uppercase tracking-[0.12em] text-ink-dim">
                  dead letter queue ({dlqItems.length})
                </span>
                <div className="flex items-center gap-2 flex-wrap">
                  <select
                    value={statusFilter}
                    onChange={(e) => setStatusFilter(e.target.value)}
                    className="field-input py-1.5 px-2.5 text-[11px] w-auto"
                  >
                    <option value="unreplayed">Unreplayed only</option>
                    <option value="all">All DLQ jobs</option>
                  </select>
                  <select
                    value={jobTypeFilter}
                    onChange={(e) => setJobTypeFilter(e.target.value)}
                    className="field-input py-1.5 px-2.5 text-[11px] w-auto"
                  >
                    <option value="">All job types</option>
                    <option value="analytics.click">analytics.click</option>
                    <option value="webhook.deliver">webhook.deliver</option>
                    <option value="cache.invalidate">cache.invalidate</option>
                  </select>
                </div>
              </div>

              {loading ? (
                <p className="text-[12px] font-mono text-ink-dim py-8 text-center">loading DLQ…</p>
              ) : dlqItems.length === 0 ? (
                <p className="text-[12px] font-mono text-ink-dim py-8 text-center">
                  no failed jobs in the dead letter queue
                </p>
              ) : (
                <div className="space-y-2.5">
                  {dlqItems.map((item) => (
                    <div key={item.id} className="p-3.5 rounded-lg bg-surface-base border border-surface-line space-y-2 font-mono text-[11px]">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="px-2 py-0.5 rounded bg-accent-rose/10 border border-accent-rose/25 text-accent-rose text-[10px]">
                            {item.job_type}
                          </span>
                          <span className="text-ink-dim">
                            attempts: {item.attempts}/{item.max_attempts}
                          </span>
                          <span className="text-ink-dim">
                            failed: {new Date(item.failed_at).toLocaleString()}
                          </span>
                          {item.replayed_at && (
                            <span className="text-accent-green">
                              replayed ({item.replay_count}x)
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={retryingId === item.id}
                          onClick={() => handleRetryJob(item.id)}
                          className="btn-secondary py-1 px-2.5 text-[11px] shrink-0 disabled:opacity-50"
                        >
                          {retryingId === item.id ? 'retrying…' : 'retry job'}
                        </button>
                      </div>
                      <p className="text-accent-rose break-all">{item.error_message}</p>
                      <details className="text-ink-dim">
                        <summary className="cursor-pointer hover:text-ink">payload &amp; retry history</summary>
                        <pre className="mt-2 p-2.5 rounded bg-surface-elevated border border-surface-line overflow-x-auto text-[10px] text-ink-muted">
                          {JSON.stringify({ eventId: item.event_id, payload: item.payload, retryHistory: item.retry_history }, null, 2)}
                        </pre>
                      </details>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </main>
  );
}

function StatCell({ label, value }) {
  return (
    <div className="bg-surface-base px-4 py-4">
      <div className="text-[10px] font-mono uppercase tracking-wider text-ink-dim">{label}</div>
      <div className="text-[22px] font-semibold tracking-tight text-ink mt-0.5 tabular-nums">
        {typeof value === 'number' ? value.toLocaleString() : value}
      </div>
    </div>
  );
}
