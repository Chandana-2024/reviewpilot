# ReviewPilot AI — GitHub PR Code Review Bot

**Status:** Core platform implemented & locally verified (staging-ready with manual GitHub App, OAuth, and Groq RPM setup pending before live production traffic).
**Stack:** TypeScript, React 18 + Vite 7, Fastify 5, Zod 4, Prisma 6 + PostgreSQL 16, BullMQ 5 + Redis 7, ESLint, `ts-morph`, Groq SDK, Playwright, Vitest 5.

ReviewPilot combines deterministic static analysis (ESLint + security plugin + AST/regex rules), isolated TypeScript project diagnostics, read-only `ts-morph` AST context retrieval, token-budgeted context packaging, optional `--network none` Docker-isolated external scanners (`semgrep`, `gitleaks`, `npm audit`, `osv-scanner`), two-pass AI review (detector + evidence validation + verifier), GitHub App PR publishing/Check Runs, persistent PostgreSQL storage, and a full React dashboard.

---

## Core Capabilities

- **Review Engine (`packages/review-engine`):**
  - Unified Git diff parser, safe path filtering, configurable source vs lockfile byte budgets, and `changed-lines` / `hybrid` / `full-file` review modes.
  - Built-in ESLint (including `eslint-plugin-security`, `@eslint-react`, `eslint-plugin-react-hooks`, `@typescript-eslint/no-unused-vars`), AST-aware security rules (comments/string literals excluded for `eval`/`new Function`/`innerHTML`), synchronous FS detection (`PERF-SYNC-FS-IN-HANDLER`), and isolated TypeScript type checking.
  - Conservative cross-source and cross-plugin deduplication (`dedup.ts`), confidence thresholds, ranking, comment caps, 7-dimension Code Strength Score (honestly marking unmeasured dimensions `unavailable`), and safety-gated PR Risk Score (verified `Critical` findings are never downgraded below `High`/`Critical`).
  - Optional `--network none` Docker-isolated scanners with pinned images, `--pull=never`, non-root `65532:65532`, `--read-only`, `--cap-drop=ALL`, `--no-new-privileges`, memory/CPU/PID limits, and read-only offline rule/advisory DB mounts.
- **Backend API & Worker (`apps/api`):**
  - Fastify HTTP API (`runtime-api` image — **no Docker CLI and no `docker.sock`**) with HMAC-SHA256 webhook verification (`POST /api/webhooks/github`), transactional PostgreSQL outbox, Redis/BullMQ queueing, graceful `SIGINT`/`SIGTERM` shutdown, `/health` liveness, `/ready` readiness, secret redaction, fail-closed production security config, and GitHub OAuth + CSRF-protected session auth.
  - Background worker (`runtime-worker` image — no exposed host ports) processing PR reviews and installation lifecycle events with stale-SHA suppression, retry/backoff, non-fatal Check Run handling, structured JSON logging, inline GitHub review comments (severity, confidence, evidence, suggested replacement), and in-place summary comment updates.
  - Persistent `ReviewResult`, `ReviewFinding` (evidence, line range, model, prompt version, verification status, feedback state), `FindingFeedback` (FR-9 with duplicate prevention), `RepositorySettings` (FR-10), and `ReviewUsageRecord` (honest `null` cost when pricing env vars are unset).
  - Deterministic & live LLM benchmark framework (`benchmark/`), regression thresholds, JSON/Markdown reports, and GitHub Actions CI workflows.
- **Dashboard (`apps/web`):**
  - Overview, Repositories (with queue-review action & auto-review toggle), PR Reviews, Finding Details & Feedback (all 5 verdicts with duplicate lock), Usage & Cost (`Unavailable`, never fabricated `$0.00`), Repository Settings (persistent across reload with confirmation when disabling auto-review), Benchmarks (clearly distinguishing deterministic checks from live LLM results), and Manual Review Sandbox.

---

## Quick Start (Local Development)

### Requirements
- Node.js 22+ (20+ supported) and npm 10+
- Docker Desktop (for full-stack Compose or live DB/Redis integration tests)

### Local App Mode (No Docker required for manual sandbox/tests)
```bash
npm install
npm run db:generate
npm run dev
```
- Web dashboard: `http://127.0.0.1:5173`
- API server: `http://127.0.0.1:3001` (`GET /health`, `GET /ready`)

### Local Full-Stack Compose (Dev Override)
Copy `.env.example` to `.env` if you do not already have one (**never commit `.env`**), then start with the dev override:
```powershell
$env:POSTGRES_PASSWORD = "reviewpilot-local-dev-only"
docker compose -f compose.yaml -f compose.dev.yaml up -d --build
# Optional background worker (requires GitHub App credentials):
docker compose -f compose.yaml -f compose.dev.yaml --profile github up -d --build
```
See [docs/deployment.md](docs/deployment.md) for production startup (fails closed without HTTPS `WEB_ORIGIN`, `GITHUB_OAUTH_CALLBACK_URL`, OAuth credentials, and `DATABASE_URL`).

---

## Verification Commands

```bash
npm run typecheck                        # Typecheck all 3 workspaces
npm run test                             # Unit & mocked API/web tests (no live DB/API required)
npm run build                            # Build review-engine, api, and web dist bundles
npm run benchmark:deterministic          # Deterministic 24-case benchmark + regression gate
npm run test:e2e --workspace @review-bot/web  # Playwright real-Chrome E2E tests
npm run benchmark:live                   # Real Groq LLM evaluation (requires GROQ_API_KEY)
```

---

## Documentation Index

- [docs/architecture.md](docs/architecture.md) — System architecture, data flows, and component boundaries
- [docs/deployment.md](docs/deployment.md) — Production & dev Docker Compose deployment, migrations, and env vars
- [docs/security.md](docs/security.md) — Security controls, sandbox boundary, and full npm audit disposition
- [docs/github-app-setup.md](docs/github-app-setup.md) — Least-privilege GitHub App permissions, webhooks, and live PR checklist
- [docs/operations.md](docs/operations.md) — Observability, queues, retries, backups, recovery, and troubleshooting
- [docs/requirements-traceability.md](docs/requirements-traceability.md) — Final SRS traceability audit matrix
- [docs/sandbox-runner-architecture.md](docs/sandbox-runner-architecture.md) — Isolated external scanner architecture (`--network none` & production `sandbox-runner` design)
- [docs/github-app-and-compose-setup.md](docs/github-app-and-compose-setup.md) — Detailed live App probe notes and manual PR test procedure
