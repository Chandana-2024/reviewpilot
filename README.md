# ReviewPilot — AI-Powered Code Review Bot

**Phase:** Phase 2 (PR Diff Ingestion & Repository Intelligence)  
**Stack:** TypeScript, React + Vite, Fastify, Zod, ESLint, `ts-morph`, Groq SDK, Vitest

ReviewPilot combines deterministic static analysis, isolated TypeScript type checking, `ts-morph` AST repository context retrieval, token-budgeted context packaging, optional security tool adapters, and two-pass AI review (detection + evidence validation + verification).

---

## Phase 2 Architecture

- `packages/review-engine/src/`
  - `types.ts`: Shared Zod schemas (`ReviewRequestSchema`, `FindingSchema`) and finding contracts supporting GitHub PR integration fields.
  - `index.ts`: In-memory ESLint (`no-debugger`, `no-unreachable`, `no-constant-condition`, `no-dupe-keys`, `@typescript-eslint/no-unused-vars`, `@eslint-react`, `eslint-plugin-react-hooks`), TypeScript syntax transpilation, and regex security checks.
  - `risk.ts`: Final PR risk evaluation (`Critical`, `High`, `Medium`, `Low`) combining severity, confidence, verification status, and blast radius (Authentication, Authorization, Payment processing, Sensitive data, Public APIs).
  - `scoring.ts`: Weighted 7-dimension Code Strength Score (0–100) across Correctness (25%), Security (25%), Reliability (15%), Testing (15%), Maintainability (10%), Performance (5%), and Type Safety (5%). Unmeasured dimensions are explicitly marked `unavailable` rather than awarded fabricated 100s.
  - `ranking.ts`: Deterministic finding ranking by severity, security priority, blast radius, confidence, and verification status.
  - `confidence.ts`: Configurable confidence thresholds preserving deterministic findings and handling unknown confidence via documented policy.
  - `limits.ts`: Configurable comment cap applied after ranking, preserving `allFindings` separately from the capped presentation `findings` list.
  - `dedup.ts`: Conservative cross-source and cross-tool deduplication (deterministic, AI, and dependency scanners) preserving metadata without merging distinct security issues.
  - `diff/`: Unified Git diff parser (`parser.ts`), configurable changed-file filter (`filter.ts`), and changed-line review mapper (`review.ts`).
  - `context/`: Read-only in-memory `ts-morph` AST context retrieval (`ast.ts`) and secret-safe token-budgeted context builder (`builder.ts`).
  - `diagnostics/`: Isolated TypeScript semantic project type-checking (`typescript.ts`).
  - `analyzers/`: Sandboxed external security adapters (`semgrep.ts`, `gitleaks.ts`, `npm-audit.ts`, `osv-scanner.ts`) via `runner.ts`.
  - `pipeline/`: Unified multi-file PR diff review pipeline (`repository-review.ts`).
- `apps/api/src/`: Fastify API (`GET /health`, `POST /api/review`, `POST /api/review/diff`), Groq detector (`ai-review.ts`), evidence validator (`ai-evidence-validator.ts`), and AI verifier (`ai-verifier.ts`).
- `apps/web/src/`: React + Vite interface supporting both Single File and PR Diff review modes.

---

## Diff Ingestion & Changed-Line Mapping

