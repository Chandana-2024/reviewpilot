# ReviewPilot Complete Technical Audit

**Audit date:** 2026-12-30  
**Audited revision:** `main` at `64a16b8ffe0fa2d78d7ca499dfff4610cac7aa63`  
**Scope:** Source/configuration review, repository tests and builds, dependency audit, Compose configuration, and public project documentation.  
**Change policy:** No application code was modified. This report is the only requested deliverable.

## 1. Executive Summary

ReviewPilot is a substantial TypeScript implementation, not just a mock-up. It contains a working-by-design GitHub App/webhook pipeline, PostgreSQL persistence with an outbox, Redis/BullMQ workers, AI review with evidence checks, GitHub comments and Check Runs, and a connected React dashboard. Unit tests, type checks, the production build, and Compose configuration all pass.

It is **not yet a verified production product**. The live GitHub, Groq, PostgreSQL/Redis, and Docker-analyzer integrations have not been proven together against real services. Important capability gaps remain: webhook-driven reviews do not enable the optional external scanners; the worker only loads changed-file snapshots, limiting repository context; finding feedback and persistent repository settings are absent; benchmark/accuracy and cost/operations measurement are absent. There is also a comment-reconciliation ownership flaw, production-auth configuration risk, generic review errors returned as client errors, and a misleading reliability score.

### Estimated MVP completion

Using the 20 supplied MVP requirements with equal weight, this audit classifies **7 complete, 10 partial, and 3 not implemented**. That corresponds to approximately **60% implementation breadth** (`7 + 10/2 = 12 of 20`). This is an audit estimate, not a measured quality or accuracy score. It does not mean the product has passed live integration or production-readiness testing.

**Verdict:** The core is a credible early MVP implementation with extensive engineering work already present. It is not “mostly a prototype,” but it is also not production-ready. Preserve the existing webhook/outbox/worker, review pipeline, persistence, and comment publisher; fix the gaps below rather than rebuilding those parts.

## 2. Architecture and Actual Execution Flow

### Components

- **Web:** React 18 + Vite single-page app in `apps/web/src/App.tsx`; Nginx serves the built SPA and proxies API routes (`apps/web/nginx.conf`).
- **API:** Fastify app in `apps/api/src/app.ts`; routes cover health, single-file review, manual diff review, GitHub OAuth, dashboard APIs, and GitHub webhooks.
- **Review engine:** `packages/review-engine` parses unified diffs, filters changed files, maps findings to changed lines, performs in-memory ESLint and TypeScript checks, builds AST context, optionally runs external analyzers, deduplicates/ranks findings, and calculates risk and Code Strength.
- **GitHub:** GitHub App authentication and installation-token caching are in `apps/api/src/github`; OAuth dashboard sessions are separate user sessions.
- **Persistence:** Prisma/PostgreSQL stores installations, webhook deliveries, jobs, outbox events, review results/findings, comment reconciliation state, and dashboard sessions. Four migrations are present.
- **Queue/worker:** Redis + BullMQ deliver jobs. A PostgreSQL transactional outbox dispatcher transfers committed events into deterministic BullMQ jobs. A separate worker runs reviews and publishes results.
- **Docker:** Compose runs PostgreSQL, Redis, migrations, API, web, and an optional GitHub worker. Analyzer containers are created through the Docker CLI.

### Webhook-driven PR review

1. `githubWebhookPlugin` preserves the exact JSON request bytes, verifies `X-Hub-Signature-256` using HMAC-SHA256 and constant-time comparison, then validates event headers and payloads with Zod. The body is limited to 1 MiB.
2. Supported pull-request and installation events are normalized. Duplicate delivery IDs are handled by a process-local fast path and, when persistence is configured, a database unique constraint.
3. With PostgreSQL configured, `recordWebhookDeliveryWithOutbox` commits the delivery, job/installation changes, and outbox record in one transaction. Without the database it can enqueue directly to Redis; missing persistence/queue configuration fails closed and returns 503 so GitHub can retry.
4. `createOutboxDispatcher` leases and claims pending/expired events, enqueues deterministic jobs, and applies retry/backoff. BullMQ workers process PR-review and installation-lifecycle jobs.
5. The worker validates and claims the review job, checks the live PR head SHA, fetches the diff and changed-file contents at that SHA, runs the repository review pipeline, checks the head again, persists results/findings, and invokes the idempotent publisher.
6. The publisher uses a database lease and comment records, maps findings to valid diff lines, reconciles comments, posts a summary, and the worker completes the Check Run and job state.

### Dashboard flow

The React app checks `/api/auth/me`. GitHub OAuth creates a short-lived state cookie, exchanges the OAuth code, discovers the user’s installations, stores a hashed session token and installation IDs in PostgreSQL, and sets session/CSRF cookies. Authenticated routes expose installation/repository/PR lists and persisted review history. The dashboard can enqueue a review for an open PR using a CSRF-protected POST.

The dashboard is genuinely connected to API data; it is not just a static mock dashboard. The editor is separately a manual single-file or diff-review interface prefilled with sample code/diff. After queueing a dashboard review, it shows an acknowledgement but does not poll job status or refresh history automatically.

## 3. Feature Implementation Audit

