# ReviewPilot AI — System Architecture

## High-Level Topology

```text
GitHub.com ──(HTTPS webhook / OAuth / REST)──► [web: nginx-unprivileged :8080]
                                                      │ /api/*, /health
                                                      ▼
                                            [api: Fastify runtime-api :3001]
                                             (NO docker-cli, NO docker.sock)
                                              │                       │
                              [internal net]  ▼                       ▼  [internal net]
                                    [postgres:16-alpine]     [redis:7-alpine]
                                     (no internet egress)     (noeviction, AOF)
                                              ▲                       ▲
                                              └──────┬────────────────┘
                                                     │
                                           [worker: runtime-worker]
                                            (no exposed host ports)
                                                     │
                                                     ▼ (--network none, --read-only,
                                                        --cap-drop=ALL, non-root)
                                       [ephemeral analyzer containers:
                                        semgrep / gitleaks / npm-audit / osv-scanner]
```

## Workspaces

| Package | Path | Responsibility |
|---|---|---|
| `@review-bot/review-engine` | `packages/review-engine` | Pure diff parsing, safe path filtering, ESLint + security plugin, AST security rules, `ts-morph` context builder, isolated TS diagnostics, Docker analyzer runner, dedup, confidence/ranking/limits, Code Strength & PR Risk scoring |
| `@review-bot/api` | `apps/api` | Fastify API server, GitHub webhook receiver (raw-body HMAC), OAuth + session/CSRF auth, tenant-scoped dashboard APIs, Prisma persistence/outbox, BullMQ queue & worker runtime, LLM provider abstraction & cache, GitHub PR publisher & Check Runs, benchmarking CLI |
| `@review-bot/web` | `apps/web` | React 18 + Vite 7 SPA dashboard (Overview, Repositories, PR Reviews, Finding Details & Feedback, Usage & Cost, Settings, Benchmarks, Manual Sandbox) |

## Webhook → Review → Publish Data Flow

1. **Webhook ingestion (`POST /api/webhooks/github`):**
   - Encapsulated Fastify plugin (`apps/api/src/github/webhook-routes.ts`) captures raw bytes exclusively for this route.
   - Verifies `X-Hub-Signature-256` with HMAC-SHA256 + `crypto.timingSafeEqual` before parsing JSON.
   - Validates `X-GitHub-Event`, `X-GitHub-Delivery`, and payload structure with Zod.
   - Supported events:
     - `pull_request`: `opened`, `synchronize`, `reopened`, `ready_for_review`, `review_requested`, `closed`
     - `installation`: `created`, `deleted`, `suspend`, `unsuspend`, `new_permissions_accepted`
     - `installation_repositories`: `added`, `removed`
2. **Transactional Outbox (`apps/api/src/db/`):**
   - Single PostgreSQL transaction inserts `WebhookDelivery` (unique `deliveryId`), upserts `Installation`, creates `ReviewJob`, and writes `OutboxEvent`.
   - Returns HTTP `202` only after DB commit (returns `503` on DB outage so GitHub retries).
   - Duplicate deliveries hit the unique constraint and return `202 { accepted: false, status: "duplicate" }`.
3. **Outbox Dispatcher & BullMQ (`apps/api/src/outbox/`, `apps/api/src/queue/`):**
   - Background worker polls `OutboxEvent` with row leasing and enqueues deterministic job IDs onto `reviewpilot-pr-reviews` and `reviewpilot-installation-lifecycle`.
   - Failed jobs stay in BullMQ's failed set (capped at 500) for inspection and replay.
4. **PR Snapshot & Review Execution (`apps/api/src/worker/`):**
   - Checks repository settings (`RepositorySettings`) for auto-review toggle, mode, thresholds, and analyzer opt-ins.
   - Fetches bounded changed files + relevant unchanged context (imports, callers, types, tests) with separate byte budgets for source files and dependency lockfiles.
   - Checks `headSha` freshness (superseding stale queued runs when newer commits arrive).
   - Runs deterministic analyzers, optional `--network none` external scanners, and optional two-pass LLM pipeline (detector → evidence validator → verifier with `verified` / `rejected` / `uncertain` / `unavailable` states + bounded response cache).
   - Calculates Code Strength Score (7 weighted dimensions) and PR Risk Score (verified `Critical` safety gate).
5. **Persistence & Publication (`apps/api/src/github/pr-comment-publisher.ts`):**
   - Persists `ReviewResult`, `ReviewFinding`, and `ReviewUsageRecord` (`estimatedCostUsd: null` when pricing env vars are unset).
   - Creates/updates GitHub Check Run (`non-fatal` — if `checks: write` is missing or fails, review continues and records a warning).
   - Posts inline review comments (severity, confidence, evidence, suggested replacement) and updates the single `<!-- reviewpilot:summary -->` PR summary comment in place. Resolves outdated inline comments on subsequent commits.

## Database Schema (Prisma Migrations `0001`–`0005`)

- `0001_init`: `Installation`, `WebhookDelivery`, `ReviewJob`, `OutboxEvent`
- `0002_outbox_leases_and_review_results`: outbox leasing, `ReviewResult`, `ReviewFinding`
- `0003_pr_comment_tracking`: `PullRequestComment` (summary/inline tracking & resolution)
- `0004_dashboard_sessions`: `DashboardSession` (hashed session tokens, GitHub user ID, authorized installation IDs)
- `0005_findings_feedback_settings_usage`: enriched `ReviewFinding` (`evidence`, `startLine`, `endLine`, `model`, `promptVersion`, `verificationStatus`, `suggestedReplacement`, `feedbackState`), enriched `ReviewResult` (`dimensionScores`, `limitedConfidence`, `reviewStatus`, LLM/token/cost/duration), `FindingFeedback`, `RepositorySettings`, `ReviewUsageRecord`
