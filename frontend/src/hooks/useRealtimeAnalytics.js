import { useEffect, useRef, useState } from 'react';
import { API_BASE_URL, fetchAnalytics } from '../services/api';

const MAX_SSE_FAILURES = 3;
const POLL_INTERVAL_MS = 5000;

export function useRealtimeAnalytics(code, ownerToken) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [connectionStatus, setConnectionStatus] = useState('idle'); // idle | connecting | live | reconnecting | polling | error
  const [lastUpdatedAt, setLastUpdatedAt] = useState(null);

  const lastEventIdRef = useRef(null);

  useEffect(() => {
    if (!code || !ownerToken) {
      setData(null);
      setConnectionStatus('idle');
      lastEventIdRef.current = null;
      return;
    }

    let cancelled = false;
    let activeAbort = null;
    let reconnectTimer = null;
    let pollTimer = null;
    let consecutiveFailures = 0;

    async function loadInitialAndPoll(showLoader) {
      if (showLoader) setLoading(true);
      try {
        const result = await fetchAnalytics(code, ownerToken);
        if (!cancelled) {
          setData(result);
          setError('');
          setLastUpdatedAt(new Date().toISOString());
        }
      } catch (err) {
        if (!cancelled) {
          setError(err.response?.data?.error || 'Failed to load analytics');
        }
      } finally {
        if (!cancelled && showLoader) setLoading(false);
      }
    }

    function startPollingFallback() {
      if (cancelled) return;
      setConnectionStatus('polling');
      loadInitialAndPoll(!data);
      pollTimer = setInterval(() => {
        loadInitialAndPoll(false);
      }, POLL_INTERVAL_MS);
    }

    async function connectSse() {
      if (cancelled) return;

      if (typeof ReadableStream === 'undefined') {
        startPollingFallback();
        return;
      }

      setConnectionStatus(lastEventIdRef.current ? 'reconnecting' : 'connecting');
      const controller = new AbortController();
      activeAbort = controller;

      try {
        const headers = {
          Authorization: `Bearer ${ownerToken}`,
          Accept: 'text/event-stream',
        };
        if (lastEventIdRef.current) {
          headers['Last-Event-ID'] = lastEventIdRef.current;
        }

        const res = await fetch(`${API_BASE_URL}/api/analytics/${code}/stream`, {
          headers,
          signal: controller.signal,
        });

        if (res.status === 401 || res.status === 404) {
          const body = await res.json().catch(() => ({}));
          if (!cancelled) {
            setError(body.error || 'Unauthorized');
            setLoading(false);
            setConnectionStatus('error');
          }
          return;
        }

        if (!res.ok || !res.body) {
          throw new Error(`SSE HTTP ${res.status}`);
        }

        consecutiveFailures = 0;
        if (!cancelled) {
          setConnectionStatus('live');
          setLoading(false);
          setError('');
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let retryMs = 2000;

        while (!cancelled) {
          const { value, done } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() || '';

          for (const frame of frames) {
            if (!frame.trim()) continue;
            let eventType = 'message';
            let eventId = null;
            let rawData = '';

            for (const line of frame.split('\n')) {
              if (line.startsWith('retry:')) {
                const parsedRetry = parseInt(line.slice(6).trim(), 10);
                if (Number.isFinite(parsedRetry) && parsedRetry > 0) retryMs = parsedRetry;
              } else if (line.startsWith('id:')) {
                eventId = line.slice(3).trim();
              } else if (line.startsWith('event:')) {
                eventType = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                rawData += line.slice(5).trim();
              }
            }

            if (eventId) {
              lastEventIdRef.current = eventId;
            }

            if (eventType === 'analytics' && rawData) {
              try {
                const parsed = JSON.parse(rawData);
                if (!cancelled) {
                  setData(parsed);
                  setLastUpdatedAt(parsed.updatedAt || new Date().toISOString());
                  setError('');
                }
              } catch {
                // ignore malformed frame
              }
            } else if (eventType === 'reconnect' && !cancelled) {
              setConnectionStatus('reconnecting');
            }
          }
        }

        if (!cancelled) {
          setConnectionStatus('reconnecting');
          reconnectTimer = setTimeout(connectSse, retryMs);
        }
      } catch (err) {
        if (cancelled || err.name === 'AbortError') return;
        consecutiveFailures++;
        if (consecutiveFailures >= MAX_SSE_FAILURES) {
          startPollingFallback();
        } else {
          setConnectionStatus('reconnecting');
          reconnectTimer = setTimeout(connectSse, 1500 * consecutiveFailures);
        }
      }
    }

    setLoading(true);
    setError('');
    connectSse();

    return () => {
      cancelled = true;
      if (activeAbort) activeAbort.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pollTimer) clearInterval(pollTimer);
    };
  }, [code, ownerToken]);

  async function refresh() {
    if (!code || !ownerToken) return;
    try {
      const result = await fetchAnalytics(code, ownerToken);
      setData(result);
      setLastUpdatedAt(new Date().toISOString());
      setError('');
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to refresh analytics');
    }
  }

  return {
    data,
    loading,
    error,
    connectionStatus,
    lastUpdatedAt,
    refresh,
  };
}