| Area | Status | Source-based assessment |
|---|---|---|
| GitHub App installation and auth | **COMPLETED (implementation)** | App JWT/installation token creation, expiry-aware cache, installation lifecycle events, repository access, and PR fetch operations exist. Real GitHub configuration and permissions remain unverified. |
| GitHub OAuth | **COMPLETED (implementation)** | State cookie, code exchange, user/installation discovery, hashed server-side sessions, secure-cookie mode in production, and logout/CSRF exist. Live OAuth callback behavior is unverified. |
| Webhook signature/payload handling | **COMPLETED** | Raw-body HMAC verification, timing-safe compare, Zod validation, bounded body, supported event/action filtering, and retry behavior exist and have unit tests. |
| Automatic PR review | **PARTIALLY COMPLETED** | Event-to-outbox-to-queue-to-worker flow exists, including stale-SHA checks. No live GitHub + DB + Redis + Groq end-to-end run has been demonstrated. |
| Diff and changed-line review | **COMPLETED** | Unified diff parsing, filtering, changed-line mapping, and safe inline-position validation are implemented and tested. |
| GitHub inline/summary comments | **PARTIALLY COMPLETED** | Idempotent create/update/reconcile logic exists, but marker reconciliation does not verify comment authors. Live API semantics are unverified. |
| GitHub Check Runs | **PARTIALLY COMPLETED** | Worker creates/updates/completes a ReviewPilot Check Run. A Check Runs permission/API failure currently can abort the review; actual lifecycle is unverified. |
| AI review | **COMPLETED (implementation)** | Groq integration, JSON response schema, evidence validation, a verifier pass, secret redaction, call/file limits, timeouts, and unit tests exist. Tests mock the provider; quality is not benchmarked. |
| AST/context retrieval | **PARTIALLY COMPLETED** | `ts-morph` extracts imports, symbols, relations, and tests from supplied files. Webhook snapshots contain changed files plus (at most) root `tsconfig.json`, not the repository, so context/call graphs are incomplete in actual PR flow. |
| TypeScript/ESLint | **PARTIALLY COMPLETED** | In-memory TypeScript syntax, semantic diagnostics, and an ESLint rule set exist. Diagnostics are bounded/soft-timed, and repository snapshots do not include unchanged dependencies. ESLint is not the project’s full configured lint suite. |
| Semgrep/Gitleaks/dependency scanners | **PARTIALLY COMPLETED** | Adapters and Docker isolation are implemented, but optional and disabled unless requested. The webhook worker does not pass analyzer configuration, so normal GitHub PR jobs skip them. |
| Risk and Code Strength | **PARTIALLY COMPLETED** | Deterministic heuristic scores exist; there is no measured prediction quality. Reliability is credited as 100/“measured” without a reliability input; testing/performance inputs are not supplied by the actual review pipeline. |
| Finding feedback | **NOT IMPLEMENTED** | `feedbackState` exists as a finding type/schema field and is preserved by deduplication, but there is no feedback endpoint, persistence model/flow, or UI action. |
| Repository configuration | **PARTIALLY COMPLETED** | Manual diff API accepts per-request include/ignore patterns and analyzer flags. There is no persisted per-repository rules/settings model or dashboard configuration UI, and the worker has no analyzer settings. |
| React dashboard | **PARTIALLY COMPLETED** | Connected OAuth, installations, repositories, open PRs, queue-review action, persisted history, risk and findings are present. No repository settings, feedback controls, analytics, billing, or review job status/detail workflow. |
| Database and migrations | **COMPLETED (implementation)** | Prisma/PostgreSQL schema and migrations cover the current workflow; transaction/outbox/result tests exist. Optional live database tests were skipped without a configured database. Retention/cleanup is not implemented. |
| Background queue processing | **COMPLETED (implementation)** | BullMQ, deterministic IDs, retries/backoff, outbox leasing, worker shutdown, and failed-job inspection/replay methods exist. No HTTP/admin surface exposes failed-job inspection/replay; optional live Redis tests were skipped. |
| Privacy/security controls | **PARTIALLY COMPLETED** | Strong webhook validation, CSRF/session controls, path checks, secret redaction, no-script analyzers, and container restrictions exist. See production auth, comment ownership, Docker socket, LLM data transfer, and prompt-injection risks below. |
| Benchmark/accuracy measurement | **NOT IMPLEMENTED** | No benchmark corpus/runner or measured precision, recall, false-positive, critical-miss, or cost results found. |
| Cost/performance/operations monitoring | **NOT IMPLEMENTED** | There are bounded review inputs and durations in results/logs, but no token/cost accounting, metrics/tracing, alerting, deployment monitoring, or measured performance SLOs. |

### Static-analysis execution reality

The review engine supports Semgrep, Gitleaks, npm audit, and OSV-Scanner through `runSemgrepAnalyzer`, `runGitleaksAnalyzer`, `runNpmAuditAnalyzer`, and `runOsvScannerAnalyzer`. The runner uses an allowlist, `execFile` with `shell: false`, sanitized child environments, temporary workspaces, and resource-limited Docker containers. This is meaningful implementation, not merely a dependency list.

However:

- These analyzers are optional and skipped unless their config is enabled.
- `WorkerReviewOptions` has no analyzer configuration, and the worker’s `reviewRepositoryDiff` call passes no `config.analyzers`.
- The web UI’s manual diff request sends only `reviewMode`, not analyzer flags. A caller must explicitly set flags through the API to run them.
- The PR snapshot contains changed files. npm audit needs both root manifest and lockfile, while OSV needs supported lockfiles; they will generally not be available unless included in the supplied/changed snapshot.
- Semgrep, npm, and OSV containers use bridge networking to obtain rules/advisories. Docker execution itself was not run in this audit.

Therefore the README’s analyzer adapters are real, but **security and dependency scanners are not part of the normal webhook review path today**.

## 4. SRS Requirement Traceability

