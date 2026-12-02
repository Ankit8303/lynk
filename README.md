# Lynk (Curlix)

A fast, full-stack URL shortener with custom aliases, link expiration, QR code generation, and privacy-preserving click analytics.

> **Note on naming:** The repository and packages are named `curlix-backend` / `curlix-frontend`, while the web application and API service are branded as **Lynk**.

---

## Features

- **Instant URL Shortening:** Generates 8-character `nanoid` short codes or accepts custom aliases (`2–50` alphanumeric characters, underscores, and hyphens).
- **Redis-First Redirects:** Resolves short links from Upstash Redis (`24h` TTL) before falling back to PostgreSQL and warming the cache.
- **Link Expiration & Lifecycle Management:** Set optional expiration timestamps (`expires_at`), update destination URLs or expirations, and soft-delete links (`is_active = false`).
- **Token-Based Ownership (No Accounts Required):** Each shortened link returns a 32-character `owner_token` (stored hashed with `bcrypt` in PostgreSQL) used as a Bearer token to view analytics, edit, or delete the link.
- **Browser Dashboard (`localStorage`):** Automatically saves created links and owner tokens in `localStorage` (`lynk_links`) for quick management on `/dashboard`, with dark/light theme support.
- **QR Code Generation:** Generates client-side SVG QR codes for any created short URL via `qrcode.react`.
- **Non-Blocking Click Analytics:** Redirect responses (`302`) return immediately while click metadata (device type parsed via `ua-parser-js`, referrer, and daily-salted IP hash) is inserted asynchronously into PostgreSQL.
- **Analytics Dashboard:** Visualizes total clicks, 30-day click trends (`LineChart`), device breakdowns (`PieChart`), and top referrers using `recharts`.

---

## Tech Stack

### Backend (`curlix-backend`)
- **Runtime & Framework:** Node.js (`>=18.0.0`), Express `^4.19.2`
- **Database:** PostgreSQL via `pg` `^8.12.0` (configured for Supabase SSL when `supabase.co`/`supabase.com` is in `DATABASE_URL`)
- **Cache & Rate Limiting:** Upstash Redis (`@upstash/redis` `^1.41.1`) & `@upstash/ratelimit` `^2.2.4`
- **Security & Validation:** `helmet`, `cors`, `bcrypt`, `validator`, `nanoid`, `ua-parser-js`

### Frontend (`curlix-frontend`)
- **Framework & Build:** React `^18.3.1`, Vite `^5.3.4`, React Router `^6.24.1`
- **Styling:** Tailwind CSS `^3.4.6`, PostCSS, Autoprefixer
- **HTTP, Charts & QR:** `axios`, `recharts`, `qrcode.react`

---

## Project Structure

