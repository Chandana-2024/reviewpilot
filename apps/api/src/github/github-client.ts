import { Octokit } from "@octokit/rest";
import { isUnsafeRepoPath } from "@review-bot/review-engine";
import type { GitHubAppAuth } from "./github-app.js";
import {
  GitHubApiError,
  redactGitHubSecrets,
  type GitHubApiErrorCode,
  type GitHubInstallationInfo,
  type GitHubPullRequestInfo,
  type GitHubRateLimitInfo,
  type GitHubRepositoryInfo
} from "./github-types.js";

export interface OctokitLike {
  rest: {
    apps: {
      getInstallation(params: {
        installation_id: number;
      }): Promise<{ data: Record<string, unknown> }>;
    };
    repos: {
      get(params: {
        owner: string;
        repo: string;
      }): Promise<{ data: Record<string, unknown> }>;
      getContent(params: {
        owner: string;
        repo: string;
        path: string;
        ref?: string;
      }): Promise<{ data: unknown }>;
    };
    pulls: {
      get(params: {
        owner: string;
        repo: string;
        pull_number: number;
        mediaType?: { format?: string };
      }): Promise<{ data: unknown }>;
    };
  };
}

export type OctokitFactory = (options: {
  auth: string;
  baseUrl?: string;
}) => OctokitLike;

