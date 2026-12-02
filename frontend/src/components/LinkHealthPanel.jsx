import { useEffect, useState } from 'react';
import {
  fetchLinkHealth,
  toggleLinkMonitoring,
  triggerLinkHealthCheck,
} from '../services/api';

const STATUS_STYLE = {
  healthy: 'text-accent-green bg-accent-green/10 border-accent-green/25',
  degraded: 'text-accent-amber bg-accent-amber/10 border-accent-amber/25',
  broken: 'text-accent-rose bg-accent-rose/10 border-accent-rose/25',
  unknown: 'text-ink-dim bg-surface-elevated border-surface-line',
};

export default function LinkHealthPanel({ code, ownerToken }) {
  const [health, setHealth] = useState(null);
  const [loading, setLoading] = useState(false);
  const [checking, setChecking] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!code || !ownerToken) return;
    let active = true;
    setLoading(true);
    fetchLinkHealth(code, ownerToken)
      .then((res) => {
        if (active) {
          setHealth(res);
          setError('');
        }
      })
      .catch((err) => {
        if (active) setError(err.response?.data?.error || 'Failed to load health status');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [code, ownerToken]);

  async function handleCheckNow() {
    setChecking(true);
    setError('');
    try {
      const updated = await triggerLinkHealthCheck(code, ownerToken);
      setHealth(updated);
    } catch (err) {
      setError(err.response?.data?.error || 'Health check failed');
    } finally {
      setChecking(false);
    }
  }

  async function handleToggleMonitoring() {
    if (!health) return;
    setToggling(true);
    setError('');
    try {
      const updated = await toggleLinkMonitoring(code, ownerToken, !health.monitoringEnabled);
      setHealth(updated);
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to update monitoring');
    } finally {
      setToggling(false);
    }
  }

  const status = health?.status || 'unknown';

  return (
    <div className="card p-5 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <span className="text-[10px] font-mono uppercase tracking-[0.12em] text-ink-dim block">
            destination health monitor
          </span>
          <div className="flex items-center gap-2.5 mt-1 flex-wrap">
            <span
              className={`inline-flex items-center px-2.5 py-0.5 rounded-full border text-[11px] font-mono capitalize ${STATUS_STYLE[status] || STATUS_STYLE.unknown}`}
            >
              {status}
            </span>
            {health?.lastStatusCode != null && (
              <span className="text-[12px] font-mono text-ink-muted">
                HTTP {health.lastStatusCode}
              </span>
            )}
            {health?.lastResponseTimeMs != null && (
              <span className="text-[12px] font-mono text-ink-dim">
                {health.lastResponseTimeMs}ms
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {health && (
            <button
              type="button"
              onClick={handleToggleMonitoring}
              disabled={toggling}
              className="btn-secondary py-1.5 px-3 text-[11px] font-mono disabled:opacity-50"
            >
              {health.monitoringEnabled ? 'pause monitor' : 'enable monitor'}
            </button>
          )}
          <button
            type="button"
            onClick={handleCheckNow}
            disabled={checking || loading}
            className="btn-primary py-1.5 px-3 text-[11px] font-mono disabled:opacity-50"
          >
            {checking ? 'checking…' : 'run check'}
          </button>
        </div>
      </div>

      {error && (
        <p className="text-[12px] font-mono text-accent-rose">{error}</p>
      )}

      {health && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-[11px] font-mono bg-surface-elevated border border-surface-line rounded-lg p-3">
          <div>
            <span className="text-ink-dim block">last checked</span>
            <span className="text-ink">
              {health.lastCheckedAt ? new Date(health.lastCheckedAt).toLocaleString() : 'never'}
            </span>
          </div>
          <div>
            <span className="text-ink-dim block">last healthy</span>
            <span className="text-ink">
              {health.lastSuccessAt ? new Date(health.lastSuccessAt).toLocaleString() : 'never'}
            </span>
          </div>
          <div>
            <span className="text-ink-dim block">consecutive failures</span>
            <span className={health.consecutiveFailures > 0 ? 'text-accent-rose' : 'text-ink'}>
              {health.consecutiveFailures}
              {health.lastFailureReason ? ` (${health.lastFailureReason})` : ''}
            </span>
          </div>
        </div>
      )}

      {health?.recentChecks?.length > 0 && (
        <div className="space-y-1.5">
          <span className="text-[10px] font-mono uppercase tracking-[0.12em] text-ink-dim block">
            recent probes
          </span>
          <div className="divide-y divide-surface-line border border-surface-line rounded-lg overflow-hidden">
            {health.recentChecks.slice(0, 5).map((chk) => (
              <div
                key={chk.id}
                className="px-3 py-2 bg-surface-base flex items-center justify-between gap-3 text-[11px] font-mono"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                      chk.status === 'healthy' ? 'bg-accent-green' : 'bg-accent-rose'
                    }`}
                  />
                  <span className="text-ink">
                    {chk.http_status_code ? `HTTP ${chk.http_status_code}` : 'network error'}
                  </span>
                  {chk.failure_reason && (
                    <span className="text-accent-rose truncate">{chk.failure_reason}</span>
                  )}
                </div>
                <div className="flex items-center gap-3 shrink-0 text-ink-dim">
                  {chk.response_time_ms != null && <span>{chk.response_time_ms}ms</span>}
                  <span>{new Date(chk.checked_at).toLocaleTimeString()}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