| # | Requirement | Actual implementation | Status | Evidence | Remaining work |
|---:|---|---|---|---|---|
| 1 | GitHub App integration | App auth/token client, installation lifecycle, repository/PR REST methods, webhook registration | **COMPLETED** | `apps/api/src/github/github-app.ts`; `github-client.ts`; `webhook-handler.ts`; `review-worker.test.ts` | Verify with a real App installation and least-privilege permissions. |
| 2 | Secure webhook processing | Raw bytes, HMAC-SHA256, timing-safe compare, header/payload validation, delivery dedupe | **COMPLETED** | `apps/api/src/github/webhook-routes.ts`; `webhook-validator.ts`; `github-webhook.test.ts` | Exercise actual delivery/retry behavior through a public HTTPS endpoint. |
| 3 | Automatic PR review | Outbox dispatch, queue worker, snapshot fetch, analysis, persistence, publication | **PARTIALLY COMPLETED** | `apps/api/src/db/repository.ts`; `outbox/outbox-dispatcher.ts`; `worker/review-processor.ts` | Run live end-to-end test; add job status endpoint and operational recovery. |
| 4 | Changed-code analysis | Diff parsing and changed-line/hybrid/full-file modes | **COMPLETED** | `packages/review-engine/src/diff/parser.ts`; `diff/review.ts`; `pipeline/repository-review.ts` | Keep live GitHub diff and tricky rename/binary cases in integration tests. |
| 5 | TypeScript and ESLint checks | TypeScript transpile/semantic diagnostics plus configured in-memory ESLint rules | **PARTIALLY COMPLETED** | `packages/review-engine/src/index.ts`; `diagnostics/typescript.ts`; `ts-diagnostics.test.ts` | Include bounded dependency/config context; run project-configured lint rules and report skipped/partial type coverage accurately. |
| 6 | Security and secret scanning | Regex rules always run; external scanners are optional and not enabled by webhook worker | **PARTIALLY COMPLETED** | `packages/review-engine/src/index.ts`; `analyzers/*`; `apps/api/src/worker/review-processor.ts` | Wire opt-in/configured scanners into real PR jobs and verify images/network/permissions. |
| 7 | AI detector and verifier passes | Groq detector, Zod output, evidence validator, second-model verifier | **COMPLETED** | `apps/api/src/ai-review.ts`; `ai-evidence-validator.ts`; `ai-verifier.ts`; related unit tests | Add live-provider contract tests and adversarial prompt-injection/quality benchmarks. |
| 8 | Evidence-backed findings | Exact source evidence check, line/column correction, verifier, changed-line mapping | **COMPLETED** | `apps/api/src/ai-evidence-validator.ts`; `packages/review-engine/src/diff/review.ts` | Test false-evidence and prompt-injected cases in benchmark suite. |
| 9 | Inline GitHub comments | Valid diff-line mapping, batched/individual publication, comment reconciliation | **PARTIALLY COMPLETED** | `apps/api/src/github/pr-comment-publisher.ts`; `pr-comment-publisher.test.ts` | Require bot-authored comments or DB-confirmed IDs before adopting/updating marker-bearing comments; live test. |
| 10 | PR Risk Score | Severity/confidence/blast-radius heuristic outputs a level and aggregate score | **PARTIALLY COMPLETED** | `packages/review-engine/src/risk.ts`; `risk.test.ts` | Benchmark score calibration against reviewed PRs; avoid treating heuristic labels as validated risk. |
| 11 | Code Strength Score | Seven weighted dimensions, normalized score, unavailable dimensions | **PARTIALLY COMPLETED** | `packages/review-engine/src/scoring.ts`; `scoring.test.ts` | Fix reliability/performance default-to-100 behavior; supply real test/performance inputs; state score interpretation. |
| 12 | Finding feedback mechanism | Schema metadata only; no API, storage, or UI workflow | **NOT IMPLEMENTED** | `packages/review-engine/src/types.ts`; `dedup.ts`; API/web route and component inspection | Add authenticated feedback actions, durable feedback records, and feedback evaluation/reporting. |
| 13 | Repository configuration | Manual request-level filter/analyzer config only; none stored by repository | **PARTIALLY COMPLETED** | `apps/api/src/app.ts` (`DiffReviewRequestSchema`); `pipeline/repository-review.ts` | Add installation/repository-scoped config schema, API/UI, authorization, and worker loading. |
| 14 | React dashboard | GitHub-connected repository/PR selectors, history, queue action, review result display | **PARTIALLY COMPLETED** | `apps/web/src/App.tsx`; `auth/dashboard-routes.ts`; `App.test.tsx` | Add job status/refresh, settings, feedback, detailed review navigation; add component/API interaction tests. |
| 15 | Authentication and authorization | GitHub OAuth, hashed session cookie, CSRF, installation allowlist on dashboard routes | **PARTIALLY COMPLETED** | `apps/api/src/auth/dashboard-auth.ts`; `dashboard-session.ts`; `dashboard-routes.ts`; `app.ts` | Fail closed in production config; add real role/team model only if product needs it; validate deployment settings. |
| 16 | Database persistence | Prisma models/migrations for installation, jobs, results, findings, comments, sessions | **COMPLETED** | `apps/api/prisma/schema.prisma`; `prisma/migrations/*`; `db-persistence.test.ts` | Run live DB migration/integration checks and define retention/delete policies. |
| 17 | Background job processing | BullMQ retry/backoff, transactional outbox, deterministic jobs, worker shutdown | **COMPLETED** | `apps/api/src/queue/review-queue.ts`; `outbox/outbox-dispatcher.ts`; `worker/worker-runtime.ts` | Test with live Redis/PostgreSQL and expose controlled failure inspection/replay. |
| 18 | Security and privacy protections | HMAC, path validation, CSRF, redaction, analyzer isolation; production hardening gaps remain | **PARTIALLY COMPLETED** | `webhook-validator.ts`; `dashboard-session.ts`; `analyzers/runner.ts`; `compose.yaml` | Fix comment-author reconciliation and auth defaults; document Groq data transfer; move Docker execution to isolated runner. |
| 19 | Benchmarking and accuracy measurement | No benchmark dataset, evaluation runner, or measured quality figures | **NOT IMPLEMENTED** | Test tree contains unit tests only; no benchmark/evaluation package or scripts found | Build labeled real/injected-defect suite and track precision, recall, misses, latency, and cost. |
| 20 | Cost/performance monitoring | File/call limits and durations exist, but no cost/token/ops monitoring | **NOT IMPLEMENTED** | `worker/ai-provider.ts`; `ai-review.ts`; worker logging | Record model/call/token/cost/latency per review, set budgets/alerts, and instrument service/queue health. |

