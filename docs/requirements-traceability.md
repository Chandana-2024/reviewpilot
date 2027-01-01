# ReviewPilot AI — SRS Requirements Traceability Matrix

**Audit Date:** 2027-01-01
**Status Legend:**
- **PASS** — Implemented AND verified by automated tests and/or live local integration tests.
- **PARTIAL** — Core implementation exists and is tested, with documented gaps or external limitations remaining.
- **FAIL** — Implemented incorrectly or failing verification.
- **BLOCKED** — Code is implemented, but full verification requires external credentials, GitHub App changes, public HTTPS webhook endpoint, or provider tier upgrades.

---

## Functional Requirements Traceability (FR-1 – FR-14 & Core Capabilities)

| ID | Requirement Description | Implementation Location | Associated Tests | Status | Remaining Work |
|---|---|---|---|---|---|
| **FR-1** | GitHub App installation, JWT auth, installation discovery & token exchange | `apps/api/src/github/github-app.ts`, `github-client.ts` | `github-app.test.ts`, `github-client.test.ts`, Prompt 3.1 live probe | **PASS** | Manual least-privilege cleanup (remove unused `installation_repositories: write`) |
| **FR-2** | Signed webhook ingestion (`X-Hub-Signature-256`, raw body, Zod validation, idempotency) | `apps/api/src/github/webhook-routes.ts`, `webhook-validator.ts`, `webhook-handler.ts` | `github-webhook.test.ts`, `db-persistence.test.ts` (live PG) | **PASS** | Live delivery from GitHub.com via public HTTPS endpoint (**BLOCKED**) |
| **FR-3** | PR lifecycle events (`opened`, `synchronize`, `reopened`, `ready_for_review`, `review_requested`, `closed`) | `apps/api/src/github/webhook-validator.ts`, `apps/api/src/worker/review-processor.ts` | `github-webhook.test.ts`, `review-worker.test.ts` | **PASS** | Add `installation` & `installation_repositories` subscriptions in GitHub App UI |
| **FR-4** | Repository & PR snapshot context retrieval (bounded diffs, imports, callers, types, tests, separate source/lockfile budgets) | `apps/api/src/worker/pr-snapshot-loader.ts`, `packages/review-engine/src/context/{ast,builder}.ts`, `diff/{parser,filter}.ts` | `pr-snapshot-loader.test.ts`, `ast-context.test.ts`, `context-builder.test.ts`, `diff-parser.test.ts`, `file-filter.test.ts` | **PASS** | None for MVP; Python/other languages out of scope (Release 2) |
| **FR-5** | Deterministic analysis (ESLint, security plugin, TS diagnostics, AST rules, sync FS, `--network none` Semgrep/Gitleaks/npm-audit/OSV adapters) | `packages/review-engine/src/index.ts`, `diagnostics/typescript.ts`, `analyzers/{runner,semgrep,gitleaks,npm-audit,osv-scanner}.ts` | `index.test.ts`, `ts-diagnostics.test.ts`, `docker-runner.test.ts`, `semgrep.test.ts`, `gitleaks.test.ts`, `npm-audit.test.ts`, `osv-scanner.test.ts` | **PASS** | Pre-pull pinned scanner images & scheduled offline advisory DB updater for production |
| **FR-6** | Two-pass AI code review (provider abstraction, detector, evidence validator, verifier with `uncertain`/`unavailable` states, caching) | `apps/api/src/llm/{groq-provider,response-cache,types}.ts`, `ai-review.ts`, `ai-evidence-validator.ts`, `ai-verifier.ts` | `ai-review.test.ts`, `ai-evidence-validator.test.ts`, `ai-verifier.test.ts`, `llm-architecture.test.ts`, live Groq run (partial) | **PARTIAL** | Live Groq `on_demand` tier hit `10 RPM` `429` on 19/24 benchmark cases; upgrade tier or add paced retry for full live evaluation |
| **FR-7** | Finding deduplication, ranking, confidence thresholds & comment caps | `packages/review-engine/src/{dedup,ranking,confidence,limits}.ts`, `apps/api/src/dedup.ts` | `dedup.test.ts`, `ranking.test.ts`, `confidence.test.ts`, `limits.test.ts` | **PASS** | None |
| **FR-8** | Code Strength Score (7 dimensions, honest `unavailable`) & PR Risk Score (safety gate for verified Critical findings) | `packages/review-engine/src/{scoring,risk}.ts` | `scoring.test.ts`, `risk.test.ts` | **PASS** | Real test-coverage & runtime perf inputs for Testing/Performance dimensions (post-MVP) |
| **FR-9** | Finding feedback persistence & API (5 verdicts, validation, auth, CSRF, duplicate prevention, tenant isolation) | `apps/api/src/db/finding-feedback-repository.ts`, `apps/api/src/auth/dashboard-routes.ts`, `apps/web/src/components/DashboardPages.tsx` | `prompt4-persistence-feedback-settings.test.ts` (live PG), `apps/web/e2e/dashboard.spec.ts` (Chrome) | **PASS** | None |
| **FR-10** | Repository-level persistent settings (auto-review, thresholds, modes, analyzer toggles, tenant isolation) | `apps/api/src/db/repository-settings-repository.ts`, `apps/api/src/auth/dashboard-routes.ts`, `apps/web/src/components/DashboardPages.tsx` | `prompt4-persistence-feedback-settings.test.ts` (live PG), `apps/web/e2e/dashboard.spec.ts` (Chrome) | **PASS** | None |
| **FR-11** | Review publication: inline PR comments (severity, confidence, evidence, suggestion blocks) & in-place summary comment | `apps/api/src/github/pr-comment-publisher.ts` | `pr-comment-publisher.test.ts` (21 tests) | **BLOCKED** | Unit-verified; live GitHub.com test PR publication awaits public webhook endpoint + open test PR |
| **FR-12** | GitHub Check Runs (non-fatal degradation when permission/call fails) | `apps/api/src/github/pr-comment-publisher.ts`, `apps/api/src/worker/review-processor.ts` | `pr-comment-publisher.test.ts`, `review-worker.test.ts` | **BLOCKED** | Live App `6153223` lacks `checks: write` permission (manual action) |
| **FR-13** | Persistent review history (`ReviewResult`, `ReviewFinding`, `PullRequestComment`, `ReviewUsageRecord`, honest `null` cost) | `apps/api/prisma/migrations/0001`–`0005`, `apps/api/src/db/*.ts` | `prompt4-persistence-feedback-settings.test.ts` (live PG), `db-persistence.test.ts` (live PG), migration compatibility check | **PASS** | Set `LLM_*_COST_PER_1M_TOKENS_USD` in production for cost estimation |
| **FR-14** | Web dashboard & GitHub OAuth session auth (Overview, Repos, PR Reviews, Findings, Usage, Settings, Benchmarks, Sandbox) | `apps/web/src/`, `apps/api/src/auth/{dashboard-auth,dashboard-routes,dashboard-session}.ts` | `dashboard-auth.test.ts`, `App.test.tsx`, `apps/web/e2e/dashboard.spec.ts` (Chrome) | **PARTIAL** | Real Chrome E2E passes with injected session; live GitHub OAuth browser login blocked by missing `GITHUB_CLIENT_ID`/`SECRET`/`CALLBACK_URL`/`WEB_ORIGIN` |

