# ReviewPilot AI — Security Controls & Dependency Audit

## 1. Implemented Security Controls

| Area | Control | Source Evidence |
|---|---|---|
| **Webhook authentication** | Raw-body `Buffer` preserved exclusively for `/api/webhooks/github`; HMAC-SHA256 verified with `crypto.timingSafeEqual` **before** JSON parsing | `apps/api/src/github/webhook-routes.ts`, `webhook-validator.ts` |
| **Production fail-closed config** | Unset/blank `NODE_ENV` defaults to `production`; rejects missing DB, OAuth credentials, non-HTTPS `WEB_ORIGIN` / `GITHUB_OAUTH_CALLBACK_URL`, wildcard `*`, blank webhook secret, or `REVIEW_AUTH_REQUIRED=false` | `apps/api/src/auth/security-config.ts` |
| **OAuth & Sessions** | Random `state` cookie (`HttpOnly`, `SameSite=Lax`, 5 min TTL) checked with constant-time compare; SHA-256 hashed session tokens in PostgreSQL; `Secure` cookies in production | `apps/api/src/auth/dashboard-auth.ts`, `dashboard-session.ts` |
| **CSRF Protection** | Double-submit cookie (`reviewpilot_csrf`) + `x-csrf-token` header required with constant-time compare on all state-changing routes (`POST`/`PUT`) including logout and manual review routes in production | `apps/api/src/auth/dashboard-session.ts`, `app.ts`, `dashboard-routes.ts` |
| **Tenant isolation & authorization** | Every dashboard query filters by `session.installationIds` and active installation status; cross-tenant repo settings, queue-review (`resolveAuthorizedRepository`), and finding feedback return `404` | `apps/api/src/auth/dashboard-routes.ts` |
| **Rate limiting** | Strict global `30 req/min` protects `/api/review`, `/api/review/diff`, webhooks, auth, and `POST .../review`; authenticated dashboard read routes use `120 req/min` | `apps/api/src/app.ts`, `apps/api/src/auth/dashboard-routes.ts` |
| **Input & path validation** | Strict Zod schemas (`.strict()`), path traversal / drive-letter / absolute-path blocking (`isUnsafeRepoPath`), glob pattern rejection (`..`, `\r`, `\n`, `\0`), bounded diff/file/lockfile sizes | `apps/api/src/app.ts`, `dashboard-routes.ts`, `packages/review-engine/src/diff/filter.ts` |
| **Database query safety** | Parameterized Prisma ORM queries only; no raw interpolated SQL anywhere in the codebase | `apps/api/src/db/` |
| **Frontend headers & XSS** | `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `X-Frame-Options: DENY`, strict `Content-Security-Policy` (`object-src 'none'`, `frame-ancestors 'none'`, `form-action 'self' https://github.com`); React JSX escapes all user-provided strings (no `dangerouslySetInnerHTML`) | `apps/web/nginx.conf`, `apps/web/src/` |
| **Secret redaction** | Logs and errors redact `gsk_*`, `sk-*`, `gh[pousr]_*`, `github_pat_*`, `Bearer *`, and `postgresql://`/`redis://` passwords; `/ready` never returns error strings or stack traces; context builder strips/redacts secrets before LLM prompts | `apps/api/src/app.ts`, `ai-secret-redactor.ts`, `worker-types.ts`, `github-types.ts` |
| **Docker & Analyzer isolation** | `api` (`runtime-api`) has **no** Docker CLI and **no** `docker.sock`; external scanners run only inside ephemeral `--network none`, `--pull=never`, `--read-only`, `--cap-drop=ALL`, `--no-new-privileges`, `--pids-limit=128`, `--memory=1g`, `--cpus=1`, `--user=65532:65532` containers with sanitized env; Compose `postgres` and `redis` sit on `internal: true` network (no internet egress); `web` runs read-only unprivileged nginx | `Dockerfile.api`, `compose.yaml`, `packages/review-engine/src/analyzers/runner.ts` |

## 2. Dependency Vulnerability Audit (10 Known Advisories — Zero Suppressed)