## 5. Problems, Risks, and Technical Debt

Severity reflects impact if the behavior is used in a deployed installation. **Confirmed** means the code behavior is visible; **conditional/potential** means impact depends on deployment or external-service behavior.

### 5.1 High priority

1. **Comment-marker reconciliation trusts any author. (Confirmed logic flaw; external impact depends on GitHub API authorization.)**  
   `apps/api/src/github/pr-comment-publisher.ts`, `publishPullRequestReview`: the live inline map is keyed by an HTML marker without retaining/checking `userLogin`; the summary scan accepts any issue comment containing the summary marker. The publisher then treats those IDs as existing bot comments and attempts to update them. A contributor can forge/copy markers. If GitHub rejects editing another author’s comment, this can still make publication fail/retry; if the installation token is permitted to edit it, the bot could modify user-authored content.  
   **Fix:** reconcile only DB-known GitHub comment IDs and/or comments whose `userLogin` is the authenticated App bot. Preserve marker recovery only after author validation. Add tests that insert forged inline and summary markers from another user.

2. **Production manual-review authentication can be disabled by configuration. (Conditional deployment risk.)**  
   `apps/api/src/app.ts` protects `/api/review` and `/api/review/diff` only when `NODE_ENV === "production"`. `compose.yaml` sets `NODE_ENV: ${NODE_ENV:-development}`. Local Compose is explicitly documented as local-only, but deploying it without overriding the variable leaves those routes unauthenticated.  
   **Fix:** production deployment should require an explicit production mode and fail startup if the auth/session dependencies are missing. Add a production-mode test and a safe deployment configuration; do not rely on operator memory.

3. **Code Strength overstates reliability. (Confirmed scoring bug.)**  
   `packages/review-engine/src/scoring.ts`, reliability branch: if no measured reliability score is supplied, it uses `100` and marks the dimension `measured`. The review pipeline does not pass reliability metrics. Performance also falls back to 100 if marked measured but no score is provided. These values then affect the normalized overall score.  
   **Fix:** represent missing metrics as unavailable; reject `measured: true` without an actual score. Add regression tests asserting unmeasured reliability/performance do not increase `measuredWeight` or the total score.

### 5.2 Medium priority

4. **Webhook reviews skip the optional external security scanners. (Confirmed integration gap.)**  
   `WorkerReviewOptions` and the config passed by `apps/api/src/worker/review-processor.ts` contain no `analyzers` configuration. `repository-review.ts` skips Semgrep, Gitleaks, npm audit, and OSV unless explicitly enabled. Normal GitHub PR reviews therefore use the built-in checks and AI, not these scanners. The manual diff endpoint can accept scanner flags, but the dashboard does not send them.  
   **Fix:** add installation/repository-configurable scanner policy, pass it through the worker, display scanner status, and test both enabled and unavailable Docker cases.

5. **Repository context in automatic PR reviews is changed-file-only. (Confirmed limitation.)**  
   `apps/api/src/worker/pr-snapshot-loader.ts` selects files from the PR diff, fetches at most 100 within a 900 KiB snapshot, and separately attempts root `tsconfig.json`. `retrieveAstContext` then receives only that snapshot. Unchanged callers, dependencies, and tests are absent; imports will often remain unresolved. This limits the value of type checking and AI contextual reasoning.  
   **Fix:** retrieve bounded, path-safe dependency/caller/test context at the pinned head SHA, with a clear byte/file budget and cache; report exactly which context was unavailable.

6. **Generic review exceptions are returned as HTTP 400 with raw messages. (Confirmed error-handling bug.)**  
   `apps/api/src/app.ts` generic catches for `/api/review` and `/api/review/diff` return 400 and the exception message. Unexpected failures are server errors, not invalid client input; raw messages can reveal internal implementation details and clients may not retry.  
   **Fix:** keep validation and `DiffParseError` handling as 4xx; log sanitized exceptions with request IDs and return a generic 500 for unexpected failures.

7. **Check Runs permission failure can prevent the review itself. (Confirmed coupling; configuration-dependent.)**  
   The worker starts a Check Run before analysis. The concrete GitHub client throws on a Check Runs API error; the outer worker catch classifies a 403 as permanent, so the review does not proceed. The README correctly asks for Checks write permission, but the feature is coupled to it.  
   **Fix:** either make Check Runs an explicit required preflight and fail clearly before accepting jobs, or make Check Run publication independently retryable/non-blocking while still recording status.

8. **Dashboard queue acknowledgement is not followed by job status/history refresh. (Confirmed UX gap.)**  
   `requestPullRequestReview` only sets a success message. The UI has no job-status polling endpoint and loads recent history on dashboard login, not after queueing. Users cannot tell whether the queued job started, failed, or completed without refreshing/re-authenticating.  
   **Fix:** return a job ID, add an installation-authorized job-status endpoint, poll with backoff, then refresh history when complete.

