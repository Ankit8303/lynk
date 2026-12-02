import axios from 'axios';

export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '';

const api = axios.create({
  baseURL: API_BASE_URL,
  timeout: 15000,
});

export async function shortenUrl({ longUrl, alias, expiresAt, idempotencyKey, webhook }) {
  const headers = {};
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }

  const res = await api.post(
    '/api/shorten',
    {
      long_url: longUrl,
      alias: alias || undefined,
      expires_at: expiresAt || undefined,
      webhook: webhook || undefined,
    },
    { headers }
  );

  return {
    ...res.data,
    _meta: {
      idempotencyKey: idempotencyKey || null,
      replayed: res.headers['idempotency-replayed'] === 'true',
      requestId: res.headers['x-request-id'] || null,
    },
  };
}

export async function fetchAnalytics(code, ownerToken) {
  const res = await api.get(`/api/analytics/${code}`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  return res.data;
}

export async function deleteLink(code, ownerToken) {
  const res = await api.delete(`/api/links/${code}`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  return res.data;
}

export async function updateLink(code, ownerToken, updates) {
  const res = await api.patch(`/api/links/${code}`, updates, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  return res.data;
}

// Link Health Monitoring
export async function fetchLinkHealth(code, ownerToken) {
  const res = await api.get(`/api/links/${code}/health`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  return res.data;
}

export async function triggerLinkHealthCheck(code, ownerToken) {
  const res = await api.post(`/api/links/${code}/health/check`, {}, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  return res.data;
}

export async function toggleLinkMonitoring(code, ownerToken, enabled) {
  const res = await api.patch(
    `/api/links/${code}/health`,
    { monitoring_enabled: enabled },
    { headers: { Authorization: `Bearer ${ownerToken}` } }
  );
  return res.data;
}

// Webhooks
export async function fetchWebhooks(code, ownerToken) {
  const res = await api.get(`/api/links/${code}/webhooks`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  return res.data;
}

export async function createWebhook(code, ownerToken, { targetUrl, events, secret }) {
  const res = await api.post(
    `/api/links/${code}/webhooks`,
    {
      target_url: targetUrl,
      events,
      secret: secret || undefined,
    },
    { headers: { Authorization: `Bearer ${ownerToken}` } }
  );
  return res.data;
}

export async function deleteWebhook(code, ownerToken, webhookId) {
  const res = await api.delete(`/api/links/${code}/webhooks/${webhookId}`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  return res.data;
}

export async function fetchWebhookDeliveries(code, ownerToken, webhookId, status) {
  const params = status ? { status } : undefined;
  const res = await api.get(`/api/links/${code}/webhooks/${webhookId}/deliveries`, {
    params,
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  return res.data;
}

export async function retryWebhookDelivery(code, ownerToken, webhookId, deliveryId) {
  const res = await api.post(
    `/api/links/${code}/webhooks/${webhookId}/deliveries/${deliveryId}/retry`,
    {},
    { headers: { Authorization: `Bearer ${ownerToken}` } }
  );
  return res.data;
}

// Admin DLQ, Queue & Circuit Breakers
export async function fetchDlqJobs(adminKey, { status = 'unreplayed', jobType } = {}) {
  const params = { status };
  if (jobType) params.job_type = jobType;
  const res = await api.get('/api/admin/dlq', {
    params,
    headers: { Authorization: `Bearer ${adminKey}` },
  });
  return res.data;
}

export async function retryDlqJob(adminKey, dlqId) {
  const res = await api.post(
    `/api/admin/dlq/${dlqId}/retry`,
    {},
    { headers: { Authorization: `Bearer ${adminKey}` } }
  );
  return res.data;
}

export async function fetchQueueStats(adminKey) {
  const res = await api.get('/api/admin/jobs/stats', {
    headers: { Authorization: `Bearer ${adminKey}` },
  });
  return res.data;
}

export async function fetchCircuitBreakers(adminKey) {
  const res = await api.get('/api/admin/circuit-breakers', {
    headers: { Authorization: `Bearer ${adminKey}` },
  });
  return res.data;
}

export async function resetCircuitBreaker(adminKey, name) {
  const res = await api.post(
    `/api/admin/circuit-breakers/${name}/reset`,
    {},
    { headers: { Authorization: `Bearer ${adminKey}` } }
  );
  return res.data;
}

export async function triggerWorkerBatch(adminKey) {
  const res = await api.post(
    '/api/workers/process',
    {},
    { headers: { Authorization: `Bearer ${adminKey}` } }
  );
  return res.data;
}
