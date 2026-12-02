# Lynk 

A production-ready, fault-tolerant URL shortener featuring idempotent link creation, distributed Redis rate limiting, structured correlation logging, durable background analytics & webhook processing with exponential backoff and DLQ recovery, circuit breakers, SSRF-hardened link health monitoring, and real-time SSE analytics.

> **Note on naming:** The repository and packages are named `backend` / `frontend`, while the web application and API service are branded as **Lynk**.

---

## Key Engineering Features

1. **Idempotency-Key Support (`POST /api/shorten`):** Prevents duplicate URL creation on retries or simultaneous concurrent requests using PostgreSQL transactions, unique constraints (`idempotency_keys`), canonical payload hashing, and `Idempotency-Replayed: true` responses.
2. **Distributed Rate Limiting:** Atomic Upstash Redis sliding-window rate limits (`@upstash/ratelimit`) across all endpoints (`rl:create`, `rl:redirect`, `rl:analytics`, `rl:mutate`) with `X-RateLimit-*` and `Retry-After` headers and a per-instance fallback guard when Redis is unavailable.
3. **Structured JSON Logging & Request Correlation IDs:** Generates/propagates `X-Request-Id` across HTTP requests via `AsyncLocalStorage` into background jobs and webhook deliveries.
4. **Durable Analytics Queue:** Redirects (`302`) respond immediately after publishing click events (`event_id`) to Upstash Redis (or `@upstash/qstash` when configured, with PostgreSQL outbox fallback). Clicks are processed idempotently (`ON CONFLICT (event_id) DO NOTHING`).
5. **Exponential Backoff Retries:** Failed background jobs and webhook deliveries automatically reschedule with exponential backoff + bounded jitter (`QUEUE_BASE_DELAY_MS`, `QUEUE_MAX_DELAY_MS`, `QUEUE_MAX_ATTEMPTS`).
6. **Dead Letter Queue (DLQ) & Recovery:** Exhausted jobs move to `dead_letter_jobs` and Redis `lynk:q:dlq` with full error details and retry history, inspectable and manually replayable via `ADMIN_API_KEY`-protected APIs and `/admin/dlq`.
7. **Circuit Breaker Pattern:** Protects PostgreSQL, Upstash Redis, and outbound HTTP with `CLOSED`, `OPEN`, and `HALF-OPEN` states, fast-fail `503` responses on database outages while keeping Redis-cached redirects alive, and PostgreSQL fallback when Redis is unavailable.
8. **Link Health Monitoring (SSRF-Hardened):** Scheduled & on-demand destination checks recording status codes, latency, last success, and failure reasons with multi-failure thresholds (`degraded` -> `broken`), DNS-pinned socket lookups, private/metadata IP blocking, and manual redirect-hop validation.
9. **Real-Time Analytics via SSE:** Authenticated `GET /api/analytics/:code/stream` using Redis version counters + in-process emitters, `Last-Event-ID` reconnection, bounded Vercel streaming windows, and automatic frontend polling fallback.
10. **Reliable Webhook System:** Per-link webhook subscriptions for `link.created`, `link.clicked`, `link.deleted`, `link.expired`, `link.broken`, and `link.health_restored` with `HMAC-SHA256` signatures (`X-Lynk-Signature`), AES-256-GCM secret encryption at rest, delivery history, exponential retries, DLQ movement, and manual retry.

---

## Tech Stack

### Backend (`lynk backend`)
- **Runtime & Framework:** Node.js (`>=18.0.0`), Express `^4.19.2` (supports both Node server & Vercel Functions via `backend/api/index.js`)
- **Database:** PostgreSQL (`pg` `^8.12.0` + versioned SQL migrations in `backend/src/db/migrations/`)
- **Cache, Rate Limiting & Queue:** `@upstash/redis`, `@upstash/ratelimit`, `@upstash/qstash`
- **Security & Testing:** `helmet`, `cors`, `bcrypt`, `validator`, `nanoid`, `ua-parser-js`, `vitest`, `supertest`

### Frontend (`lynk frontend`)
- **Framework & Build:** React `^18.3.1`, Vite `^5.3.4`, React Router `^6.24.1`
- **Styling & Visualization:** Tailwind CSS `^3.4.6`, `recharts`, `qrcode.react`, `axios`

---

## Getting Started

### Prerequisites
- **Node.js** `>= 18.0.0`
- **PostgreSQL** database (e.g., Supabase)
- **Upstash Redis** instance
- *(Optional for serverless push delivery)* **Upstash QStash** credentials

### 1. Backend Setup & Database Migrations

```bash
cd backend
npm install
cp .env.example .env
```

Configure `backend/.env`, then run all SQL migrations (`001`–`005`):