9. **No benchmark proves review accuracy or score calibration. (Confirmed product gap.)**  
   Tests demonstrate code behavior, not whether findings are correct on real PRs. No precision/recall, false-positive rate, critical miss rate, model comparison, or review-cost results were found.  
   **Fix:** create a versioned labeled benchmark with seeded and real defects; track precision/recall by issue class, false positives per PR, critical misses, latency, and provider cost.

10. **No finding feedback loop. (Confirmed missing MVP feature.)**  
    `feedbackState` is only finding metadata. There is no persisted “useful/incorrect/fixed” action, endpoint, or UI.  
    **Fix:** define feedback values and actor authorization, persist feedback linked to finding/review/repository, add dashboard controls, and measure reviewer agreement.

11. **No persistent repository settings. (Confirmed missing capability.)**  
    Include/ignore patterns and analyzer toggles exist only in manual request config. The GitHub worker cannot use a per-repository rule set, severity threshold, scanner policy, or review mode.  
    **Fix:** add installation-scoped repository config with validated defaults, authorization, API/UI, and worker consumption.

12. **Language coverage is narrower than a general code-review bot. (Confirmed scope limitation.)**  
    AI targets JavaScript/TypeScript, and built-in ESLint/TypeScript rules also target JS/TS. Other changed files are marked reviewed without those checks; external scanners are not enabled in the webhook path.  
    **Fix:** either state JS/TS-only scope clearly or implement and benchmark additional language analyzers before advertising broad support.

13. **Health check is not a dependency/readiness check. (Confirmed operational limitation.)**  
    `/health` always returns `{ status: "ok" }`; it does not check PostgreSQL, Redis, worker progress, or GitHub configuration. Compose can therefore consider the API healthy while required integrations are unavailable.  
    **Fix:** distinguish liveness from readiness, expose safe dependency state, and alert on queue/outbox backlog and worker failures.

14. **No cost, token, or production telemetry. (Confirmed operational gap.)**  
    Per-PR AI file limits and analyzer durations are useful safeguards, but there is no token/cost accounting, metrics endpoint, tracing, error aggregation, alerting, or SLO.  
    **Fix:** record provider/model, request count, token usage, duration, analyzer status, queue latency, and estimated cost without logging source code or secrets.

15. **Docker socket is a host-control boundary. (Documented, conditional deployment risk.)**  
    `compose.yaml` mounts `/var/run/docker.sock` into API and worker and grants a Docker group. The README warns that this is effectively host-administrator access and calls Compose local-only. It must not be treated as a safe multi-tenant production sandbox.  
    **Fix:** move analyzers to a dedicated isolated runner/daemon with strict authorization and no shared host socket.

### 5.3 Low priority / maintainability

16. **Fastify deprecation warning.**  
    `apps/api/src/app.ts` uses the deprecated top-level `disableRequestLogging` option. Tests emit `FSTDEP023`; this is not currently a failure, but it should be migrated before Fastify 6.

17. **No CI workflow was found.**  
    No `.github/workflows` files or repository YAML workflows were found (the only YAML file is `compose.yaml`). Local checks pass, but there is no repository automation demonstrating tests/builds on pull requests or dependency/security checks.

18. **Database retention/privacy lifecycle is undefined.**  
    Dashboard sessions expire and installation deletion is represented, but no scheduled cleanup or retention policy for old sessions, webhook deliveries, jobs, findings, or review history was found. Define export/deletion and retention behavior before multi-tenant production use.

### Prompt-injection and AI-hallucination risks

Prompts explicitly label repository content as untrusted and use randomized boundaries. The detector also requires structured JSON and source evidence; the verifier can reject unsupported findings. These are good mitigations, not guarantees that a model will ignore malicious instructions embedded in code/comments. The AI has no code-execution tools, which reduces impact. Continue treating every AI finding/suggestion as untrusted, never execute model-generated fixes, and add adversarial benchmark cases.

Code is sent to Groq when `GROQ_API_KEY` is configured. Secret redaction exists, but it is heuristic and cannot ensure all confidential data is removed. Document provider/data handling and offer explicit opt-in/disable controls suitable for private repositories.

## 6. AI Review Quality: What It Can and Cannot Claim

The AI analyzes JS/TS source and selected context, requests structured findings, checks evidence against source, and asks a verifier to accept/reject findings. That is more substantive than generic review text. There is **no measured accuracy claim**.

| Issue category | Current support | Reason |
|---|---|---|
| Logic errors / edge cases | **Possible, unmeasured** | Groq detector can reason about supplied code; no benchmark establishes recall or precision. |
| Null/undefined errors | **Partial** | TypeScript semantic diagnostics can detect some cases when relevant files/types are in the snapshot; AI may identify others. Snapshot is incomplete. |
| Authentication/authorization flaws | **Possible, weakly grounded** | Risk domain/path heuristics and AI are present, but there is no dedicated default auth-flow or taint analysis. |
| SQL injection | **Weak/unsupported by default** | No dedicated SQL-injection rule was found in the built-in rules. AI may flag obvious cases; Semgrep is optional and not wired into webhook reviews. |
| XSS | **Partial** | Direct `innerHTML` assignment is a heuristic. It is not a source-to-sink taint engine. |
| Secrets/insecure data handling | **Partial** | One hardcoded-secret regex and redaction exist; Gitleaks is optional and skipped by the standard worker path. |
| Race conditions/concurrency | **AI-only, unmeasured** | No dedicated race detector or concurrency analysis was found. |
| Incorrect API usage | **Partial** | AI can inspect visible code; there is no complete dependency/type context or API-specific ruleset. |
| React mistakes | **Partial** | ESLint React/hooks rules run on JS/TSX; this is not a complete Next.js framework analysis. |
| Node.js security/performance | **AI-only/heuristic** | No dedicated Node security or performance profiler runs in the normal webhook path. |
| Suggested fixes | **Unverified** | The model produces recommendations, but suggestions are not compiled, executed, or evaluated against tests. |