After the earlier safe patch (`js-yaml` `4.3.2` → `4.3.3`), `npm audit` reports **10 advisories** (**0 critical**, **4 high**, **6 moderate**) across both production and full dependency trees. Every single advisory is transitive under 3 direct dependencies whose fixes require **major version upgrades**. No safe non-major patches exist; `--force` was intentionally **not** run.

| Direct Dependency (Installed) | Advisory Package (Path) | Severity | GHSA / Issue | Reachability & Mitigation | Upgrade Plan |
|---|---|---|---|---|---|
| `prisma@6.19.3` | `deepmerge-ts` (`<8.0.0`) via `@prisma/config` | **High** | `GHSA-ggr8-5vv4-36mx` (stack exhaustion on recursive merge) | Build/CLI config-loading path only; **not** exposed to untrusted HTTP requests or customer repository data | Evaluate `prisma@8.x` migration in a dedicated upgrade branch |
| `prisma@6.19.3` | `effect` (`<=3.22.0`) via `@prisma/config` | **High** | `GHSA-7589-6fvf-x4pw` (ReDoS in `Schema.TemplateLiteral`) | CLI/config-loading path only; no untrusted user input passed to Effect schemas | Same `prisma@8.x` upgrade |
| `prisma@6.19.3` | `@prisma/config` & `prisma` (roll-up entries) | **High** (×2) | Roll-ups of the two advisories above | CLI only; Prisma Client runtime does not use `@prisma/config` | Same `prisma@8.x` upgrade |
| `bullmq@5.81.6` | `cron-parser` (`<=5.10.0`) | **Moderate** | `GHSA-r9w7-75q6-r884` (DoS in `CronExpressionParser.parse()`) | **Not reachable:** ReviewPilot uses zero cron/repeatable jobs and accepts no user cron strings | Evaluate `bullmq@6.x` upgrade (breaking API changes) |
| `bullmq@5.81.6` | `semver` (`7.0.0–7.8.5`) | **Moderate** | `GHSA-rfgr-cjwv-66j6` (ReDoS in range parsing) | **Not reachable** from untrusted input (used internally by BullMQ version checks) | Same `bullmq@6.x` upgrade |
| `bullmq@5.81.6` | `bullmq` (roll-up entry) | **Moderate** | Roll-up of the two advisories above | Queue runtime accepts only schema-validated internal job payloads | Same `bullmq@6.x` upgrade |
| `ts-morph@25.x` | `minimatch` (`>=7.0.0 <11.0.1` & `>=7.4.0 <=11.0.7`) via `@ts-morph/common` | **Moderate** | `GHSA-g3hv-75wg-m249`, `GHSA-c859-jr93-m5j4` (glob DoS / escape) | Bounded by `REVIEW_MAX_SOURCE_BYTES`, safe path filtering, and Zod `max(50)`/`max(160)` pattern limits; no filesystem globbing on untrusted patterns in production | Evaluate `ts-morph@29.x` upgrade with AST test suite |
| `ts-morph@25.x` | `@ts-morph/common` & `ts-morph` (roll-up entries) | **Moderate** (×2) | Roll-ups of the minimatch advisories above | Same bounded in-memory AST context path | Same `ts-morph@29.x` upgrade |

## 3. Remaining Security Risks / Architectural Hardening

1. **Docker socket on `worker`:** Although `api` has zero Docker access, `worker` still mounts `/var/run/docker.sock` in Compose to spawn `--network none` analyzer containers. For multi-tenant production, migrate external analyzer execution to a dedicated `sandbox-runner` VM using gVisor (`runsc`) or Firecracker (see [docs/sandbox-runner-architecture.md](sandbox-runner-architecture.md)).
2. **Redis authentication:** Compose runs Redis on an `internal: true` network with no published port. In production Kubernetes/cloud deployments, use TLS (`rediss://`) plus ACL/password authentication.
3. **In-memory rate limiting:** `@fastify/rate-limit` uses process-local memory by default; multi-replica API deployments should attach a Redis store for consistent cluster-wide throttling.
4. **GitHub App over-broad permission:** Live probe on App `6153223` found `installation_repositories: write` and `enterprise_organization_installation_repositories: write` enabled — both must be removed manually in GitHub App settings (see [docs/github-app-setup.md](github-app-setup.md)).