1. **Unified Diff Parsing** (`parseUnifiedDiff`): Parses `diff --git` and plain unified diffs across multiple files and hunks, distinguishing `added`, `deleted`, `modified`, and `renamed` files, handling empty/binary files, tracking exact 1-based old/new line numbers, and rejecting malformed diffs with `DiffParseError`.
2. **File Exclusion Configuration** (`filterChangedFiles`): Normalizes Windows (`\`) and Unix (`/`) paths, blocks path traversal (`..`, absolute paths, drive letters), and skips generated/vendor paths by default:
   - Directories: `node_modules/`, `dist/`, `build/`, `coverage/`, `.next/`, `generated/`, `vendor/`
   - Lockfiles: `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`
   - Minified bundles & declarations: `*.min.js`, `*.min.mjs`, `*.min.cjs`, `*.d.ts`, `*.d.mts`, `*.d.cts`
   - Configurable via `ignorePatterns` and `includePatterns` (safe overrides never bypass path traversal checks).
3. **Review Modes** (`mapFindingsToChangedLines`):
   - `changed-lines` *(default for PR review)*: Keeps findings touching added lines (including multi-line vulnerabilities spanning unchanged supporting lines, anchored via `inlineCommentLine` to an added line). Never comments on deleted lines and excludes pre-existing unchanged-line issues.
   - `hybrid`: Includes changed-line findings plus hunk-context findings marked `preExisting: true`.
   - `full-file`: Evaluates entire changed files while distinguishing `added`, `context`, and `unchanged` findings.

---

## AST Context Retrieval & Token Budget

- **AST Retrieval** (`retrieveAstContext`): Builds an in-memory, read-only `ts-morph` project from supplied snapshot files (never executing repository code and skipping ignored paths). Retrieves imports, exported functions, function/method/class definitions, interfaces, type aliases, variables, callers, callees, and related test files (`*.test.*`, `*.spec.*`, `__tests__/*`). Records explicit `limitations` when unresolved imports, dynamic imports, or reflection limit call-graph completeness.
- **Token-Budgeted Context Builder** (`buildContextPackage`): Uses a pluggable `TokenEstimator` (defaulting to a conservative character-based estimator) to assemble a structured `ContextPackage` in strict priority order:
  1. Changed hunks
  2. Enclosing/changed function definitions
  3. Related types & interfaces
  4. Callers & callees
  5. Related test excerpts
  - Deduplicates snippets, truncates safely on line boundaries, tracks `included` and `excluded` entries with reasons, and **redacts/excludes discovered secrets** so credentials never enter AI prompts.

---

## Analyzers & Tool Availability Behavior

| Analyzer | Required or Optional | Behavior When Unavailable / Unconfigured |
|---|---|---|
| Deterministic (ESLint, TS syntax, regex security) | **Built-in (Always active)** | Runs in memory on every JS/TS review. |
| Isolated TypeScript Type Checker (`TS-TYPE-*`) | **Built-in (Configurable, default on)** | Gracefully falls back if `tsconfig.json` is missing/invalid; strips untrusted `compilerOptions.plugins`. |
| AI Detector + Evidence Validator + Verifier (Groq) | **Optional** (`GROQ_API_KEY`) | Returns `aiReviewStatus: "skipped"` if no key, or `"unavailable"` on API/schema error without failing the review. |
| Semgrep (`semgrep`) | **Optional** (`analyzers.semgrep.enabled`) | Returns `skipped` unless enabled; `unavailable` if executable is missing; `error` on timeout/invalid JSON. |
| Gitleaks (`gitleaks`) | **Optional** (`analyzers.gitleaks.enabled`) | Runs with `--no-git --redact` and redacts secrets in findings; returns `unavailable` if missing. |
| npm audit (`npm`) | **Optional** (`analyzers.npmAudit.enabled`) | Requires `package.json` + `package-lock.json`; copies only manifest/lockfile (never `.npmrc`), uses `--ignore-scripts`. |
| OSV-Scanner (`osv-scanner`) | **Optional** (`analyzers.osvScanner.enabled`) | Scans lockfiles in temp sandbox; cross-tool deduplicated against `npm-audit` by package + CVE/GHSA ID. |

Partial failure of any optional analyzer never crashes or invalidates the overall review.

---

## API Usage

### Requirements & Local Run

- Node.js 20+ and npm 10+

```bash
npm install
npm run dev
```

- Frontend: `http://127.0.0.1:5173`
- API: `http://127.0.0.1:3001`
- Health Check: `GET /health`

### `POST /api/review` (Single-File Review)

```json
{
  "filename": "src/example.ts",
  "code": "export function run(x: string) { return eval(x); }"
}
```

### `POST /api/review/diff` (PR Diff & Repository Intelligence Review)

```json
{
  "repositoryId": "Chandana-2024/reviewpilot",
  "pullRequestId": 12,
  "baseSha": "1111aaaa",
  "headSha": "2222bbbb",
  "diff": "diff --git a/src/app.ts b/src/app.ts\n...",
  "files": {
    "tsconfig.json": "{\"compilerOptions\":{\"strict\":true}}",
    "src/app.ts": "..."
  },
  "config": {
    "reviewMode": "changed-lines",
    "minConfidence": 0.5,
    "maxComments": 25,
    "tokenBudget": 4000,
    "enableTypeCheck": true,
    "enableAstContext": true,
    "analyzers": {
      "semgrep": { "enabled": false },
      "gitleaks": { "enabled": false },
      "npmAudit": { "enabled": false },
      "osvScanner": { "enabled": false }
    }
  }
}
```

Environment variables (`.env`, never commit actual secrets):
- `GROQ_API_KEY`: Optional Groq API key for two-pass AI review.
- `GROQ_MODEL`: Optional Groq model override (default `openai/gpt-oss-120b`).
- `REVIEW_MIN_CONFIDENCE`: Optional confidence threshold `[0, 1]` (default `0.5`).
- `REVIEW_MAX_COMMENTS`: Optional presentation comment cap (default `25`).
- `GITHUB_APP_ID`: GitHub App numeric ID (Stage 3).
- `GITHUB_PRIVATE_KEY`: GitHub App PEM private key (supports multi-line, `\n`-escaped, or base64-encoded PEM).
- `GITHUB_WEBHOOK_SECRET`: Shared HMAC-SHA256 webhook secret configured in your GitHub App settings.
- `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`: Optional GitHub App OAuth client credentials.
- `REDIS_URL`: Redis connection URL (`redis://...` or `rediss://...`) for BullMQ job queuing.
- `QUEUE_MAX_ATTEMPTS` / `QUEUE_BACKOFF_DELAY_MS` / `QUEUE_JOB_TIMEOUT_MS`: Optional BullMQ retry, exponential backoff, and job lock timeout settings.
- `DATABASE_URL`: PostgreSQL connection string (`postgresql://user:password@host:5432/reviewpilot?schema=public`) for Prisma persistence.

### `POST /api/webhooks/github` (GitHub App Webhook Receiver — Stage 3 Milestone 3)

- **Required headers:**
  - `Content-Type: application/json`
  - `X-Hub-Signature-256: sha256=<hex>`
  - `X-GitHub-Event`: Event name (`pull_request`, `installation`, or `installation_repositories`)
  - `X-GitHub-Delivery`: Unique GitHub delivery ID
- **Supported events & actions:**
  - `pull_request`: `opened`, `synchronize`, `reopened`, `ready_for_review`, `closed`
  - `installation`: `created`, `deleted`, `suspend`, `unsuspend`, `new_permissions_accepted`
  - `installation_repositories`: `added`, `removed`
- **Security verification:**
  - An encapsulated Fastify JSON parser preserves the exact raw `Buffer` bytes exclusively for `/api/webhooks/github` without altering `/api/review` or `/api/review/diff`.
  - `X-Hub-Signature-256` is verified against the raw bytes using HMAC-SHA256 with `GITHUB_WEBHOOK_SECRET` and `crypto.timingSafeEqual` before parsing JSON or trusting any payload fields.
  - Payload structures, repository/owner identifiers, installation IDs, and SHAs are strictly validated with Zod; webhook secrets, signatures, and raw payloads are never logged.
  - Accepted non-duplicate events return `202 Accepted` immediately; unsupported events/actions return `202` with `status: "ignored"` without invoking downstream handlers.
- **Current Stage 3 Milestone 4 behavior:** Validated webhook events are normalized (without raw payloads or secrets) and enqueued into Redis-backed BullMQ queues (`reviewpilot-pr-reviews` for PR reviews, `reviewpilot-installation-lifecycle` for installation events) with deterministic job IDs (`pr-review__inst-<id>__repo-<id>__pr-<num>__sha-<sha>`). Delivery IDs are only marked seen after queue insertion succeeds; if Redis is unavailable or unconfigured (`REDIS_URL`), the webhook returns `503` so GitHub can retry. Permanently failed jobs are retained in BullMQ's failed set (up to `500` jobs) and can be inspected via `getFailedReviewJobs()` or replayed via `retryFailedReviewJob(jobId)`.

### Local Redis Setup (Windows)

Redis is not bundled with ReviewPilot. To run durable queuing locally on Windows:

1. **Option A — Docker Desktop (recommended):**
   ```powershell
   docker run -d --name reviewpilot-redis -p 6379:6379 redis:7-alpine
   ```
2. **Option B — Managed Redis or Memurai / WSL2 Redis:**
   Point `REDIS_URL` in `.env` to your Redis endpoint (for example, `REDIS_URL=redis://127.0.0.1:6379` or `rediss://...`).

**Verify Redis connectivity from PowerShell:**
```powershell
Test-NetConnection -ComputerName 127.0.0.1 -Port 6379
# Or using Docker:
docker exec -it reviewpilot-redis redis-cli ping
# Run optional live Redis integration test:
$env:REDIS_LIVE_TEST_URL="redis://127.0.0.1:6379"; npm test --workspace @review-bot/api
```

### Local PostgreSQL & Prisma Setup (Windows)

PostgreSQL is not bundled with ReviewPilot. When `DATABASE_URL` is configured, webhooks use Prisma's Transactional Outbox pattern (`WebhookDelivery`, `ReviewJob`, `Installation`, and `OutboxEvent` committed in one PostgreSQL transaction) instead of in-memory deduplication.

1. **Option A — Docker Desktop:**
   ```powershell
   docker run -d --name reviewpilot-postgres -e POSTGRES_USER=reviewpilot -e POSTGRES_PASSWORD=reviewpilot_dev -e POSTGRES_DB=reviewpilot -p 5432:5432 postgres:16-alpine
   ```
2. **Option B — Local PostgreSQL Installer or Managed PostgreSQL:**
   Create a database named `reviewpilot` and set `DATABASE_URL` in `.env` (never commit `.env`):
   ```powershell
   $env:DATABASE_URL="postgresql://reviewpilot:reviewpilot_dev@127.0.0.1:5432/reviewpilot?schema=public"
   ```
3. **Generate Prisma Client, run migrations, and verify connectivity:**
   ```powershell
   npm run db:generate
   npm run db:migrate
   Test-NetConnection -ComputerName 127.0.0.1 -Port 5432
   # Run optional live PostgreSQL integration test:
   $env:DATABASE_LIVE_TEST_URL="postgresql://reviewpilot:reviewpilot_dev@127.0.0.1:5432/reviewpilot?schema=public"; npm test --workspace @review-bot/api
   ```

---

## Verification

```bash
npm run typecheck
npm test
npm run build
```

---

## Security & Known Limitations

- **Untrusted code isolation**: Submitted source code and repository snapshots are analyzed as text/AST in memory or isolated temporary workspaces. Arbitrary repository npm scripts and `tsconfig` compiler plugins are never executed.
- **Process sandboxing**: External CLI analyzers run via `execFile` (`shell: false`) with explicit argument arrays, timeouts, output caps, and sanitized environments stripped of `GROQ_API_KEY`, `GITHUB_TOKEN`, and `.npmrc` tokens.
- **Path validation**: Requests reject `..`, null bytes, drive-letter paths, and absolute paths.
- **Partial call graphs**: Static AST analysis cannot completely resolve dynamic imports (`import(expr)`), reflection, or missing third-party packages; these limitations are surfaced explicitly.
- **Unmeasured metrics**: Testing and Performance Code Strength dimensions remain `unavailable` until real test/benchmark signals are supplied in Phase 3+.
- **Stage 3 status (Milestones 2–5):** GitHub App authentication, installation token caching, Octokit PR/diff/file retrieval, raw-body HMAC-SHA256 webhook verification, Redis-backed BullMQ queuing, and PostgreSQL/Prisma persistence (Transactional Outbox) are implemented. Outbox dispatching, full production background worker execution, automated PR review publishing, Check Runs, and Docker sandboxing are pending upcoming Stage 3 milestones.