Recommended benchmark: freeze a set of real PRs with maintainer-confirmed findings and deliberately injected defects across these categories. Track precision, recall, false positives per PR, critical misses, evidence correctness, line-location correctness, AI-unavailable rate, latency, tokens/cost, and analyzer contribution. Maintain a held-out set and compare changes against it. Do not publish an accuracy percentage until the benchmark is run reproducibly.

## 7. Comparison with Open-Source Projects

This is a comparison of the public repository descriptions/READMEs, not an exhaustive code audit of those projects. External project claims are theirs and were not independently benchmarked here.

| Project | Publicly documented approach | Useful idea for ReviewPilot |
|---|---|---|
| [Alibaba Open Code Review](https://github.com/alibaba/open-code-review) | Hybrid deterministic checks plus an LLM agent with tools for reading/searching code; bundles related files; applies rules matched to file characteristics; describes AACR-Bench evaluation. | Add bounded related-file bundles and a benchmark workflow before expanding prompts. |
| [Qodo PR-Agent](https://github.com/qodo-ai/pr-agent) | Community-maintained open-source project; supports several Git providers/deployments/models, prompt/config customization, PR compression, and provider-credential end-to-end tests. | Keep provider/Git-provider boundaries explicit; add compression for large changes and credential-gated end-to-end integration tests. |
| [Kodus AI](https://github.com/kodustech/kodus-ai) | Self-hosted/BYOK product with API, dashboard, worker, and webhook services; repository/team rules and engineering-effectiveness metrics are emphasized. | Add durable repository rules and operational/effectiveness measurement before advanced analytics. |
| [OpenQodex](https://github.com/openqodex/openqodex) | Local/CI review approach with scanners, code graph context, candidate findings with quoted evidence, and a separate verifier stage. | Strengthen quote/source verification, changed-file scanner integration, and measured multi-stage validation. |

ReviewPilot already has several valuable analogous patterns: diff-based reviewing, deterministic checks combined with AI, evidence validation/verifier, queue/outbox reliability, and comment idempotency. Do not replace these wholesale; prioritize missing configuration, safe ownership checks, richer bounded context, scanner wiring, and evaluation.

## 8. Testing, Builds, and Verification

### Commands run for this audit

| Check | Result |
|---|---|
| `npm run typecheck` | **Passed** for review engine, API, and web. |
| `npm test` | **Passed:** review engine 20 files / 92 tests; API 15 files / 126 passed / 6 skipped; web 1 file / 1 test. Total: **219 passed, 6 skipped**. |
| `npm run build` | **Passed** for review engine, API, and Vite web production bundle. |
| `npm audit --json` | **Passed:** zero vulnerabilities reported at audit time. |
| `docker compose --env-file .env.example config` | **Passed:** Compose configuration parses. |
| Live Docker/API/GitHub/AI integrations | **Not verified.** Compose config validation is not a Docker image build or container startup. Docker daemon was unavailable in the earlier project validation; no real GitHub App or Groq credentials were used in this audit. |

The six skipped tests are optional live PostgreSQL/Redis/worker integration suites guarded by `DATABASE_LIVE_TEST_URL` and `REDIS_LIVE_TEST_URL`. GitHub and Groq tests primarily mock external clients. The frontend suite has one server-render smoke test and does not test dashboard interactions or network flows.

The API tests emit Fastify’s `FSTDEP023` deprecation warning for `disableRequestLogging`. This does not fail current checks.

## 9. Remaining Work - Complete Development Checklist

### Frontend remaining work

- Add review-job status/progress and refresh saved history after queueing.
- Add review detail navigation, finding feedback controls, and repository settings.
- Add UI/API integration tests for OAuth states, errors, queueing, history, and CSRF.
- Avoid presenting sample demo data as repository-connected review input; clearly separate demo/manual-review mode from GitHub-connected workflow.

### Backend remaining work

- Convert unexpected review failures to sanitized 500 responses.
- Add a controlled job-status and failed-job operations API with installation-scoped authorization.
- Add bounded readiness endpoints and lifecycle/retention cleanup.

### AI engine remaining work

- Improve bounded repository context beyond changed files; include dependency/caller/test context when safe and relevant.
- Add adversarial prompt-injection, evidence, line-location, and hallucination benchmark cases.
- Track model usage/cost and compare prompts/models against a held-out dataset.
- Validate suggested fixes against compilation/tests before presenting them as verified fixes.

### GitHub integration remaining work

- Validate real App installation, OAuth, webhook delivery retries, permissions, check lifecycle, and comment updates in a test repository.
- Restrict reconciliation to bot-authored/DB-confirmed comments.
- Decide whether Check Runs are mandatory or independently recoverable.

### Database remaining work

- Run live PostgreSQL migration/integration tests.
- Add retention/export/deletion policies and scheduled cleanup.
- Persist repository configuration and finding feedback with appropriate indexes and authorization.

### Security remaining work

- Enforce production auth as a fail-closed startup requirement.
- Replace Docker socket execution with a dedicated isolated analyzer runner for production.
- Document Groq data transfer and provide explicit private-repo policy controls.
- Add adversarial tests for prompt injection, marker spoofing, authorization boundaries, and malformed webhook payloads.

### Testing remaining work

- Run the optional PostgreSQL, Redis, and end-to-end worker suites in CI.
- Add live GitHub/Groq contract tests in a controlled test account/repository.
- Add browser-level dashboard tests, security tests, benchmark tests, and reliability/load tests.

### DevOps and deployment remaining work

- Add CI workflows for typecheck, tests, build, dependency scanning, and migration validation.
- Build and run the Compose images on a Docker-capable host; exercise health checks and migrations.
- Create a production deployment design with HTTPS, managed secrets, isolated analyzer runner, backups, and rollback.
- Add metrics, tracing, logs/alerts, queue/outbox dashboards, and incident runbooks.

### Documentation remaining work

- Keep README claims aligned with runtime wiring: clearly state that scanners are not enabled in webhook reviews yet and that AST context is limited to supplied snapshot files.
- Add a requirement-to-test traceability matrix and operational setup/permission checklist.
- Document model data handling, supported languages, score methodology/limitations, and failure/retry behavior.

### Production-readiness remaining work

- Resolve the high-priority items in section 5.
- Complete live integration tests and a measured benchmark.
- Define SLOs, security response, data retention, capacity, and cost budgets.
- Do not declare production readiness based only on passing unit tests/builds.

## 10. Prioritized Development Roadmap

Tasks are ordered by dependency and risk. Each task lists priority, dependency, likely modules, and acceptance criteria.

### Phase 1: Critical fixes

1. **Fix comment ownership reconciliation — P0.** Depends on current publisher flow. Modules: `github/pr-comment-publisher.ts`, GitHub comment types/tests. **Accept:** forged user-authored summary/inline markers are never adopted or modified; bot-authored comments still reconcile after retry.
2. **Fail closed on production auth — P0.** Depends on deployment environment contract. Modules: `apps/api/src/app.ts`, `compose.yaml`, deployment config/tests. **Accept:** production cannot start with review auth disabled or required session storage absent; default local mode remains documented.
3. **Correct internal error handling — P1.** Modules: `apps/api/src/app.ts`, API tests. **Accept:** validation/diff errors remain 4xx; unexpected exceptions are logged safely and return generic 500 with no raw internals.
4. **Fix Code Strength missing-metric semantics — P1.** Modules: `scoring.ts`, `scoring.test.ts`, pipeline serialization/UI. **Accept:** unmeasured reliability/performance are unavailable; measured-without-score is rejected/unavailable; total and measured weights reflect only real inputs.
5. **Decouple or preflight Check Runs permission — P1.** Modules: `worker/review-processor.ts`, GitHub client and worker tests. **Accept:** documented permission failure is deterministic and cannot silently prevent a review unless configured as a hard requirement.

### Phase 2: Complete the MVP

6. **Wire scanner policy into webhook reviews — P1.** Depends on repository-config design. Modules: `WorkerReviewOptions`, `review-processor.ts`, analyzer config, worker tests. **Accept:** enabled scanners run for GitHub jobs, report skipped/unavailable/error accurately, and use locked-down runner settings.
7. **Persist repository configuration — P1.** Depends on schema/API authorization design. Modules: Prisma schema/migrations, DB repository, dashboard routes/UI, worker. **Accept:** authorized users can set per-repo include/ignore patterns, review mode, confidence, and scanner policy; worker applies settings.
8. **Add review job status and history refresh — P1.** Depends on job repository/API contract. Modules: dashboard routes, `App.tsx`, tests. **Accept:** user sees queued/running/completed/failed status and completed result appears without manual reload.
9. **Implement finding feedback — P1.** Depends on feedback taxonomy and ownership model. Modules: Prisma, API, `App.tsx`, finding types. **Accept:** authorized reviewer feedback persists against a finding and can be queried for evaluation.
10. **Expand bounded repository context — P1.** Depends on safe snapshot strategy and API budget. Modules: `pr-snapshot-loader.ts`, GitHub client, AST context. **Accept:** selected unchanged callers/dependencies/tests are resolved at the pinned head SHA within explicit file/byte/time limits.
11. **Enable real integration test path — P1.** Depends on test GitHub App and isolated services. Modules: API/worker tests, CI secrets/config. **Accept:** a controlled PR test exercises webhook -> DB/outbox -> Redis -> worker -> result/comment/check; skips are explicit when credentials are absent.

### Phase 3: Improve AI intelligence

12. **Create a labeled defect benchmark — P1.** Modules: new benchmark fixtures/scripts, CI reporting. **Accept:** repeatable precision/recall, false-positive, critical-miss, evidence/line accuracy, latency, and cost results exist by category.
13. **Add adversarial AI security/evidence tests — P1.** Depends on benchmark harness. Modules: AI prompts, validator/verifier, tests. **Accept:** prompt-injected code cannot change policy; unsupported quotes/locations are rejected; no code execution occurs.
14. **Calibrate risk and severity — P2.** Depends on benchmark labels. Modules: `risk.ts`, rule metadata, tests. **Accept:** thresholds are explained and versioned; evaluation shows impact on false positives and critical misses before defaults change.
15. **Validate proposed fixes — P2.** Depends on safe test/compile harness. Modules: AI response schema, review engine, isolated runner. **Accept:** no suggestion is labeled verified unless it passes appropriate static checks/tests; unvalidated suggestions are clearly marked.

### Phase 4: Production readiness

16. **Replace shared Docker socket with analyzer runner — P0 for production.** Depends on deployment design. Modules: analyzer runner interface, Compose/deployment config. **Accept:** API/worker cannot control the host Docker daemon; analyzer workloads have tenant isolation, quotas, and auditable lifecycle.
17. **Add readiness, metrics, and alerts — P1.** Modules: Fastify health routes, worker, queue/outbox, telemetry. **Accept:** readiness reflects required DB/Redis state; queue lag, failures, retries, review latency, and provider failures are observable and alertable.
18. **Add cost budgets and usage ledger — P1.** Depends on provider metadata access. Modules: `ai-provider.ts`, review persistence, metrics. **Accept:** each review has bounded calls/tokens/estimated cost and organization-level limit/alert behavior.
19. **Add CI and production deployment validation — P1.** Modules: `.github/workflows`, image/deploy config, migration checks. **Accept:** PR CI passes typecheck/tests/build/audit; deployment validates migrations, HTTPS, secrets, permissions, rollback, and backups.

### Phase 5: Advanced features

20. **Add team settings/analytics and broader language support — P2.** Depends on tenancy/config, feedback, and benchmark foundations. Modules: dashboard/API/schema/analyzers. **Accept:** each new feature is permission-scoped and benchmarked before it is exposed as supported.

## 11. Scorecard

These are audit assessments, not measured product performance:

| Area | Assessment | Rationale |
|---|---:|---|
| Frontend | **6/10** | Working connected dashboard and review UI; one large component, limited status/feedback/configuration, minimal UI tests. |
| Backend | **7/10** | Strong modular API, transaction outbox, queue/worker and publication flow; error mapping and operational surfaces need work. |
| AI engine | **5/10** | Evidence-aware two-pass design and bounded calls; narrow context/scope and no accuracy benchmark. |
| GitHub integration | **7/10** | Broad App/OAuth/webhook/comment/Check implementation; live setup unverified and comment ownership needs correction. |
| Database | **7/10** | Good workflow schema/migrations and transactional persistence; live integration and retention policies remain. |
| Security | **6/10** | Strong HMAC, CSRF, redaction and analyzer controls; production auth/socket boundary and comment-author issue remain. |
| Testing | **6/10** | 219 tests pass with useful subsystem coverage; live integrations are skipped/mocked and UI test is only render-level. |
| DevOps | **4/10** | Compose and Dockerfiles exist and config parses; no CI workflow or verified image/runtime deployment. |
| Production readiness | **4/10** | Needs auth hardening, isolated runners, live integration, observability, cost limits, retention, and operational validation. |

## 12. Top 20 Remaining Tasks

1. **P0** Fix comment marker ownership; prevent user-authored comments from being treated as ReviewPilot comments.
2. **P0** Make production review-route auth fail closed; prevent Compose’s development default from reaching production.
3. **P0** Move analyzer execution off the shared host Docker socket before production.
4. **P1** Return sanitized 500s for unexpected `/api/review` and `/api/review/diff` failures.
5. **P1** Correct reliability/performance Code Strength handling for absent metrics.
6. **P1** Decide and implement Check Runs permission failure behavior.
7. **P1** Wire configured security/dependency scanners into webhook worker jobs.
8. **P1** Persist repository-level review/scanner configuration.
9. **P1** Add job status endpoint and dashboard progress/history refresh.
10. **P1** Implement durable finding feedback.
11. **P1** Fetch bounded unchanged repository context at pinned SHA for AST/type/AI review.
12. **P1** Run live PostgreSQL/Redis/outbox/worker integration tests.
13. **P1** Run GitHub App OAuth/webhook/Check/comment contract tests in a test repository.
14. **P1** Build labeled real/injected-defect benchmark and publish no score until measured.
15. **P1** Add prompt-injection, evidence-forgery, marker-spoofing, and authorization tests.
16. **P1** Add provider usage/cost accounting and configurable budgets.
17. **P1** Add dependency readiness, queue/outbox metrics, tracing, logs, and alerts.
18. **P1** Add CI workflows for typecheck, tests, build, dependency checks, and migrations.
19. **P2** Define data retention, deletion/export, and installation-uninstall lifecycle.
20. **P2** Add tested additional language analyzers, team analytics, and advanced dashboard features only after benchmark/config foundations.

## 13. Critical Issues and Final Verdict

### Critical issues to address before production

- Comment reconciliation accepts marker-bearing comments without confirming the author.
- Production review-route authentication depends on `NODE_ENV`; Compose defaults it to development.
- Docker socket access gives API/worker effective control over the Docker host and is suitable only for a deliberately trusted local environment.
- Default GitHub PR worker path does not run optional Semgrep/Gitleaks/dependency scanners.
- Reliability Code Strength is reported as measured 100 without a measurement.
- No live end-to-end integration, benchmark, cost accounting, or production monitoring has been demonstrated.

### What is already good

- The raw webhook signature check is correctly ordered before payload parsing and uses constant-time comparison.
- PostgreSQL outbox plus deterministic BullMQ jobs is a sound reliability pattern.
- Stale-head checks and publication leases reduce stale/duplicate PR output.
- Code is analyzed without executing repository scripts; the TypeScript diagnostic host uses a virtual filesystem and strips untrusted compiler plugins.
- AI output is structured and evidence-checked; secret redaction and per-PR call/file limits exist.
- Inline comments are mapped to valid diff lines, and comments/results are persisted for reconciliation/history.
- OAuth sessions are hashed in storage and dashboard writes are CSRF protected.
- Current typecheck, tests, build, Compose config, and dependency audit are green.

### Final answers

1. **How much MVP is implemented?** About **60% by equal-weight requirement breadth**: 7 complete, 10 partial, 3 missing. The actual live-integration confidence is lower.
2. **Functional product or prototype?** A substantial early MVP implementation with a real intended end-to-end path, not merely a static prototype. Its live GitHub/Docker/DB/Redis/Groq behavior still needs verification.
3. **What blocks production?** Comment ownership, fail-closed auth/configuration, Docker host boundary, non-integrated scanners, inaccurate score semantics, absent benchmark/cost/observability, and no live end-to-end validation.
4. **What first?** Fix comment ownership, enforce production auth, correct score semantics and error handling, then wire scanners and run live end-to-end tests.
5. **What should not be rebuilt?** Preserve the webhook validation, outbox/queue architecture, worker lifecycle, diff/changed-line review pipeline, AI evidence/verifier flow, Prisma persistence, and current dashboard/API integration. Extend and test them.
