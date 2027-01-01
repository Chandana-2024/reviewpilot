# ReviewPilot AI — Operations & Troubleshooting Runbook

## 1. Health, Readiness & Monitoring

| Endpoint | Purpose | Success | Failure |
|---|---|---|---|
| `GET /health` | Container liveness probe (no external calls) | `200 { "status": "ok" }` | Non-200 / unreachable |
| `GET /ready` | Dependency readiness probe (DB `SELECT 1`, Redis ping, BullMQ counts; no secrets) | `200 { "status": "ready", "checks": { "database": "ok", "redis": "ok" }, "queues": { ... } }` | `503 { "status": "not_ready", ... }` |
| `GET /api/dashboard/usage` | Authenticated persisted usage, token, latency & cost metrics | `200` with daily volume, model breakdown, median/p95 latency | `401` (unauth), `500` (DB error) |

## 2. Structured Logging & Correlation IDs

- **API (`apps/api/src/app.ts`):** Fastify Pino JSON logs (`info` in production, `warn` in dev/test). Request logging is disabled by default to avoid noisy headers/bodies. Errors pass through `redactAiError(...)` before logging.
- **Worker (`apps/api/src/worker/worker-runtime.ts`, `review-processor.ts`, `outbox-dispatcher.ts`):** Emits structured JSON logs with `level`, `msg`, `dispatcherId`, `jobId`, `deliveryId`, `installationId`, `repository`, `pullRequestNumber`, and `headSha` — never logging source code, API keys, private keys, or webhook secrets.
- **Log rotation:** `compose.yaml` configures `json-file` with `max-size: 10m` and `max-file: 3` per service.

## 3. Queues, Retries & Dead-Letter Handling

- **Queues:** `reviewpilot-pr-reviews` and `reviewpilot-installation-lifecycle` (Redis-backed BullMQ, `--maxmemory-policy noeviction`, AOF persistence enabled).
- **Retry policy:** Configurable via `QUEUE_MAX_ATTEMPTS` (default `3`), exponential backoff `QUEUE_BACKOFF_DELAY_MS` (default `2000ms`), lock timeout `QUEUE_JOB_TIMEOUT_MS` (default `120000ms`).
- **Permanent failures:** `PermanentJobError` (e.g., `403 FORBIDDEN`, `404`) wraps in BullMQ `UnrecoverableError` to stop pointless retries immediately.
- **Failed job retention / DLQ:** Permanently failed jobs stay in BullMQ's failed set (capped at `500` via `removeOnFail.count`) and are inspectable/replayable via `queueManager.getFailedReviewJobs()` and `queueManager.retryFailedReviewJob(jobId)`.
- **Stale SHA protection:** When a newer commit arrives before an older job publishes, the older job is marked `SUPERSEDED` so stale comments are never posted.
- **Outbox recovery:** `OutboxDispatcher` polls PostgreSQL with row leases (`OUTBOX_LEASE_DURATION_MS=30000`). If the dispatcher crashes mid-batch, expired leases are automatically reclaimed.

## 4. Database Backups & Recovery

```bash
# Backup (never commits secrets or touches running data)
docker compose -f compose.yaml exec -T postgres \
  pg_dump -U reviewpilot -Fc reviewpilot > reviewpilot-$(date +%F).dump

# Restore into a fresh recovery database first
docker compose -f compose.yaml exec -T postgres \
  pg_restore -U reviewpilot -d reviewpilot_restore --no-owner < reviewpilot-YYYY-MM-DD.dump
```
Apply schema changes exclusively via `prisma migrate deploy` (never `migrate reset` or `db push`).

## 5. Common Failure Modes & Troubleshooting

| Symptom | Likely Cause | Fix |
|---|---|---|
| API fails at startup with `Production API startup failed...` | Missing `DATABASE_URL`, `WEB_ORIGIN` (HTTPS), `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, or `GITHUB_OAUTH_CALLBACK_URL` (HTTPS) | Set all required env vars (see [docs/deployment.md](deployment.md)). Do not use `compose.dev.yaml` in production. |
| Webhook returns `401 INVALID_SIGNATURE` | Mismatched `GITHUB_WEBHOOK_SECRET`, wrong Content-Type, or proxy modified raw JSON body | Verify exact raw bytes reach `/api/webhooks/github` and secret matches GitHub App settings. |
| Webhook returns `503 DATABASE_UNAVAILABLE` or `QUEUE_UNAVAILABLE` | Postgres or Redis unreachable | Check `GET /ready`, container health, and `internal` network connectivity. GitHub safely retries `503`. |
| Check Run warning in PR summary / worker logs | GitHub App missing `checks: write` permission | Add `Checks: Read and write` in GitHub App settings and accept permissions on the installation. Review comments still publish. |
| AI review returns `unavailable` / `429` in logs or live benchmark | Groq rate limit exceeded (observed: `10 RPM` on `on_demand` tier for `openai/gpt-oss-120b`) | Upgrade provider tier, lower worker concurrency, or configure paced requests / alternate `LLM_DETECTOR_MODEL`. Deterministic analysis continues unaffected. |
| Cost displays `Unavailable` / `null` | `LLM_INPUT_COST_PER_1M_TOKENS_USD` / `LLM_OUTPUT_COST_PER_1M_TOKENS_USD` unset | Intentional — set explicit pricing env vars to enable estimates. |
| External scanners report `unavailable` | `REVIEW_ALLOW_LOCAL_DOCKER_ANALYZERS=false`, pinned images missing, or offline rule/advisory DB mount missing | Pre-pull pinned images and mount read-only offline DBs on the `worker` / `sandbox-runner` host (see [docs/sandbox-runner-architecture.md](sandbox-runner-architecture.md)). |
