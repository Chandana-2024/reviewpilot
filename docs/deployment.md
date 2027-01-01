# ReviewPilot AI — Deployment Guide

## 1. Environments

| File | Purpose | Fails Closed? |
|---|---|---|
| `compose.yaml` | Production-shaped Compose stack (`NODE_ENV=production`, no published DB/Redis/API ports, segmented `internal` network with zero egress for Postgres/Redis, `read_only` rootfs, `cap_drop: ALL`, `no-new-privileges`, resource limits, log rotation) | **Yes** — refuses to start if required secrets/HTTPS URLs are missing |
| `compose.dev.yaml` | Local development override (`NODE_ENV=development`, local `http://localhost:8080` defaults) | No (dev convenience only; **never use in production**) |

## 2. Required Production Environment Variables

Never commit `.env` or real secrets. Inject via your secret manager or host environment:

| Variable | Required? | Notes |
|---|---|---|
| `POSTGRES_PASSWORD` | **Yes** | Strong unique password (used for `postgres` container and default `DATABASE_URL`) |
| `DATABASE_URL` | Optional if using Compose default | `postgresql://reviewpilot:<password>@postgres:5432/reviewpilot?schema=public` |
| `REDIS_URL` | Defaults to `redis://redis:6379` | Use `rediss://` with auth for managed Redis in production |
| `WEB_ORIGIN` | **Yes** | Exact `https://` dashboard origin (no wildcard `*`) |
| `GITHUB_OAUTH_CALLBACK_URL` | **Yes** | Exact `https://.../api/auth/github/callback` registered on the GitHub App |
| `GITHUB_CLIENT_ID` | **Yes** | GitHub App OAuth client ID |
| `GITHUB_CLIENT_SECRET` | **Yes** | GitHub App OAuth client secret |
| `GITHUB_APP_ID` | **Yes** (for worker/PRs) | Numeric GitHub App ID |
| `GITHUB_PRIVATE_KEY` | **Yes** (for worker/PRs) | PEM private key (multiline, `\n`-escaped, or base64) |
| `GITHUB_WEBHOOK_SECRET` | **Yes** (for webhooks) | Shared HMAC-SHA256 secret (must not be blank) |
| `GITHUB_APP_SLUG` | Recommended | Enables "Install GitHub App" link in dashboard |
| `GROQ_API_KEY` | Optional | Enables two-pass AI review (omit for deterministic-only mode) |
| `LLM_INPUT_COST_PER_1M_TOKENS_USD` / `LLM_OUTPUT_COST_PER_1M_TOKENS_USD` | Optional | Leave unset to keep `estimatedCostUsd` honestly `null` |

See `.env.example` for the full list of optional tuning flags (rate/budget limits, analyzer offline mounts, queue/outbox timing).

## 3. Production Startup (Docker Compose)

1. Validate Compose config before starting:
   ```bash
   docker compose -f compose.yaml config --quiet
   ```
2. Start PostgreSQL, Redis, safe additive Prisma migrations (`migrate` one-shot container), API (`runtime-api`), and Web frontend (`nginx-unprivileged`):
   ```bash
   docker compose -f compose.yaml up -d --build
   ```
3. Start the internal background worker (`runtime-worker`, required for GitHub PR reviews):
   ```bash
   docker compose -f compose.yaml --profile github up -d --build
   ```
   > **Security note:** The `api` container has **no** Docker CLI and **no** `/var/run/docker.sock`. Only the internal `worker` profile mounts `/var/run/docker.sock` to spawn `--network none` analyzer containers. For multi-tenant production, isolate analyzer execution on a dedicated `sandbox-runner` host (see [docs/sandbox-runner-architecture.md](sandbox-runner-architecture.md)).
4. Verify health and readiness:
   ```bash
   curl -fsS http://127.0.0.1:8080/health
   # Inside the network (or via admin port-forward):
   # GET http://api:3001/ready -> {"status":"ready","checks":{"database":"ok","redis":"ok"},"queues":{...}}
   ```
5. Terminate TLS at a reverse proxy / ingress (Caddy, Traefik, Nginx, ALB/Cloudflare) forwarding HTTPS traffic to `127.0.0.1:${WEB_PORT:-8080}` and setting `X-Forwarded-Proto: https`.

## 4. Database Migrations Safety

- Migrations run via `prisma migrate deploy` (never `migrate reset` or `db push`) in the one-shot `migrate` service before `api` starts.
- All 5 migrations (`0001`–`0005`) are additive and preserve existing records.
- Always back up PostgreSQL before deploying new schema migrations (`pg_dump`).

## 5. Graceful Shutdown

- Both `api` (`apps/api/src/server.ts`) and `worker` (`apps/api/src/worker/worker-runtime.ts`) handle `SIGINT` and `SIGTERM`:
  - `api` stops accepting new connections via `app.close()`, then closes Prisma and Redis pools via Fastify's `onClose` hook.
  - `worker` stops the outbox dispatcher, drains active BullMQ worker jobs, and closes Redis and Prisma connections cleanly.
