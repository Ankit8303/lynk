-- Migration 003: Durable Analytics Queue, Retry Tracking, and Dead Letter Queue

-- Idempotent analytics processing via stable event_id
ALTER TABLE analytics
  ADD COLUMN IF NOT EXISTS event_id uuid UNIQUE;

-- Durable job audit & retry metadata store
CREATE TABLE IF NOT EXISTS background_jobs (
  id             uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id       uuid         UNIQUE NOT NULL,
  job_type       varchar(50)  NOT NULL,
  payload        jsonb        NOT NULL,
  correlation_id varchar(128),
  status         varchar(20)  NOT NULL DEFAULT 'pending'
                              CHECK (status IN ('pending', 'processing', 'retrying', 'completed', 'dlq')),
  attempts       integer      NOT NULL DEFAULT 0,
  max_attempts   integer      NOT NULL DEFAULT 5,
  next_run_at    timestamptz  NOT NULL DEFAULT now(),
  last_error     text,
  retry_history  jsonb        NOT NULL DEFAULT '[]'::jsonb,
  completed_at   timestamptz,
  created_at     timestamptz  NOT NULL DEFAULT now(),
  updated_at     timestamptz  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_background_jobs_status_next_run
  ON background_jobs(status, next_run_at);

-- Separate Dead Letter Queue (DLQ) for exhausted jobs
CREATE TABLE IF NOT EXISTS dead_letter_jobs (
  id              uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  original_job_id uuid,
  event_id        uuid         NOT NULL,
  job_type        varchar(50)  NOT NULL,
  payload         jsonb        NOT NULL,
  correlation_id  varchar(128),
  attempts        integer      NOT NULL,
  max_attempts    integer      NOT NULL,
  error_message   text         NOT NULL,
  error_stack     text,
  retry_history   jsonb        NOT NULL DEFAULT '[]'::jsonb,
  failed_at       timestamptz  NOT NULL DEFAULT now(),
  replayed_at     timestamptz,
  replay_count    integer      NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_dlq_job_type_failed_at
  ON dead_letter_jobs(job_type, failed_at DESC);

CREATE INDEX IF NOT EXISTS idx_dlq_unreplayed
  ON dead_letter_jobs(failed_at DESC)
  WHERE replayed_at IS NULL;
