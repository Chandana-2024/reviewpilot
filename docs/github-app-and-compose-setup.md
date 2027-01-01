# GitHub App Settings, Safe Compose Startup & Live PR Test Procedure

This document records the exact manual settings and verification steps required for ReviewPilot AI's real GitHub App integration and full-stack Docker Compose deployment.

> **Do not commit real secrets, API keys, private keys, or webhook secrets.** Keep them only in local `.env` files or your secret manager.

---

## 1. GitHub App Manual Settings (Least Privilege)

Current live probe results for App ID `6153223` (`reviewpilot-automated-reviewer`, installation `191332071` on `Chandana-2024`, repo `Chandana-2024/reviewpilot`):

- App JWT auth, installation discovery, and installation token exchange succeeded.
- Missing required Check Run permission and two lifecycle webhook events.
- Over-broad installation repository write permissions are currently enabled.

### A. Required Repository Permissions

In **GitHub → Settings → Developer settings → GitHub Apps → `reviewpilot-automated-reviewer` → Permissions & events**:

| Permission | Required Level | Action Needed | Used By (Source Evidence) |
|---|---|---|---|
| **Contents** | `Read-only` | Keep | `repos.getContent` & `git.getTree` in `apps/api/src/github/github-client.ts` |
| **Metadata** | `Read-only` | Keep (mandatory) | `repos.get` & `apps.listReposAccessibleToInstallation` |
| **Pull requests** | `Read and write` | Keep | `pulls.get`, `pulls.list`, `pulls.createReview`, `pulls.createReviewComment`, `pulls.updateReviewComment`, `pulls.listReviewComments` |
| **Checks** | `Read and write` | **ADD (missing)** | `checks.listForRef`, `checks.create`, `checks.update` (`startReviewCheckRun` / `completeReviewCheckRun`). Without it, GitHub returns `403 FORBIDDEN` and ReviewPilot degrades with a non-fatal warning. |
| **Issues** | `No access` (unless needed) | Verify on first live PR test | Summary comments use `issues.listComments`, `issues.createComment`, `issues.updateComment` on PR numbers. GitHub allows PR issue-comment calls with `pull_requests: write` (no separate `issues: write` needed for PRs). |

### B. Unnecessary Permissions to Remove (Least Privilege / SRS 8.3)

| Permission | Current Level | Recommended Level | Reason |
|---|---|---|---|
| **Organization / Account → Installation repositories** (`installation_repositories`) | `Read and write` | **No access** | ReviewPilot only *reads* accessible repos via `apps.listReposAccessibleToInstallation` and never adds/removes repos from an installation. |
| **Enterprise → Organization installation repositories** (`enterprise_organization_installation_repositories`) | `Read and write` | **No access** | Unused anywhere in the repository; violates least-privilege requirements. |

After updating permissions, GitHub prompts you to **review and accept the new permissions** on installation `191332071` (`Chandana-2024`).

### C. Required Webhook Event Subscriptions

Under **Permissions & events → Subscribe to events**:

| Event | Currently Subscribed | Action Needed | Handler Evidence |
|---|---|---|---|
| **Pull request** (`pull_request`) | Yes | Keep | Actions processed: `opened`, `synchronize`, `reopened`, `ready_for_review`, `review_requested`, `closed` (`apps/api/src/github/webhook-validator.ts`). |
| **Installation** (`installation`) | **No** | **ADD (missing)** | Actions processed: `created`, `deleted`, `suspend`, `unsuspend`, `new_permissions_accepted` (`processInstallationLifecycle` updates DB installation status). |
| **Installation repositories** (`installation_repositories`) | **No** | **ADD (missing)** | Actions processed: `added`, `removed` (currently validated and persisted safely; worker acknowledges as a no-op until repo-sync persistence is expanded). |
| **Pull request review** (`pull_request_review`) | Yes | Optional / can remove | Currently ignored with HTTP `202` (`status: "ignored"`). |

### D. Webhook URL & Secret

- **Webhook URL:** `https://<your-public-https-host>/api/webhooks/github` (must match your running API tunnel or deployed HTTPS origin).
- **Webhook secret:** Must match `GITHUB_WEBHOOK_SECRET` configured for the API service.
- **Content type:** `application/json` (required for raw-body HMAC-SHA256 verification).

---

## 2. Full-Stack Docker Compose Startup (Dev vs Production)

The base `compose.yaml` intentionally defaults to `NODE_ENV=production` so `apps/api/src/auth/security-config.ts` fails closed when required variables are missing.

### Missing Environment Variables Identified