```text
Curlix-main/
├── backend/
│   ├── src/
│   │   ├── app.js                  # Express app, Helmet, CORS, JSON parser, routes, error handler
│   │   ├── server.js               # Entry point (loads dotenv, starts HTTP server on PORT)
│   │   ├── controllers/
│   │   │   ├── analyticsController.js
│   │   │   ├── healthController.js
│   │   │   └── urlController.js
│   │   ├── db/
│   │   │   ├── connection.js       # PostgreSQL connection pool
│   │   │   └── schema.sql          # Tables & indexes (urls, analytics)
│   │   ├── middleware/
│   │   │   ├── errorHandler.js
│   │   │   └── rateLimiter.js      # Upstash sliding-window + in-memory redirect rate limiters
│   │   ├── queues/
│   │   │   └── analyticsQueue.js   # Async click event logging with ua-parser-js
│   │   ├── routes/
│   │   │   └── index.js            # API, health, and /:code redirect routes
│   │   ├── services/
│   │   │   ├── analyticsService.js # Aggregated click queries
│   │   │   ├── cacheService.js     # Upstash Redis get/set/delete helpers
│   │   │   └── urlService.js       # Shorten, resolve, update, and soft-delete logic
│   │   └── utils/
│   │       ├── ipUtils.js          # Client IP extraction & daily-salted SHA-256 hashing
│   │       ├── tokenUtils.js       # Owner token generation & bcrypt hashing/verification
│   │       └── urlValidator.js     # URL validation, SSRF private-IP checks, reserved aliases
│   ├── .env.example
│   └── package.json
└── frontend/
    ├── public/
    │   └── logo.png
    ├── src/
    │   ├── components/
    │   │   ├── landing/
    │   │   │   ├── Hero.jsx
    │   │   │   └── HeroShortener.jsx
    │   │   ├── LinkCard.jsx
    │   │   ├── Navbar.jsx
    │   │   ├── ShortenForm.jsx
    │   │   └── ShortUrlResult.jsx
    │   ├── context/
    │   │   └── ThemeContext.jsx
    │   ├── hooks/
    │   │   └── useLocalLinks.js
    │   ├── pages/
    │   │   ├── Analytics.jsx       # /analytics/:code
    │   │   ├── Dashboard.jsx       # /dashboard
    │   │   ├── Home.jsx            # /
    │   │   └── Shorten.jsx         # /app
    │   ├── services/
    │   │   └── api.js              # Axios client for /api/*
    │   ├── App.jsx
    │   ├── index.css
    │   └── main.jsx
    ├── .env.example
    ├── package.json
    ├── tailwind.config.js
    ├── vercel.json                 # Vercel SPA + backend redirect rewrites & CSP headers
    └── vite.config.js              # Dev server on :5173 with /api proxy
```

---

## Getting Started