```bash
npm run migrate
```

Start the API server and (optionally) the persistent background worker:

```bash
# API server (development / production)
npm run dev
npm start

# Persistent background worker runtime
npm run worker
```

### 2. Frontend Setup

```bash
cd frontend
npm install
cp .env.example .env
npm run dev
```

Frontend runs at `http://localhost:5173` and backend at `http://localhost:3001`.

### 3. Running Tests & Production Builds

```bash
# Backend unit, integration, concurrency, resilience, security & load tests
cd backend
npm test

# Frontend production bundle
cd frontend
npm run build
```

---

## Environment Variables

### Backend (`backend/.env`)

| Variable | Required | Default / Example | Description |
| :--- | :--- | :--- | :--- |
| `NODE_ENV` | Yes | `development` | `development` or `production` |
| `PORT` | No | `3001` | HTTP server port (local/Node runtime) |
| `DATABASE_URL` | Yes | `postgresql://...` | PostgreSQL connection string (use Supabase port `6543` pooling in production) |
| `UPSTASH_REDIS_REST_URL` | Yes | `https://...upstash.io` | Upstash Redis REST URL |
| `UPSTASH_REDIS_REST_TOKEN` | Yes | `...` | Upstash Redis REST token |
| `BCRYPT_SALT_ROUNDS` | No | `12` | Cost factor for `owner_token` hashing |
| `BASE_URL` | Yes | `http://localhost:3001` | Public URL used to build `short_url` |
| `FRONTEND_URL` | Yes | `http://localhost:5173` | Allowed CORS origin |
| `ADMIN_API_KEY` | Prod | strong secret | Bearer / `x-admin-key` secret for `/api/admin/*` |
| `CRON_SECRET` | Prod | strong secret | Bearer secret for `/api/cron/*` and `/api/workers/process` |
| `WEBHOOK_ENCRYPTION_KEY` | Recommended | 32+ char secret | AES-256-GCM key for encrypting stored webhook signing secrets |
| `WEBHOOK_TIMEOUT_MS` | No | `5000` | Outbound webhook request timeout |
| `QUEUE_PREFIX` | No | `lynk:q` | Redis key prefix for durable queue |
| `QUEUE_MAX_ATTEMPTS` | No | `5` | Max attempts before moving job to DLQ |
| `QUEUE_BASE_DELAY_MS` | No | `1000` | Initial exponential backoff delay |
| `QUEUE_MAX_DELAY_MS` | No | `60000` | Maximum backoff cap |
| `WORKER_POLL_INTERVAL_MS` | No | `1000` | Worker idle poll interval |
| `WORKER_BATCH_SIZE` | No | `25` | Jobs drained per batch |
| `QSTASH_TOKEN` | Optional | — | Enables Upstash QStash HTTP push delivery |
| `QSTASH_WORKER_URL` | Optional | `https://.../api/workers/qstash` | Public QStash callback endpoint |
| `QSTASH_CURRENT_SIGNING_KEY` | Optional | — | QStash signature verification key |
| `QSTASH_NEXT_SIGNING_KEY` | Optional | — | QStash rotated signature key |
| `RATE_LIMIT_*_MAX` / `_WINDOW` | No | `10/1m`, `120/1m`, `30/1m`, `5/15m` | Overrides for `CREATE`, `REDIRECT`, `ANALYTICS`, `MUTATE` |
| `CB_*` | No | `5/15s` (PG), `3/10s` (Redis), `5/30s` (HTTP) | Circuit breaker thresholds, reset timeouts, and call timeouts |
| `HEALTH_FAILURE_THRESHOLD` | No | `3` | Consecutive failures before marking a link `broken` |
| `HEALTH_CHECK_TIMEOUT_MS` | No | `5000` | Per-probe HTTP timeout |
| `HEALTH_CHECK_INTERVAL_MINUTES` | No | `15` | Minimum interval between scheduled link checks |
| `SSE_MAX_DURATION_MS` | No | `25000` | Bounded SSE connection window for Vercel compatibility |
| `SSE_POLL_INTERVAL_MS` | No | `1000` | Cross-instance Redis version check interval during SSE |
| `SSE_HEARTBEAT_MS` | No | `10000` | SSE heartbeat interval |
| `SSE_RETRY_MS` | No | `2000` | SSE client reconnect delay |

### Frontend (`frontend/.env`)
- `VITE_API_BASE_URL`: Backend API origin (e.g., `http://localhost:3001` locally, or your deployed backend URL).

---

## Frontend Routes

