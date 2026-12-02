import { useEffect, useState, useMemo } from 'react';
import { useParams, useLocation, Link } from 'react-router-dom';
import {
  LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid,
  PieChart, Pie, Cell,
} from 'recharts';
import { useTheme } from '../context/ThemeContext';
import { useRealtimeAnalytics } from '../hooks/useRealtimeAnalytics';
import LinkHealthPanel from '../components/LinkHealthPanel';
import WebhooksPanel from '../components/WebhooksPanel';

const DEVICE_COLORS = {
  desktop: '#EA580C',
  mobile: '#0D9488',
  tablet: '#16A34A',
  unknown: '#78716C',
};

const CONNECTION_BADGE = {
  live: { dot: 'bg-accent-green', text: 'text-accent-green', label: 'live (sse)' },
  connecting: { dot: 'bg-accent-amber', text: 'text-accent-amber', label: 'connecting…' },
  reconnecting: { dot: 'bg-accent-amber', text: 'text-accent-amber', label: 'reconnecting…' },
  polling: { dot: 'bg-accent-teal', text: 'text-accent-teal', label: 'polling fallback' },
  error: { dot: 'bg-accent-rose', text: 'text-accent-rose', label: 'disconnected' },
  idle: { dot: 'bg-ink-dim', text: 'text-ink-dim', label: 'idle' },
};

const REGION_NAMES = typeof Intl !== 'undefined' && Intl.DisplayNames
  ? new Intl.DisplayNames(['en'], { type: 'region' })
  : null;

function formatCountry(code) {
  if (!code || code === 'Unknown') return 'Unknown / Local';
  if (/^[A-Z]{2}$/.test(code) && REGION_NAMES) {
    try {
      return `${REGION_NAMES.of(code)} (${code})`;
    } catch {
      return code;
    }
  }
  return code;
}

function findStoredToken(code) {
  try {
    const items = JSON.parse(localStorage.getItem('lynk_links') || '[]');
    const localToken = items.find((item) => item.short_code === code)?.owner_token || '';
    if (localToken) return localToken;
    return sessionStorage.getItem(`lynk_owner_token:${code}`) || '';
  } catch {
    return '';
  }
}

