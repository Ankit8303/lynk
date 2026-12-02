-- Migration 005: Reliable Webhook System

ALTER TABLE urls
  ADD COLUMN IF NOT EXISTS expired_event_emitted_at timestamptz;

CREATE TABLE IF NOT EXISTS webhooks (
  id             uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  url_id         uuid         NOT NULL REFERENCES urls(id) ON DELETE CASCADE,
  target_url     text         NOT NULL,
  signing_secret text         NOT NULL,
  events         text[]       NOT NULL,
  is_active      boolean      NOT NULL DEFAULT true,
  created_at     timestamptz  NOT NULL DEFAULT now(),
  updated_at     timestamptz  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhooks_url_active
  ON webhooks(url_id, is_active);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id                 uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id           uuid         UNIQUE NOT NULL,
  webhook_id         uuid         NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  url_id             uuid         NOT NULL REFERENCES urls(id) ON DELETE CASCADE,
  event_type         varchar(40)  NOT NULL,
  payload            jsonb        NOT NULL,
  status             varchar(20)  NOT NULL DEFAULT 'pending'
                                  CHECK (status IN ('pending', 'retrying', 'delivered', 'dlq')),
  attempt_count      integer      NOT NULL DEFAULT 0,
  last_status_code   integer,
  last_response_body text,
  last_error         text,
  attempt_history    jsonb        NOT NULL DEFAULT '[]'::jsonb,
  next_attempt_at    timestamptz,
  delivered_at       timestamptz,
  created_at         timestamptz  NOT NULL DEFAULT now(),
  updated_at         timestamptz  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook_time
  ON webhook_deliveries(webhook_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_status
  ON webhook_deliveries(status, created_at DESC);