export interface GitHubClientFactoryOptions {
  /** Maximum retry attempts for transient 5xx / 401 / short rate limits (default: 2). */
  maxRetries?: number | undefined;
  /** Maximum rate-limit sleep duration before failing fast with RATE_LIMITED (default: 5000ms). */
  maxRetryWaitMs?: number | undefined;
  /** Base delay for exponential backoff on 5xx errors (default: 250ms). */
  baseBackoffMs?: number | undefined;
  /** Custom Octokit constructor wrapper for deterministic testing. */
  octokitFactory?: OctokitFactory | undefined;
  /** Custom sleep function for deterministic testing. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

export interface GitHubInstallationClient {
  readonly installationId: number;
  getInstallation(): Promise<GitHubInstallationInfo>;
  getRepository(owner: string, repo: string): Promise<GitHubRepositoryInfo>;
  getPullRequest(
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<GitHubPullRequestInfo>;
  getPullRequestHeadSha(
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<{ headSha: string; baseSha: string; state: "open" | "closed" }>;
  getPullRequestDiff(
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<string>;
  getFileContentAtSha(
    owner: string,
    repo: string,
    filePath: string,
    ref: string
  ): Promise<string | null>;
}

const MAX_FILE_BYTES = 256 * 1024;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractHeaders(
  error: unknown
): Record<string, string | number | undefined> {
  if (typeof error !== "object" || error === null) return {};
  const errObj = error as {
    response?: { headers?: Record<string, string | number | undefined> };
    headers?: Record<string, string | number | undefined>;
  };
  return errObj.response?.headers ?? errObj.headers ?? {};
}

function extractStatus(error: unknown): number {
  if (typeof error === "object" && error !== null) {
    const errObj = error as {
      status?: unknown;
      response?: { status?: unknown };
    };
    if (typeof errObj.status === "number") return errObj.status;
    if (typeof errObj.response?.status === "number") {
      return errObj.response.status;
    }
  }
  return 500;
}

function parseRateLimitInfo(
  headers: Record<string, string | number | undefined>
): GitHubRateLimitInfo | undefined {
  const rawRemaining = headers["x-ratelimit-remaining"];
  const rawLimit = headers["x-ratelimit-limit"];
  const rawReset = headers["x-ratelimit-reset"];
  const rawRetryAfter = headers["retry-after"];

  if (
    rawRemaining === undefined &&
    rawLimit === undefined &&
    rawReset === undefined &&
    rawRetryAfter === undefined
  ) {
    return undefined;
  }

  const remaining =
    rawRemaining !== undefined && Number.isFinite(Number(rawRemaining))
      ? Number(rawRemaining)
      : null;
  const limit =
    rawLimit !== undefined && Number.isFinite(Number(rawLimit))
      ? Number(rawLimit)
      : null;
  const resetEpoch =
    rawReset !== undefined && Number.isFinite(Number(rawReset))
      ? Number(rawReset)
      : null;
  const retryAfterSeconds =
    rawRetryAfter !== undefined && Number.isFinite(Number(rawRetryAfter))
      ? Number(rawRetryAfter)
      : null;

  return {
    remaining,
    limit,
    resetAt: resetEpoch !== null ? new Date(resetEpoch * 1000).toISOString() : null,
    retryAfterSeconds
  };
}

function isRateLimitResponse(
  status: number,
  message: string,
  rateLimit?: GitHubRateLimitInfo
): boolean {
  if (status === 429) return true;
  if (status === 403) {
    if (rateLimit?.remaining === 0) return true;
    if (rateLimit?.retryAfterSeconds !== null && rateLimit?.retryAfterSeconds !== undefined) {
      return true;
    }
    if (/rate limit|secondary rate/i.test(message)) return true;
  }
  return false;
}

function mapStatusToErrorCode(
  status: number,
  isRateLimited: boolean
): GitHubApiErrorCode {
  if (isRateLimited) return "RATE_LIMITED";
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 422) return "VALIDATION_ERROR";
  return "API_ERROR";
}

function assertPositiveInt(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new GitHubApiError({
      message: `${name} must be a positive integer.`,
      status: 400,
      code: "VALIDATION_ERROR"
    });
  }
}

function assertRepoIdentifiers(owner: string, repo: string): void {
  const validSegment = /^[a-zA-Z0-9._-]+$/;
  if (!validSegment.test(owner) || !validSegment.test(repo)) {
    throw new GitHubApiError({
      message: "Invalid GitHub repository owner or name.",
      status: 400,
      code: "VALIDATION_ERROR"
    });
  }
}

/**
 * Create a factory for installation-scoped Octokit clients backed by GitHubAppAuth
 * with expiration-aware token caching, rate-limit handling, and error redaction.
 */
export function createGitHubClientFactory(
  appAuth: GitHubAppAuth,
  options?: GitHubClientFactoryOptions
) {
  const maxRetries = Math.max(0, options?.maxRetries ?? 2);
  const maxRetryWaitMs = Math.max(0, options?.maxRetryWaitMs ?? 5000);
  const baseBackoffMs = Math.max(10, options?.baseBackoffMs ?? 250);
  const sleep = options?.sleep ?? defaultSleep;
  const octokitFactory: OctokitFactory =
    options?.octokitFactory ??
    ((opts) =>
      new Octokit({
        auth: opts.auth,
        ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
        userAgent: "reviewpilot-github-app/0.3.0"
      }) as unknown as OctokitLike);

  async function executeWithResilience<T>(
    installationId: number,
    useAppJwt: boolean,
    operation: (client: OctokitLike) => Promise<T>
  ): Promise<T> {
    let attempt = 0;
    let refreshedUnauthorized = false;

    while (true) {
      const authToken = useAppJwt
        ? await appAuth.getAppJwt()
        : (await appAuth.getInstallationToken(installationId)).token;

      const client = octokitFactory({
        auth: authToken,
        ...(appAuth.config.apiUrl ? { baseUrl: appAuth.config.apiUrl } : {})
      });

      try {
        return await operation(client);
      } catch (error) {
        if (error instanceof GitHubApiError) {
          throw error;
        }

        const status = extractStatus(error);
        const rawMessage =
          error instanceof Error ? error.message : String(error);
        const headers = extractHeaders(error);
        const rateLimit = parseRateLimitInfo(headers);
        const rateLimited = isRateLimitResponse(status, rawMessage, rateLimit);

        // If an installation token was revoked early, invalidate cache and retry once.
        if (status === 401 && !useAppJwt && !refreshedUnauthorized) {
          refreshedUnauthorized = true;
          appAuth.invalidateInstallationToken(installationId);
          continue;
        }

        // Bounded rate-limit backoff if retry window fits within maxRetryWaitMs.
        if (rateLimited && attempt < maxRetries) {
          let waitMs =
            rateLimit?.retryAfterSeconds !== null &&
            rateLimit?.retryAfterSeconds !== undefined
              ? rateLimit.retryAfterSeconds * 1000
              : baseBackoffMs * Math.pow(2, attempt);

          if (
            rateLimit?.retryAfterSeconds === null &&
            rateLimit?.resetAt
          ) {
            const untilReset = Date.parse(rateLimit.resetAt) - Date.now();
            if (Number.isFinite(untilReset) && untilReset > 0) {
              waitMs = untilReset;
            }
          }

          if (waitMs > 0 && waitMs <= maxRetryWaitMs) {
            attempt += 1;
            await sleep(waitMs);
            continue;
          }
        }

        // Retry transient 5xx server failures with exponential backoff.
        if (status >= 500 && status < 600 && attempt < maxRetries) {
          attempt += 1;
          await sleep(baseBackoffMs * Math.pow(2, attempt - 1));
          continue;
        }

        throw new GitHubApiError({
          message: `GitHub API request failed (HTTP ${status}): ${redactGitHubSecrets(rawMessage)}`,
          status,
          code: mapStatusToErrorCode(status, rateLimited),
          rateLimit
        });
      }
    }
  }

  return {
    forInstallation(installationId: number): GitHubInstallationClient {
      assertPositiveInt(installationId, "installationId");

      return {
        installationId,

        async getInstallation(): Promise<GitHubInstallationInfo> {
          return executeWithResilience(
            installationId,
            true,
            async (client) => {
              const res = await client.rest.apps.getInstallation({
                installation_id: installationId
              });
              const data = res.data;
              const account = (data.account ?? {}) as Record<string, unknown>;
              const rawPerms = (data.permissions ?? {}) as Record<
                string,
                unknown
              >;
              const permissions: Record<string, string> = {};
              for (const [k, v] of Object.entries(rawPerms)) {
                if (typeof v === "string") permissions[k] = v;
              }

              return {
                id: Number(data.id ?? installationId),
                accountLogin: String(account.login ?? "unknown"),
                accountType: String(account.type ?? "User"),
                permissions
              };
            }
          );
        },

        async getRepository(
          owner: string,
          repo: string
        ): Promise<GitHubRepositoryInfo> {
          assertRepoIdentifiers(owner, repo);
          return executeWithResilience(
            installationId,
            false,
            async (client) => {
              const res = await client.rest.repos.get({ owner, repo });
              const data = res.data;
              const ownerObj = (data.owner ?? {}) as Record<string, unknown>;

              return {
                id: Number(data.id),
                owner: String(ownerObj.login ?? owner),
                name: String(data.name ?? repo),
                fullName: String(data.full_name ?? `${owner}/${repo}`),
                defaultBranch: String(data.default_branch ?? "main"),
                isPrivate: Boolean(data.private)
              };
            }
          );
        },

        async getPullRequest(
          owner: string,
          repo: string,
          pullNumber: number
        ): Promise<GitHubPullRequestInfo> {
          assertRepoIdentifiers(owner, repo);
          assertPositiveInt(pullNumber, "pullNumber");

          return executeWithResilience(
            installationId,
            false,
            async (client) => {
              const res = await client.rest.pulls.get({
                owner,
                repo,
                pull_number: pullNumber
              });
              const data = res.data as Record<string, unknown>;
              const base = (data.base ?? {}) as Record<string, unknown>;
              const head = (data.head ?? {}) as Record<string, unknown>;

              return {
                id: Number(data.id),
                number: Number(data.number ?? pullNumber),
                title: String(data.title ?? ""),
                state: data.state === "closed" ? "closed" : "open",
                draft: Boolean(data.draft),
                baseSha: String(base.sha ?? ""),
                headSha: String(head.sha ?? ""),
                baseRef: String(base.ref ?? ""),
                headRef: String(head.ref ?? ""),
                changedFiles: Number(data.changed_files ?? 0),
                additions: Number(data.additions ?? 0),
                deletions: Number(data.deletions ?? 0)
              };
            }
          );
        },

        async getPullRequestHeadSha(
          owner: string,
          repo: string,
          pullNumber: number
        ) {
          const pr = await this.getPullRequest(owner, repo, pullNumber);
          return {
            headSha: pr.headSha,
            baseSha: pr.baseSha,
            state: pr.state
          };
        },

        async getPullRequestDiff(
          owner: string,
          repo: string,
          pullNumber: number
        ): Promise<string> {
          assertRepoIdentifiers(owner, repo);
          assertPositiveInt(pullNumber, "pullNumber");

          return executeWithResilience(
            installationId,
            false,
            async (client) => {
              const res = await client.rest.pulls.get({
                owner,
                repo,
                pull_number: pullNumber,
                mediaType: { format: "diff" }
              });
              if (typeof res.data !== "string") {
                throw new GitHubApiError({
                  message: "Expected unified diff string from GitHub API.",
                  status: 502,
                  code: "API_ERROR"
                });
              }
              return res.data;
            }
          );
        },

        async getFileContentAtSha(
          owner: string,
          repo: string,
          filePath: string,
          ref: string
        ): Promise<string | null> {
          assertRepoIdentifiers(owner, repo);
          const safety = isUnsafeRepoPath(filePath);
          if (safety.unsafe) {
            throw new GitHubApiError({
              message: safety.reason ?? "Unsafe repository file path.",
              status: 400,
              code: "VALIDATION_ERROR"
            });
          }

          return executeWithResilience(
            installationId,
            false,
            async (client) => {
              try {
                const res = await client.rest.repos.getContent({
                  owner,
                  repo,
                  path: filePath,
                  ref
                });
                const data = res.data as Record<string, unknown>;
                if (
                  Array.isArray(data) ||
                  data.type !== "file" ||
                  typeof data.content !== "string"
                ) {
                  return null;
                }
                const size = Number(data.size ?? 0);
                if (size > MAX_FILE_BYTES) {
                  return null;
                }
                if (data.encoding === "base64") {
                  return Buffer.from(data.content, "base64").toString("utf8");
                }
                return data.content;
              } catch (error) {
                if (extractStatus(error) === 404) {
                  return null;
                }
                throw error;
              }
            }
          );
        }
      };
    }
  };
}