export default function Analytics() {
  const { code } = useParams();
  const location = useLocation();
  const { theme } = useTheme();

  const initialToken = useMemo(
    () => location.state?.ownerToken || findStoredToken(code),
    [location.state, code]
  );

  const [ownerToken, setOwnerToken] = useState(initialToken);
  const [tokenInput, setTokenInput] = useState('');

  useEffect(() => {
    setOwnerToken(initialToken);
    setTokenInput('');
  }, [initialToken, code]);

  const {
    data,
    loading,
    error,
    connectionStatus,
    lastUpdatedAt,
    refresh,
  } = useRealtimeAnalytics(code, ownerToken);

  const isDark = theme === 'dark';
  const chartGrid = isDark ? 'rgba(255,255,255,0.06)' : 'rgba(22,21,19,0.07)';
  const chartAxis = isDark ? '#2E2B27' : '#DDD7CB';
  const tooltipBg = isDark ? '#1A1917' : '#FFFFFF';
  const tooltipBorder = isDark ? '#2E2B27' : '#DDD7CB';
  const tooltipText = isDark ? '#F5F2EB' : '#161513';
  const axisTickColor = '#78716C';

  function handleTokenSubmit(e) {
    e.preventDefault();
    const trimmed = tokenInput.trim();
    if (!trimmed) return;
    try {
      sessionStorage.setItem(`lynk_owner_token:${code}`, trimmed);
    } catch {
      // ignore storage errors
    }
    setOwnerToken(trimmed);
  }

  function handleChangeToken() {
    try {
      sessionStorage.removeItem(`lynk_owner_token:${code}`);
    } catch {
      // ignore storage errors
    }
    setOwnerToken('');
    setTokenInput('');
  }

  const devicePieData = data
    ? Object.entries(data.deviceBreakdown).map(([name, value]) => ({ name, value }))
    : [];

  const statusMeta = CONNECTION_BADGE[connectionStatus] || CONNECTION_BADGE.idle;

  return (
    <main className="min-h-[calc(100vh-4rem)] py-14 px-6">
      <div className="max-w-4xl mx-auto">
        <Link to="/dashboard" className="inline-flex items-center text-[12px] font-mono text-ink-muted hover:text-ink transition-colors mb-4">
          ← my links
        </Link>

        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 mb-8">
          <div>
            <span className="section-eyebrow">Analytics</span>
            <h1 className="font-display text-[28px] sm:text-[32px] font-bold tracking-[-0.02em] text-ink leading-tight">
              <span className="font-mono text-brand-500">/{code}</span>
            </h1>
            {data && (
              <p className="text-ink-muted text-[13px] mt-1 font-mono">
                {data.totalClicks} {data.totalClicks === 1 ? 'click' : 'clicks'} total
                {lastUpdatedAt ? ` · updated ${new Date(lastUpdatedAt).toLocaleTimeString()}` : ''}
              </p>
            )}
          </div>

          {ownerToken && (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-surface-card border border-surface-line text-[11px] font-mono">
                <span className={`w-1.5 h-1.5 rounded-full ${statusMeta.dot}`} />
                <span className={statusMeta.text}>{statusMeta.label}</span>
              </span>
              <button
                type="button"
                onClick={refresh}
                className="btn-secondary py-1 px-2.5 text-[11px] font-mono"
              >
                refresh
              </button>
            </div>
          )}
        </div>

        {!ownerToken && (
          <div className="studio-panel p-5 mb-6">
            <p className="text-ink-muted text-[13px] mb-4">
              Enter your owner token to view analytics, health checks, and webhooks for this link.
            </p>
            <form onSubmit={handleTokenSubmit} className="flex gap-2">
              <input
                type="text"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="paste owner token…"
                className="field-input py-2"
              />
              <button type="submit" className="btn-primary">
                View
              </button>
            </form>
          </div>
        )}

        {error && (
          <div className="card p-4 text-[12px] font-mono text-accent-rose mb-6 flex items-center justify-between gap-3 flex-wrap">
            <span>{error}</span>
            {ownerToken && (
              <button
                type="button"
                onClick={handleChangeToken}
                className="btn-secondary py-1 px-2.5 text-[11px] font-mono shrink-0"
              >
                change owner token
              </button>
            )}
          </div>
        )}

        {loading && !data && (
          <div className="text-center py-16 text-ink-muted text-[13px] font-mono">
            loading analytics…
          </div>
        )}

        {data && (
          <div className="space-y-4">
            {/* Stat cells */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-px bg-surface-line border border-surface-line rounded-xl overflow-hidden">
              <Stat label="total clicks" value={data.totalClicks} />
              <Stat label="desktop" value={data.deviceBreakdown.desktop || 0} />
              <Stat label="mobile" value={data.deviceBreakdown.mobile || 0} />
              <Stat label="tablet" value={data.deviceBreakdown.tablet || 0} />
            </div>

            {/* Clicks over time */}
            <div className="card p-5">
              <div className="flex items-center justify-between mb-4">
                <span className="text-[10px] font-mono uppercase tracking-[0.12em] text-ink-dim">
                  clicks · last 30 days
                </span>
              </div>
              {data.clicksByDay.length > 0 ? (
                <ResponsiveContainer width="100%" height={220}>
                  <LineChart data={data.clicksByDay} margin={{ top: 4, right: 4, left: -16, bottom: 0 }}>
                    <CartesianGrid stroke={chartGrid} vertical={false} />
                    <XAxis
                      dataKey="day"
                      tick={{ fill: axisTickColor, fontSize: 10, fontFamily: 'JetBrains Mono' }}
                      tickLine={false}
                      axisLine={{ stroke: chartAxis }}
                      tickFormatter={(v) => new Date(v).toLocaleDateString('en', { month: 'short', day: 'numeric' })}
                    />
                    <YAxis
                      tick={{ fill: axisTickColor, fontSize: 10, fontFamily: 'JetBrains Mono' }}
                      tickLine={false}
                      axisLine={false}
                      allowDecimals={false}
                    />
                    <Tooltip
                      contentStyle={{
                        background: tooltipBg,
                        border: `1px solid ${tooltipBorder}`,
                        borderRadius: 6,
                        fontSize: 12,
                        fontFamily: 'JetBrains Mono',
                        color: tooltipText,
                      }}
                      labelFormatter={(v) => new Date(v).toLocaleDateString()}
                      formatter={(v) => [v, 'clicks']}
                      cursor={{ stroke: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)' }}
                    />
                    <Line
                      type="monotone"
                      dataKey="clicks"
                      stroke="#EA580C"
                      strokeWidth={2}
                      dot={{ fill: '#EA580C', strokeWidth: 0, r: data.clicksByDay.length === 1 ? 5 : 3 }}
                      activeDot={{ r: 5 }}
                    />
                  </LineChart>
                </ResponsiveContainer>
              ) : (
                <p className="text-ink-dim text-[12px] font-mono py-8 text-center">
                  no clicks yet
                </p>
              )}
            </div>

            {/* Device + Referrers */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="card p-5">
                <span className="text-[10px] font-mono uppercase tracking-[0.12em] text-ink-dim mb-4 block">
                  device breakdown
                </span>
                {devicePieData.length > 0 ? (
                  <div className="flex items-center gap-6">
                    <div className="w-[140px] h-[140px] shrink-0">
                      <ResponsiveContainer width="100%" height="100%">
                        <PieChart>
                          <Pie
                            data={devicePieData}
                            cx="50%"
                            cy="50%"
                            innerRadius={42}
                            outerRadius={62}
                            dataKey="value"
                            paddingAngle={2}
                          >
                            {devicePieData.map((entry) => (
                              <Cell key={entry.name} fill={DEVICE_COLORS[entry.name] || '#6B7280'} stroke="none" />
                            ))}
                          </Pie>
                        </PieChart>
                      </ResponsiveContainer>
                    </div>
                    <div className="flex-1 space-y-1.5 text-[12px] font-mono">
                      {devicePieData.map((d) => (
                        <div key={d.name} className="flex items-center gap-2">
                          <span className="w-2 h-2 rounded-sm" style={{ background: DEVICE_COLORS[d.name] || '#6B7280' }} />
                          <span className="text-ink flex-1 capitalize">{d.name}</span>
                          <span className="text-ink-muted tabular-nums">{d.value}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <p className="text-ink-dim text-[12px] font-mono py-8 text-center">
                    no data
                  </p>
                )}
              </div>

              <div className="card p-5">
                <span className="text-[10px] font-mono uppercase tracking-[0.12em] text-ink-dim mb-4 block">
                  top referrers (clicked from)
                </span>
                {data.topReferrers.length > 0 ? (
                  <div className="space-y-2 font-mono text-[12px]">
                    {data.topReferrers.map((r) => (
                      <div key={r.referrer} className="flex items-center justify-between gap-3">
                        <span className="text-ink truncate">{r.referrer}</span>
                        <span className="text-ink-muted tabular-nums shrink-0">{r.count}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-ink-dim text-[12px] font-mono py-8 text-center">
                    no referrers yet
                  </p>
                )}
              </div>
            </div>

            {/* Locations */}
            <div className="card p-5">
              <span className="text-[10px] font-mono uppercase tracking-[0.12em] text-ink-dim mb-4 block">
                locations
              </span>
              {data.topCountries?.length > 0 ? (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-2 font-mono text-[12px]">
                  {data.topCountries.map((c) => (
                    <div key={c.country} className="flex items-center justify-between gap-3">
                      <span className="text-ink truncate">{formatCountry(c.country)}</span>
                      <span className="text-ink-muted tabular-nums shrink-0">{c.count}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-ink-dim text-[12px] font-mono py-6 text-center">
                  no location data yet
                </p>
              )}
            </div>

            {/* Destination Health Monitor */}
            <LinkHealthPanel code={code} ownerToken={ownerToken} />

            {/* Webhooks Configuration & Delivery History */}
            <WebhooksPanel code={code} ownerToken={ownerToken} totalClicks={data.totalClicks} />
          </div>
        )}
      </div>
    </main>
  );
}

function Stat({ label, value }) {
  return (
    <div className="bg-surface-base px-4 py-4">
      <div className="text-[10px] font-mono uppercase tracking-wider text-ink-dim">{label}</div>
      <div className="text-[24px] font-semibold tracking-tight text-ink mt-0.5 tabular-nums">
        {Number(value || 0).toLocaleString()}
      </div>
    </div>
  );
}