| Variable | Dev Compose (`compose.dev.yaml`) | Production (`compose.yaml` alone) |
|---|---|---|
| `POSTGRES_PASSWORD` | Set via env or `--env-file` (base `compose.yaml` interpolates `:?` before merging overrides; example local-only value: `reviewpilot-local-dev-only`) | **Required** (strong unique password from secret manager) |
| `GITHUB_CLIENT_ID` | Optional unless testing dashboard GitHub OAuth or `REVIEW_AUTH_REQUIRED=true` | **Required** (from GitHub App OAuth settings) |
| `GITHUB_CLIENT_SECRET` | Optional unless testing dashboard GitHub OAuth or `REVIEW_AUTH_REQUIRED=true` | **Required** (from GitHub App OAuth settings) |
| `GITHUB_OAUTH_CALLBACK_URL` | Defaults to `http://localhost:8080/api/auth/github/callback` | **Required** (`https://` URL only) |
| `WEB_ORIGIN` | Defaults to `http://localhost:8080` | **Required** (`https://` origin only; wildcard `*` rejected) |

### Safe Local Development Startup (No Production Secrets Fabricated)

```powershell
# 1. Supply a local-only DB password in your shell (never overwrites .env) and validate config
$env:POSTGRES_PASSWORD = "reviewpilot-local-dev-only"
$env:WEB_PORT = "18080"
docker compose -f compose.yaml -f compose.dev.yaml config --quiet

# 2. Start PostgreSQL, Redis, migrations, API (no docker.sock), and Web dashboard
#    Use an isolated project name and custom WEB_PORT if port 8080 is occupied.
docker compose -p reviewpilot-dev -f compose.yaml -f compose.dev.yaml up -d --build

# 3. Verify health checks and reverse proxy connectivity
docker compose -p reviewpilot-dev ps
Invoke-RestMethod http://127.0.0.1:18080/health
Invoke-WebRequest http://127.0.0.1:18080/ -UseBasicParsing | Select-Object StatusCode

# 4. Optional: include the internal background worker (requires GitHub App env vars)
# docker compose -p reviewpilot-dev -f compose.yaml -f compose.dev.yaml --profile github up -d --build

# 5. Stop containers safely (without deleting volumes unless you explicitly want to)
docker compose -p reviewpilot-dev down
```

### Production Startup

Do **not** use `compose.dev.yaml` in production. Supply all 5 required variables above (with `https://` for `WEB_ORIGIN` and `GITHUB_OAUTH_CALLBACK_URL`) plus `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, and `GITHUB_WEBHOOK_SECRET`, then run `docker compose --profile github up -d`.

---

## 3. Manual Live GitHub Test PR Procedure

ReviewPilot's real GitHub.com end-to-end flow is **not yet marked verified** until all steps below succeed against a live PR.

### Prerequisites

1. Permissions and events in Section 1 updated and accepted on installation `191332071`.
2. Running API + PostgreSQL + Redis + worker (`--profile github`) with `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `GROQ_API_KEY` (optional for AI pass), and `DATABASE_URL` / `REDIS_URL`.
3. Public HTTPS endpoint forwarding to the API (for example, Cloudflare Tunnel, ngrok, or a staging deployment), configured as the GitHub App Webhook URL. **Never commit tunnel tokens.**

### Test Checklist

1. **Signed webhook delivery (`pull_request: opened`)**
   - Create a throwaway branch and open a test PR on `Chandana-2024/reviewpilot` with one intentional finding (e.g., `eval("1 + 1")` on a new line in a `.ts` file).
   - Confirm GitHub → App **Advanced → Recent Deliveries** shows HTTP `202` with JSON `{"accepted": true, "status": "accepted", "persisted": true}`.
2. **Asynchronous queue & worker processing**
   - Confirm API logs show webhook persisted to PostgreSQL outbox, dispatcher enqueued the job in BullMQ/Redis, and worker transitioned `ReviewJob` → `PROCESSING` → `COMPLETED`.
3. **Inline comments & PR summary**
   - Verify ReviewPilot posted:
     - One inline review comment anchored on the added line with severity, confidence, evidence, and suggested fix.
     - One summary comment containing `<!-- reviewpilot:summary -->`, Risk Level, Code Strength Score, and AI Review status.
4. **Check Run creation & completion**
   - Verify the PR **Checks** tab shows a `ReviewPilot` check run starting `in_progress` and completing with the expected conclusion (`failure` for Critical/High, `neutral` for incomplete enabled scanners, `success` otherwise).
   - Verify zero `403 FORBIDDEN` warnings in worker logs.
5. **Duplicate webhook idempotency**
   - In GitHub **Recent Deliveries**, click **Redeliver** on the exact same `opened` delivery.
   - Verify HTTP `202` with `{"accepted": false, "status": "duplicate", "duplicate": true}` and **no** duplicate comments or duplicate Check Runs are posted.
6. **Updated PR commit (`synchronize`) & stale SHA protection**
   - Push a second commit removing the `eval(...)` call (or push two commits rapidly back-to-back).
   - Verify the newer SHA completes with the previous inline comment updated to **Resolved** (and the summary comment updated in place, not duplicated).
   - If two commits were pushed rapidly, verify worker logs skip/supersede the older SHA without overwriting the newer review result.
7. **Installation lifecycle webhooks**
   - Verify GitHub delivers `installation` (`new_permissions_accepted`, `suspend`/`unsuspend`) and `installation_repositories` (`added`/`removed`) with HTTP `202`.
8. **Cleanup**
   - Close the test PR, delete the throwaway branch, and remove any temporary tunnel.
