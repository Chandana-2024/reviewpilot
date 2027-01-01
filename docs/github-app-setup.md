# ReviewPilot AI — GitHub App Setup & Live Verification

> **Never commit private keys, client secrets, webhook secrets, or tunnel tokens.**

For the detailed live probe log on App ID `6153223` (`reviewpilot-automated-reviewer`, installation `191332071`), see [docs/github-app-and-compose-setup.md](github-app-and-compose-setup.md).

## 1. Required Least-Privilege Permissions

In **GitHub → Settings → Developer settings → GitHub Apps → Permissions & events**:

| Permission | Required Level | Current Live Status (App `6153223`) | Purpose |
|---|---|---|---|
| **Contents** | `Read-only` | Configured | Fetch PR files & bounded unchanged context (`repos.getContent`, `git.getTree`) |
| **Metadata** | `Read-only` | Configured | Mandatory repository metadata & installation repo list |
| **Pull requests** | `Read and write` | Configured | Read PRs/diffs, create/update inline review comments & reviews |
| **Checks** | `Read and write` | **MISSING — ADD MANUALLY** | Create/update `ReviewPilot` Check Runs (degrades with warning if missing) |
| **Installation repositories** | `No access` | **Currently `write` — REMOVE** | Unused write permission; violates least privilege |
| **Enterprise org installation repos** | `No access` | **Currently `write` — REMOVE** | Unused write permission; violates least privilege |

After saving permissions, accept the updated permission request on each installation.

## 2. Webhook Events & Delivery Settings

- **Webhook URL:** `https://<public-https-host>/api/webhooks/github` (**currently missing publicly** for local dev)
- **Content type:** `application/json`
- **Webhook secret:** Must match `GITHUB_WEBHOOK_SECRET`
- **Subscribed events:**
  - `pull_request` (keep — handles `opened`, `synchronize`, `reopened`, `ready_for_review`, `review_requested`, `closed`)
  - `installation` (**ADD MANUALLY** — handles `created`, `deleted`, `suspend`, `unsuspend`, `new_permissions_accepted`)
  - `installation_repositories` (**ADD MANUALLY** — handles `added`, `removed`)
  - `pull_request_review` (optional — currently acknowledged and ignored with `202`)

## 3. OAuth Callback Settings (Dashboard Login)

Under **General → Identifying and authorizing users**:
- **Callback URL:**
  - Local dev: `http://localhost:8080/api/auth/github/callback` (must match `GITHUB_OAUTH_CALLBACK_URL`)
  - Production: `https://<your-domain>/api/auth/github/callback` (HTTPS enforced by `security-config.ts`)
- Copy **Client ID** → `GITHUB_CLIENT_ID` and generate **Client Secret** → `GITHUB_CLIENT_SECRET`.

## 4. Verification Status Matrix

| Capability | Status | Evidence |
|---|---|---|
| App JWT authentication | **Live Verified** (Prompt 3.1) | Real GitHub API probe succeeded for App `6153223` |
| Installation discovery & token exchange | **Live Verified** (Prompt 3.1) | Installation `191332071` discovered and exchanged token |
| Webhook HMAC signature verification & Zod validation | **Automated Verified** | `apps/api/src/__tests__/github-webhook.test.ts` |
| Outbox idempotency, BullMQ queue, stale SHA cancellation | **Live Local DB/Redis Verified** | 45/45 live PG/Redis tests (`0 skipped`) |
| Inline comments, summary comment, Check Run failure fallback | **Automated Verified** | `apps/api/src/__tests__/pr-comment-publisher.test.ts` (21 tests) |
| Live signed webhook → worker → PR comments → Check Run on GitHub.com | **BLOCKED (Manual)** | Requires `checks: write`, lifecycle events, public HTTPS webhook endpoint, and an open test PR |
| Live GitHub OAuth login walkthrough in browser | **BLOCKED (Manual)** | Requires `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_OAUTH_CALLBACK_URL`, `WEB_ORIGIN` |
