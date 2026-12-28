# CanaryForge

[![CI](https://github.com/devanshthakur109/canaryforge/actions/workflows/ci.yml/badge.svg)](https://github.com/devanshthakur109/canaryforge/actions/workflows/ci.yml)

Self-hosted, zero-downtime **canary deployment, dynamic edge reverse proxy, and autonomous auto-rollback control plane** — built 100% with free, open-source, locally runnable tooling (Node.js 22+, pnpm, Docker, PostgreSQL 16, Redis 7, Prometheus). Zero paid APIs or cloud SDKs.

## Key Engineering Highlights

- **Zero-Downtime Edge Proxy (`apps/proxy`)**: Pure `node:http`/`node:https` streaming reverse proxy with atomic frozen copy-on-write routing tables, `X-Canary-Force` overrides, sticky sessions (with instant rollback cookie refresh when weight hits `0`), and graceful connection draining.
- **Redis Pub/Sub Hot-Reload + Safe Fallback**: Control plane writes validated `ProxyRoutingConfig` snapshots to `canaryforge:proxy:routes` and publishes events on `canaryforge:proxy:route-events`. Proxy swaps traffic weights in `<100ms`, degrades cleanly to last-known-good cached routes during Redis outages, and auto-resyncs missed updates on reconnect.
- **Sub-Second Auto-Rollback & `v2` Quarantine**: Non-reentrant `2s` SLO watchdog compares `v2` vs `v1` baseline (`5xx%`, `p95` latency, `minSampleRequests` guard). On breach, traffic cuts over to `100% v1 / 0% v2` **first** (`<1s`), then captures bounded `v2` tail logs, quarantines the container, persists a structured `Incident` post-mortem + recovery timeline, and dispatches an HMAC-SHA256 signed webhook with retries.
- **Real-Time Observability**: Bounded 60×1s sliding-window ring buffer with Algorithm R reservoir sampling on the proxy, Dockerode CPU/RAM poller (cgroup v1/v2 safe, zero `NaN`), Prometheus `GET /metrics` exporter, and JWT-authenticated WebSocket `/ws/telemetry` broadcaster with backpressure protection and ping/pong heartbeat cleanup.
- **Security by Design**: JWT access/refresh token rotation with SHA-256 family replay detection, RBAC (`ADMIN` / `DEVELOPER` / `VIEWER`), and an `AES-256-GCM + HKDF-SHA256` secrets vault (metadata-only API & UI views).
- **Mission Control Dashboard (`apps/web`)**: React 19 + Vite + Tailwind v4 dark-ops UI with cross-tab single-flight `401` token refresh lock, single-use Redis WebSocket tickets, live SSE Docker build log drawer, 4 dual-series SVG telemetry charts, manual traffic split slider, built-in Load Generator & Chaos Injection console, `canary.yaml` validator, Incident Post-Mortem explorer, and local Mock Webhook inspector.
- **Production Hardening (v2.0)**: Distributed Redis locks (atomic `SET NX PX` + Lua compare-and-delete) guarding multi-replica watchdogs and rollbacks, DB-persisted `stepStartedAt` dwell timers, enforced `consecutiveBreaches` & `autoRollback` policies, truthful `PROXY_SYNC_FAILED` reporting after retry, bucket-weighted reservoir percentile estimation with idle/removed project eviction, explicit `canaryforge.track` Docker labels with semver fallbacks, single-use 30s WebSocket tickets (`GETDEL`), and cross-tab `navigator.locks` refresh token coordination.
- **Security & Production Architecture (v3.0)**: DNS-aware SSRF egress guard (`http`/`https` only, blocking metadata/RFC1918/CGNAT/ULA/IPv4-mapped IPv6 and loopback in production via `ALLOW_LOCAL_EGRESS`), domain-separated webhook HMAC signing key (`WEBHOOK_SIGNING_SECRET` or HKDF-SHA256 subkey), atomic Redis Lua rate limiting (`429` + `Retry-After`) on auth/ticket/load endpoints, container env-var injection blocklist (`LD_PRELOAD`, `NODE_OPTIONS`, `PATH`, `CANARYFORGE_*`, `DYLD_*`), Redis-persisted `latestSlo` + unified `project-transition` locks with lease renewal, instant access-token revocation on logout/replay (`revoked-jti` / `revoked-before`), signature-verified non-production mock webhook receiver backed by Redis, proxy `X-Forwarded-Proto` `Secure` sticky cookies, and GitHub Actions CI.

## Architecture

```mermaid
flowchart LR
  Web["apps/web (React 19 + Vite :5173)"] -->|REST + SSE + WS| API["apps/api (Fastify Control Plane :4000)"]
  API <--> PG["PostgreSQL 16 (:5432)"]
  API <-->|HSET + Pub/Sub + Telemetry| Redis["Redis 7 (:6379)"]
  API -->|Dockerode| Docker["Docker Engine"]
  Redis <-->|Hot-Reload + 1s Metrics| Proxy["apps/proxy (Edge Proxy :8080)"]
  Proxy -->|90/10 Split| V1["demo-service v1"]
  Proxy -->|90/10 Split| V2["demo-service v2"]
  Prom["Prometheus (:9090)"] -->|Scrape /metrics| API
```

## Quick Start (Windows PowerShell & Linux/WSL2)

### Prerequisites

- Node.js `>= 22.0.0`
- pnpm `>= 10.0.0`
- Docker Desktop (with Docker Compose v2)

### Setup

```bash
# 1. Install dependencies
pnpm install

# 2. Bootstrap environment file (set SEED_ADMIN_PASSWORD if desired)
cp .env.example .env

# 3. Start local Postgres 16, Redis 7, and Prometheus
pnpm run infra:up

# 4. Run database migrations & idempotent seed
pnpm --filter @canaryforge/api run db:migrate:deploy
pnpm --filter @canaryforge/api run db:seed

# 5. Build all workspaces (required for compiled proxy entrypoint)
pnpm run build

# 6. Launch api (:4000), proxy (:8080), and web (:5173) together
pnpm run dev:all
```

> **Windows PowerShell tip**: use `Copy-Item .env.example .env` instead of `cp` if preferred. `scripts/dev-all.mjs` handles `Ctrl+C` tree shutdown cleanly on both Windows and Unix/WSL2.

## Default Local Endpoints

| Service                   | URL                                                   | Notes                                                              |
| ------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------ |
| Mission Control Dashboard | `http://127.0.0.1:5173`                               | Proxies `/api` and `/ws` to `:4000`                                |
| Control-Plane API         | `http://127.0.0.1:4000`                               | `/health`, `/ready`, `/metrics`, `/api/v1/*`, `/ws/telemetry`      |
| Dynamic Edge Proxy        | `http://127.0.0.1:8080`                               | `/p/<slug>/*`, `/__canaryforge/health`, `/__canaryforge/telemetry` |
| Prometheus                | `http://127.0.0.1:9090`                               | Scrapes `host.docker.internal:4000/metrics` every 5s               |
| Mock Webhook Receiver     | `http://127.0.0.1:4000/api/v1/webhooks/mock-receiver` | Zero-cost local alert capture                                      |

### Demo Admin Login

- Email: value of `SEED_ADMIN_EMAIL` in `.env` (default `admin@canaryforge.local`)
- Password: value of `SEED_ADMIN_PASSWORD` in `.env` (if unset during dev seeding, an ephemeral password is generated on first seed — set `SEED_ADMIN_PASSWORD` before running `db:seed` for a known password; the `/login` page also provides a **Fill Demo Admin Credentials** helper).

## 2-Minute Live Auto-Rollback Demo Playbook

1. Open `http://127.0.0.1:5173` and sign in as Admin (`demo-service` is pre-selected from seed with `v1.0.0` and `v2.0.0`).
2. In **Overview**, click **Build Image** on `v1.0.0` and `v2.0.0` (watch live SSE Docker build logs stream), then click **Start Container** on both.
3. Click **Start Canary Rollout** — traffic immediately shifts to `90% v1 / 10% v2` in Redis and the live edge proxy.
4. Navigate to **Traffic & Chaos**, start a **Load Burst** (`rps: 60`, `duration: 20s`), and click **Simulate Bad v2 Deploy (100% 5xx)**.
5. Watch the mini live telemetry strip (or **Telemetry & Logs**) spike on `v2` `5xx%` — within seconds the 2s SLO Watchdog executes sub-second auto-rollback (`100% v1 / 0% v2`) and quarantines `v2`.
6. Open **Incidents** to inspect the structured post-mortem report (`trafficCutoverMs < 1000ms`), recovery timeline, captured `v2` logs, and HMAC-SHA256 signed alert in the Local Mock Webhook Inspector.

## Verification & Troubleshooting

- **Full Monorepo Gate**: `pnpm run verify:all` (runs `build`, `typecheck`, `lint`, `format:check`, and full Vitest suite across all 5 workspaces).
- **Stop Local Infra**: `pnpm run infra:down` (frees ports `5432`, `6379`, and `9090` when switching between local Docker projects).
- **`dev:all` says Postgres/Redis unreachable**: Run `pnpm run infra:up` and confirm Docker Desktop is running.
- **`dev:all` says proxy dist missing**: Run `pnpm --filter @canaryforge/proxy run build` (or `pnpm run build`).