### Prerequisites
- **Node.js** `>= 18.0.0` and `npm`
- A **PostgreSQL** database (e.g., [Supabase](https://supabase.com/))
- An **Upstash Redis** instance ([Upstash Console](https://console.upstash.com/))

### 1. Database Setup

Run the SQL in [`backend/src/db/schema.sql`](backend/src/db/schema.sql) against your PostgreSQL database (for example, in the Supabase SQL Editor). This creates:
- `urls` (`id`, `short_code`, `long_url`, `owner_token_hash`, `custom_alias`, `created_at`, `expires_at`, `is_active`)
- `analytics` (`id`, `url_id`, `clicked_at`, `referrer`, `user_agent`, `device_type`, `country`, `ip_hash`)

### 2. Backend Setup

```bash
cd backend
npm install
cp .env.example .env
```

Edit `backend/.env` with your credentials:

```env
NODE_ENV=development
PORT=3001

# Supabase PostgreSQL (use port 6543 for pgBouncer pooling in production)
DATABASE_URL=postgresql://postgres:[PASSWORD]@db.[PROJECT_REF].supabase.co:5432/postgres

# Upstash Redis (REST SDK)
UPSTASH_REDIS_REST_URL=https://[ENDPOINT].upstash.io
UPSTASH_REDIS_REST_TOKEN=your_upstash_rest_token

# bcrypt
BCRYPT_SALT_ROUNDS=12

# Public URL of this backend (used to build short URLs)
BASE_URL=http://localhost:3001

# Frontend URL (for CORS)
FRONTEND_URL=http://localhost:5173
```

Start the backend:

```bash
# Development (with nodemon)
npm run dev

# Production
npm start
```

The API listens on `http://localhost:3001` by default.

### 3. Frontend Setup

```bash
cd frontend
npm install
cp .env.example .env
```

Verify `frontend/.env`:

```env
VITE_API_BASE_URL=http://localhost:3001
```

Start the frontend dev server:

```bash
npm run dev
```

The app will be available at `http://localhost:5173`.

Other frontend scripts:

```bash
npm run build     # Build production bundle into dist/
npm run preview   # Preview production build locally
```

---

## Frontend Routes

| Path | Page | Description |
| :--- | :--- | :--- |
| `/` | `Home` | Landing page with hero quick-shortener |
| `/app` | `Shorten` | Full URL shortener form (custom alias, expiration, QR code, owner token) |
| `/dashboard` | `Dashboard` | Manage links saved in browser `localStorage` |
| `/analytics/:code` | `Analytics` | Click stats, 30-day trend, device breakdown, and top referrers |

---

## API Reference

All protected endpoints require the link's `owner_token` returned on creation:

```http
Authorization: Bearer <owner_token>
```

### Health & Info

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/` | Service metadata and endpoint directory |
| `GET` | `/health` | Lightweight liveness probe (`200 OK`) |
| `GET` | `/health/ready` | Readiness probe checking PostgreSQL and Redis latency (`200` or `503`) |

### Links & Analytics

| Method | Endpoint | Auth | Rate Limit | Description |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/shorten` | None | `10 req / 1 min` (Redis) | Create a short URL |
| `GET` | `/:code` | None | `120 req / 1 min` (in-memory) | Redirect (`302`) to target URL & log click |
| `GET` | `/api/analytics/:code` | Bearer token | `10 req / 1 min` (Redis) | Fetch click analytics for a link |
| `PATCH` | `/api/links/:code` | Bearer token | `5 req / 15 min` (Redis) | Update `long_url` and/or `expires_at` |
| `DELETE` | `/api/links/:code` | Bearer token | `5 req / 15 min` (Redis) | Soft-delete link and purge Redis cache |

#### `POST /api/shorten`

Request body:

```json
{
  "long_url": "https://example.com/some/very/long/path",
  "alias": "my-link",
  "expires_at": "2026-12-31T23:59:59.000Z"
}
```
(`alias` and `expires_at` are optional.)

Response (`201 Created`):

```json
{
  "short_url": "http://localhost:3001/my-link",
  "short_code": "my-link",
  "long_url": "https://example.com/some/very/long/path",
  "owner_token": "<32-char-token>",
  "created_at": "2026-12-02T06:00:00.000Z",
  "expires_at": "2026-12-31T23:59:59.000Z"
}
```

#### `GET /api/analytics/:code`

Response (`200 OK`):

```json
{
  "totalClicks": 42,
  "clicksByDay": [
    { "day": "2026-12-01T00:00:00.000Z", "clicks": 15 }
  ],
  "deviceBreakdown": {
    "desktop": 28,
    "mobile": 12,
    "tablet": 2
  },
  "topReferrers": [
    { "referrer": "Direct", "count": 30 }
  ]
}
```

---

## Security & Privacy

- **SSRF Protection:** Blocks URLs targeting `localhost`, `127.x`, `10.x`, `172.16–31.x`, `192.168.x`, `169.254.x`, `::1`, `fc00:`, and `fe80:`; requires `http://` or `https://`.
- **Reserved Codes:** Prevents registering system/single-letter aliases (`api`, `health`, `metrics`, `admin`, `static`, `assets`, `favicon.ico`, `robots.txt`, `sitemap.xml`, `a`–`z`).
- **Privacy-Preserving Click Logs:** Raw IP addresses are never stored; IPs are hashed with SHA-256 using a daily rotating UTC date salt (`YYYY-MM-DD`).
- **HTTP Hardening:** `helmet` security headers, strict origin CORS (`FRONTEND_URL`, plus `localhost:5173`/`localhost:3000` in non-production), `10kb` JSON body limit, and `trust proxy` enabled for Render/Vercel deployments.

---

## Deployment

- **Frontend (Vercel):** [`frontend/vercel.json`](frontend/vercel.json) configures SPA route rewrites (`/app`, `/dashboard`, `/analytics/:path*`), short-code redirect forwarding to the backend host, and security/CSP headers. Update the `destination` backend URL in `vercel.json` and `VITE_API_BASE_URL` to match your deployed backend domain.
- **Backend (Render / Node host):** Set `NODE_ENV=production`, `DATABASE_URL` (pooled port `6543` recommended for Supabase), `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `BASE_URL`, and `FRONTEND_URL`, and point uptime/health checks to `/health` or `/health/ready`.
