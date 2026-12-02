-- Migration 002: Idempotency-Key Support
CREATE TABLE IF NOT EXISTS idempotency_keys (
  idempotency_key varchar(255) NOT NULL,
  method          varchar(10)  NOT NULL,
  path            varchar(255) NOT NULL,
  request_hash    char(64)     NOT NULL,
  status          varchar(20)  NOT NULL CHECK (status IN ('in_progress', 'completed', 'failed')),
  response_status integer,
  response_body   jsonb,
  locked_at       timestamptz  NOT NULL DEFAULT now(),
  expires_at      timestamptz  NOT NULL DEFAULT (now() + interval '24 hours'),
  created_at      timestamptz  NOT NULL DEFAULT now(),
  PRIMARY KEY (idempotency_key, method, path)
);

CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency_keys(expires_at);
