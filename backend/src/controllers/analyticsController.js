const { getAnalytics } = require('../services/analyticsService');
const { verifyLinkOwnership } = require('../utils/linkAuth');
const { analyticsEmitter, getAnalyticsVersion } = require('../services/analyticsEvents');
const { drainQueueBatch } = require('../queues/workerProcessor');
const { logger } = require('../utils/logger');

function intEnv(name, fallback) {
  const val = parseInt(process.env[name], 10);
  return Number.isFinite(val) && val > 0 ? val : fallback;
}

function writeSseEvent(res, { id, event, data, retry }) {
  if (res.writableEnded) return;
  let chunk = '';
  if (retry !== undefined) chunk += `retry: ${retry}\n`;
  if (id !== undefined && id !== null) chunk += `id: ${id}\n`;
  if (event) chunk += `event: ${event}\n`;
  chunk += `data: ${JSON.stringify(data)}\n\n`;
  res.write(chunk);
}

async function analytics(req, res, next) {
  try {
    const auth = await verifyLinkOwnership(req.params.code, req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    if (process.env.NODE_ENV !== 'test' && !req.app?.get('embeddedWorkerActive')) {
      await drainQueueBatch({ maxJobs: 25 }).catch(() => {});
    }

    const data = await getAnalytics(req.params.code);
    if (!data) return res.status(404).json({ error: 'Link not found' });

    res.json(data);
  } catch (err) {
    next(err);
  }
}

async function streamAnalytics(req, res, next) {
  try {
    const auth = await verifyLinkOwnership(req.params.code, req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    const shortCode = req.params.code;
    const urlId = auth.link.id;

    const maxDurationMs = Math.min(
      55000,
      Math.max(500, parseInt(req.query.maxDurationMs, 10) || intEnv('SSE_MAX_DURATION_MS', 25000))
    );
    const pollIntervalMs = Math.max(200, intEnv('SSE_POLL_INTERVAL_MS', 1000));
    const heartbeatMs = Math.max(1000, intEnv('SSE_HEARTBEAT_MS', 10000));
    const retryMs = intEnv('SSE_RETRY_MS', 2000);

    const lastEventIdRaw = req.headers['last-event-id'];
    let lastSentCursor = typeof lastEventIdRaw === 'string' && lastEventIdRaw.trim()
      ? lastEventIdRaw.trim()
      : null;

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    let checking = false;

    async function pushAnalyticsIfChanged({ forceInitial = false } = {}) {
      if (closed || checking) return;
      checking = true;
      try {
        if (process.env.NODE_ENV !== 'test' && !req.app?.get('embeddedWorkerActive')) {
          await drainQueueBatch({ maxJobs: 25 }).catch(() => {});
        }
        const [ver, data] = await Promise.all([
          getAnalyticsVersion(urlId),
          getAnalytics(shortCode),
        ]);
        if (!data || closed) return;

        const cursor = `${ver}:${data.totalClicks}`;
        if (forceInitial || cursor !== lastSentCursor) {
          lastSentCursor = cursor;
          writeSseEvent(res, {
            id: cursor,
            event: 'analytics',
            data: {
              ...data,
              version: ver,
              updatedAt: new Date().toISOString(),
            },
          });
        }
      } catch (err) {
        logger.warn('SSE analytics refresh failed', {
          event: 'analytics.sse.refresh_error',
          shortCode,
          error: err,
        });
      } finally {
        checking = false;
      }
    }

    writeSseEvent(res, {
      retry: retryMs,
      event: 'connected',
      data: {
        status: 'connected',
        shortCode,
        reconnectedFrom: lastSentCursor,
        maxDurationMs,
      },
    });

    await pushAnalyticsIfChanged({ forceInitial: lastSentCursor === null });

    const onInProcessUpdate = (evt) => {
      if (evt.urlId === urlId) {
        pushAnalyticsIfChanged();
      }
    };

    analyticsEmitter.on('update', onInProcessUpdate);

    const pollTimer = setInterval(() => {
      pushAnalyticsIfChanged();
    }, pollIntervalMs);

    const heartbeatTimer = setInterval(() => {
      writeSseEvent(res, {
        event: 'heartbeat',
        data: { ts: Date.now() },
      });
    }, heartbeatMs);

    const maxDurationTimer = setTimeout(() => {
      if (closed) return;
      writeSseEvent(res, {
        retry: retryMs,
        event: 'reconnect',
        data: { reason: 'serverless_window_elapsed', retryMs },
      });
      cleanup();
      res.end();
    }, maxDurationMs);

    function cleanup() {
      if (closed) return;
      closed = true;
      analyticsEmitter.off('update', onInProcessUpdate);
      clearInterval(pollTimer);
      clearInterval(heartbeatTimer);
      clearTimeout(maxDurationTimer);
    }

    req.on('close', cleanup);
    res.on('close', cleanup);
  } catch (err) {
    next(err);
  }
}

module.exports = { analytics, streamAnalytics };
