-- Migration 004: Link Health Monitoring

CREATE TABLE IF NOT EXISTS link_health (
  url_id                 uuid         PRIMARY KEY REFERENCES urls(id) ON DELETE CASCADE,
  monitoring_enabled     boolean      NOT NULL DEFAULT true,
  status                 varchar(20)  NOT NULL DEFAULT 'unknown'
                                      CHECK (status IN ('unknown', 'healthy', 'degraded', 'broken')),
  last_status_code       integer,
  last_response_time_ms  integer,
  consecutive_failures   integer      NOT NULL DEFAULT 0,
  last_checked_at        timestamptz,
  last_success_at        timestamptz,
  last_failure_reason    text,
  updated_at             timestamptz  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_link_health_due
  ON link_health(monitoring_enabled, last_checked_at NULLS FIRST);

CREATE TABLE IF NOT EXISTS link_health_checks (
  id               uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  url_id           uuid         NOT NULL REFERENCES urls(id) ON DELETE CASCADE,
  checked_at       timestamptz  NOT NULL DEFAULT now(),
  status           varchar(20)  NOT NULL CHECK (status IN ('healthy', 'broken')),
  http_status_code integer,
  response_time_ms integer,
  failure_reason   text
);

CREATE INDEX IF NOT EXISTS idx_link_health_checks_url_time
  ON link_health_checks(url_id, checked_at DESC);
