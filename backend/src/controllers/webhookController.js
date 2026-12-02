const { verifyLinkOwnership } = require('../utils/linkAuth');
const {
  registerWebhook,
  listWebhooksForUrl,
  deleteWebhook,
  listDeliveries,
  retryWebhookDelivery,
} = require('../services/webhookService');
const { drainQueueBatch, drainInServerlessIfNeeded } = require('../queues/workerProcessor');

async function createWebhookHandler(req, res, next) {
  try {
    const auth = await verifyLinkOwnership(req.params.code, req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    const { target_url: targetUrl, events, secret } = req.body || {};
    const allowPrivateInTest =
      process.env.NODE_ENV === 'test' && req.headers['x-test-allow-private'] === 'true';
    const webhook = await registerWebhook({
      urlId: auth.link.id,
      targetUrl,
      events,
      secret,
      allowPrivateInTest,
    });

    res.status(201).json(webhook);
  } catch (err) {
    next(err);
  }
}

async function listWebhooksHandler(req, res, next) {
  try {
    const auth = await verifyLinkOwnership(req.params.code, req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    const webhooks = await listWebhooksForUrl(auth.link.id);
    res.json({ webhooks });
  } catch (err) {
    next(err);
  }
}

async function deleteWebhookHandler(req, res, next) {
  try {
    const auth = await verifyLinkOwnership(req.params.code, req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    const deleted = await deleteWebhook(req.params.webhookId, auth.link.id);
    if (!deleted) return res.status(404).json({ error: 'Webhook not found' });

    res.json({ message: 'Webhook deleted' });
  } catch (err) {
    next(err);
  }
}

async function listDeliveriesHandler(req, res, next) {
  try {
    const auth = await verifyLinkOwnership(req.params.code, req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    if (process.env.NODE_ENV !== 'test' && !req.app?.get('embeddedWorkerActive')) {
      await drainQueueBatch({ maxJobs: 25 }).catch(() => {});
    }

    const { status, limit = '50', offset = '0' } = req.query;
    const parsedLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));
    const parsedOffset = Math.max(0, parseInt(offset, 10) || 0);

    const result = await listDeliveries({
      webhookId: req.params.webhookId,
      urlId: auth.link.id,
      status,
      limit: parsedLimit,
      offset: parsedOffset,
    });

    if (!result) return res.status(404).json({ error: 'Webhook not found' });
    res.json(result);
  } catch (err) {
    next(err);
  }
}

async function retryDeliveryHandler(req, res, next) {
  try {
    const auth = await verifyLinkOwnership(req.params.code, req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    const allowPrivateInTest =
      process.env.NODE_ENV === 'test' && req.headers['x-test-allow-private'] === 'true';
    const result = await retryWebhookDelivery({
      deliveryId: req.params.deliveryId,
      webhookId: req.params.webhookId,
      urlId: auth.link.id,
      allowPrivateInTest,
      queuePrefix: req.query.prefix,
    });

    if (!result.ok) return res.status(result.status).json({ error: result.error });

    await drainInServerlessIfNeeded(req, {
      driver: result.driver,
      prefix: req.query.prefix,
      maxJobs: 10,
    });

    res.json({
      message: 'Webhook delivery re-enqueued',
      deliveryId: result.deliveryId,
      eventId: result.eventId,
      driver: result.driver,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  createWebhookHandler,
  listWebhooksHandler,
  deleteWebhookHandler,
  listDeliveriesHandler,
  retryDeliveryHandler,
};
