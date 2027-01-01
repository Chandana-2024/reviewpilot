# Isolated Analyzer Execution Architecture (`sandbox-runner`)

## Why `api` Has No Docker Socket Access
The internet-facing `api` service handles untrusted HTTP payloads, GitHub webhooks, and user OAuth sessions. It uses `Dockerfile.api` target `runtime-api` (no `docker-cli` binary), mounts no `/var/run/docker.sock`, runs as non-root `node` with a read-only root filesystem and `cap_drop: ALL`, and sets `REVIEW_ALLOW_LOCAL_DOCKER_ANALYZERS=false`.

## Current Compose Execution Boundary
- External analyzers (`semgrep`, `gitleaks`, `npm audit`, `osv-scanner`) may run **only** from the internal `worker` profile (`runtime-worker`), which exposes no host ports.
- Every analyzer container launched by `packages/review-engine/src/analyzers/runner.ts` enforces:
  - `--pull=never` (pinned image versions only)
  - **`--network none`** unconditionally (zero outbound network access for customer code)
  - `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`
  - `--pids-limit=128`, `--memory=1g`, `--cpus=1`, `--user=65532:65532`
  - `--tmpfs /tmp:rw,noexec,nosuid,size=64m`
  - Workspace copied into an ephemeral read-only volume (`target=/workspace,readonly`) via a separate `--network none` staging container
  - Sanitized child environment (no `GROQ_API_KEY`, `GITHUB_PRIVATE_KEY`, `GITHUB_TOKEN`, `DATABASE_URL`, `REDIS_URL`, or `NPM_TOKEN`)

## Supplying Rules & Advisory Databases Offline (Zero Network for Analyzed Code)
A trusted scheduled job (separate from analyzer containers and with no customer code mounted) refreshes versioned rule bundles and advisory DBs onto read-only storage:
- **Semgrep:** `REVIEW_SEMGREP_RULES_DIR` mounted read-only at `/rules` (`--config /rules --metrics=off --disable-version-check`). Remote registry references such as `p/security-audit` are rejected cleanly with `status: "unavailable"` when no offline rules directory is supplied.
- **OSV-Scanner:** `REVIEW_OSV_DB_DIR` mounted read-only at `/osv-db` with `OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY=/osv-db` and `--offline-vulnerabilities`.
- **npm audit:** `REVIEW_NPM_CACHE_DIR` mounted read-only at `/npm-cache` with `NPM_CONFIG_CACHE=/npm-cache`, `--offline`, and `--ignore-scripts`.
- **Gitleaks:** Built-in ruleset, runs fully offline with `--no-git --redact`.

## Production Dedicated `sandbox-runner` Deployment
For multi-tenant production (avoiding host `/var/run/docker.sock` sharing even on `worker`):
1. Run a dedicated `sandbox-runner` VM/node group isolated from the main API/DB/Redis VPC (no DB/Redis credentials, no GitHub private key, no LLM API key).
2. Use a stronger container runtime (e.g., **gVisor `runsc`** or **Firecracker microVMs** / rootless Docker-in-Docker) on the `sandbox-runner` host.
3. Have `worker` submit bounded, schema-validated scan requests (`{ analyzer, files, rulesVersion, timeoutMs }`) over mTLS or an authenticated internal queue and receive schema-validated JSON findings only.
4. Keep the periodic rule/advisory DB updater in a separate egress-restricted job that writes immutable versioned snapshots consumed read-only by `sandbox-runner`.