---

## Non-Functional Requirements Traceability (NFRs)

| ID | Area | Implementation Location | Evidence / Tests | Status | Remaining Work |
|---|---|---|---|---|---|
| **NFR-1** | Tenant isolation & cross-tenant access denial (`404`) | `apps/api/src/auth/dashboard-routes.ts` (`resolveAuthorizedRepository`, installation filtering) | `prompt4-persistence-feedback-settings.test.ts` (assertion #14), Playwright E2E | **PASS** | None |
| **NFR-2** | Security hardening (fail-closed prod config, CSRF, CSP, secret redaction, `--network none`, no `docker.sock` on API) | `security-config.ts`, `dashboard-session.ts`, `nginx.conf`, `Dockerfile.api`, `compose.yaml`, `analyzers/runner.ts` | `security-config.test.ts`, `docker-runner.test.ts`, `compose config --quiet`, Playwright E2E | **PASS** | Dedicated `sandbox-runner` host (gVisor/Firecracker) for multi-tenant prod; Redis ACL/TLS |
| **NFR-3** | Dependency security (`npm audit`) | `package-lock.json` | `npm audit` (10 advisories: 0 critical, 4 high, 6 moderate) | **PARTIAL** | Major-version upgrades (`prisma@8`, `bullmq@6`, `ts-morph@29`) documented in `docs/security.md` |
| **NFR-4** | Reliability (transactional outbox, BullMQ retries/backoff, DLQ retention, stale SHA suppression, graceful shutdown, `/ready`) | `outbox/`, `queue/`, `worker-runtime.ts`, `server.ts`, `app.ts` | `outbox-dispatcher.test.ts`, `queue.test.ts` (live Redis), `review-worker.test.ts` (live PG+Redis), `security-config.test.ts` (`/ready`) | **PASS** | Add external alerting/metrics scraping (e.g., Prometheus/OTel) for production ops |
| **NFR-5** | Observability (structured JSON logs, deliveryId/jobId correlation, redacted errors, usage/latency tracking) | `app.ts`, `worker-runtime.ts`, `review-usage-repository.ts`, `dashboard-routes.ts` | Code audit + unit/live tests | **PASS** | Optional central log aggregation & OpenTelemetry tracing in cloud deployment |
| **NFR-6** | Benchmarking & regression evaluation (deterministic + live LLM + CI workflows) | `apps/api/benchmark/dataset.v1.json`, `apps/api/src/benchmark/*`, `.github/workflows/{ci,live-llm-benchmark}.yml` | `benchmark.test.ts`, deterministic P=100% R=100% (20 targeted cases); partial live Groq run hit 10 RPM `429` | **PARTIAL** | Full unthrottled live LLM evaluation + real-world manually verified PR benchmark (SRS ≥85% high-confidence precision) |
| **NFR-7** | MVP Acceptance: Zero known critical-miss regressions, median latency < 3 min, ≥85% precision on manually verified benchmark | `benchmark-reports/benchmark-{deterministic,live}.md` | Deterministic: CritMissed=0, P=100%; Live partial: P=86.7%, CritMissed=1 (`429` on `node-sec-sqli-01`) | **PARTIAL** | Complete unthrottled live benchmark + real-world PR precision audit + live GitHub PR test |
| **NFR-8** | Deployment configuration (production Compose, network segmentation, non-root, read-only rootfs, resource limits, docs) | `compose.yaml`, `compose.dev.yaml`, `Dockerfile.{api,web}`, `.env.example`, `docs/*.md` | `docker compose config --quiet` (prod & dev exit `0`) | **PASS** | Provision cloud/staging host, TLS termination, managed secrets, and backups |

---

## Summary Counts (22 Audited Requirements: 14 FR + 8 NFR)

| Status | Functional (FR-1–14) | Non-Functional (NFR-1–8) | Total |
|---|---|---|---|
| **PASS** | 10 | 5 | **15** |
| **PARTIAL** | 2 (`FR-6`, `FR-14`) | 3 (`NFR-3`, `NFR-6`, `NFR-7`) | **5** |
| **BLOCKED** | 2 (`FR-11`, `FR-12`) | 0 | **2** |
| **FAIL** | 0 | 0 | **0** |

*Release 2 items (e.g., Python/multi-language support, automated repo-sync on `installation_repositories` beyond no-op ack, real test-coverage ingestion) remain intentionally out of MVP scope.*