| Path | Page | Features |
| :--- | :--- | :--- |
| `/` | `Home` | Hero quick-shortener with idempotency key & QR code |
| `/app` | `Shorten` | Full URL shortener with custom alias, expiration, Idempotency-Key control, and trace |
| `/dashboard` | `Dashboard` | Saved local links with live health badges, one-click health check, stats, and delete |
| `/analytics/:code` | `Analytics` | Live SSE analytics stream (+ polling fallback), charts, destination health panel, and webhooks/deliveries UI |
| `/admin/dlq` | `AdminDlq` | `ADMIN_API_KEY`-protected DLQ inspection, manual retry, queue stats, and circuit-breaker dashboard |

---

## API Reference

### Health & Info
- `GET /` — API metadata and endpoints
- `GET /health` — Lightweight liveness probe
- `GET /health/ready` — Readiness probe checking PostgreSQL, Redis, queue depths, and circuit breakers (`200` or `503`)

### Links, Analytics & Health (`owner_token` Bearer Auth on protected routes)
- `POST /api/shorten` — Create short link (supports `Idempotency-Key` header and optional inline `webhook` object)
- `GET /:code` — `302` redirect (Redis cache -> PostgreSQL fallback) & durable click publish
- `PATCH /api/links/:code` *(Owner)* — Update destination URL and/or `expires_at`
- `DELETE /api/links/:code` *(Owner)* — Soft-delete link, purge cache, emit `link.deleted`
- `GET /api/analytics/:code` *(Owner)* — Analytics snapshot (also used as polling fallback)
- `GET /api/analytics/:code/stream` *(Owner)* — Real-time SSE analytics stream (`Last-Event-ID` supported)
- `GET /api/links/:code/health` *(Owner)* — Current destination health status & recent probe history
- `POST /api/links/:code/health/check` *(Owner)* — Run an immediate destination health check
- `PATCH /api/links/:code/health` *(Owner)* — Toggle `monitoring_enabled`

### Webhooks (`owner_token` Bearer Auth)
- `POST /api/links/:code/webhooks` — Register webhook (`target_url`, `events`, optional `secret`)
- `GET /api/links/:code/webhooks` — List webhooks (masked signing secret previews)
- `DELETE /api/links/:code/webhooks/:webhookId` — Delete webhook
- `GET /api/links/:code/webhooks/:webhookId/deliveries` — List delivery attempts & status history
- `POST /api/links/:code/webhooks/:webhookId/deliveries/:deliveryId/retry` — Manually retry failed/DLQ delivery

### Admin, Workers & Cron (`ADMIN_API_KEY` / `CRON_SECRET` / QStash signature)
- `GET /api/admin/dlq` — List DLQ jobs (`status`, `job_type`, `limit`, `offset`)
- `GET /api/admin/dlq/:id` — Inspect DLQ job details & retry history
- `POST /api/admin/dlq/:id/retry` — Manually replay DLQ job
- `GET /api/admin/jobs/stats` — Queue depth & job status counts
- `GET /api/admin/circuit-breakers` — Inspect circuit-breaker states & metrics
- `POST /api/admin/circuit-breakers/:name/reset` — Reset a circuit breaker
- `POST /api/workers/process` / `GET /api/cron/process-queue` — Drain pending/due retry jobs
- `POST /api/workers/qstash` — Upstash QStash verified push worker endpoint
- `GET /api/cron/health-check` — Scheduled link health checks & expired link sweep

---

## Deployment (Vercel + Supabase + Upstash)

1. **Supabase PostgreSQL:** Run `npm run migrate` against your Supabase database; use the pooled connection string (`port 6543`) for `DATABASE_URL` in production serverless environments.
2. **Backend (Vercel Functions):** Deploy `backend/` using [backend/vercel.json](backend/vercel.json) and [backend/api/index.js](backend/api/index.js). Configure `CRON_SECRET`, `ADMIN_API_KEY`, `WEBHOOK_ENCRYPTION_KEY`, `DATABASE_URL`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `BASE_URL`, `FRONTEND_URL`, and optionally `QSTASH_*`.
3. **Background Workers:** Run `npm run worker` in a persistent worker runtime, enable Upstash QStash (`QSTASH_TOKEN`, `QSTASH_WORKER_URL`), or trigger `/api/cron/process-queue` and `/api/cron/health-check`. Note: `backend/vercel.json` uses daily schedules (`0 0 * * *`, `15 0 * * *`) for Vercel Hobby plan compatibility; on Vercel Pro or an external scheduler (e.g., QStash Schedules / GitHub Actions / cron-job.org), you can trigger them every `1m` / `15m`.
4. **Frontend (Vercel):** Deploy `frontend/` with `VITE_API_BASE_URL` pointing to your backend and update the `/:code` rewrite destination in [frontend/vercel.json](frontend/vercel.json).
