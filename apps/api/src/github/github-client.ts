import { Octokit } from "@octokit/rest";
import { isUnsafeRepoPath } from "@review-bot/review-engine";
import type { GitHubAppAuth } from "./github-app.js";
import {
  GitHubApiError,
  redactGitHubSecrets,
  type GitHubApiErrorCode,
  type GitHubCreatedReview,
  type GitHubInstallationInfo,
  type GitHubIssueComment,
  type GitHubPullRequestInfo,
  type GitHubPullRequestReviewComment,
  type GitHubPullRequestReviewCommentInput,
  type GitHubRateLimitInfo,
  type GitHubRepositoryInfo
} from "./github-types.js";

export interface OctokitLike {
  rest: {
    apps: {
      getInstallation(params: {
        installation_id: number;
      }): Promise<{ data: Record<string, unknown> }>;
      listReposAccessibleToInstallation?(params: {
        per_page?: number;
        page?: number;
      }): Promise<{ data: Array<Record<string, unknown>> }>;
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
      list?(params: {
        owner: string;
        repo: string;
        state?: "open" | "closed" | "all";
        per_page?: number;
        page?: number;
      }): Promise<{ data: Array<Record<string, unknown>> }>;
      get(params: {
        owner: string;
        repo: string;
        pull_number: number;
        mediaType?: { format?: string };
      }): Promise<{ data: unknown }>;
      createReview?(params: {
        owner: string;
        repo: string;
        pull_number: number;
        commit_id?: string;
        body?: string;
        event?: "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
        comments?: Array<{
          path: string;
          line: number;
          side: "RIGHT" | "LEFT";
          body: string;
        }>;
      }): Promise<{ data: Record<string, unknown> }>;
      listReviewComments?(params: {
        owner: string;
        repo: string;
        pull_number: number;
        per_page?: number;
        page?: number;
      }): Promise<{ data: Array<Record<string, unknown>> }>;
      createReviewComment?(params: {
        owner: string;
        repo: string;
        pull_number: number;
        commit_id: string;
        path: string;
        line: number;
        side: "RIGHT" | "LEFT";
        body: string;
      }): Promise<{ data: Record<string, unknown> }>;
      updateReviewComment?(params: {
        owner: string;
        repo: string;
        comment_id: number;
        body: string;
      }): Promise<{ data: Record<string, unknown> }>;
      deleteReviewComment?(params: {
        owner: string;
        repo: string;
        comment_id: number;
      }): Promise<unknown>;
    };
    checks?: {
      listForRef?(params: {
        owner: string;
        repo: string;
        ref: string;
        check_name?: string;
        per_page?: number;
        page?: number;
      }): Promise<{ data: { check_runs?: Array<Record<string, unknown>> } }>;
      create?(params: {
        owner: string;
        repo: string;
        name: string;
        head_sha: string;
        external_id?: string;
        status?: "queued" | "in_progress" | "completed";
        output?: { title: string; summary: string; text?: string };
      }): Promise<{ data: Record<string, unknown> }>;
      update?(params: {
        owner: string;
        repo: string;
        check_run_id: number;
        status?: "queued" | "in_progress" | "completed";
        conclusion?:
          | "success"
          | "failure"
          | "neutral"
          | "cancelled"
          | "timed_out"
          | "action_required";
        output?: { title: string; summary: string; text?: string };
      }): Promise<{ data: Record<string, unknown> }>;
    };
    issues?: {
      listComments(params: {
        owner: string;
        repo: string;
        issue_number: number;
        per_page?: number;
        page?: number;
      }): Promise<{ data: Array<Record<string, unknown>> }>;
      createComment(params: {
        owner: string;
        repo: string;
        issue_number: number;
        body: string;
      }): Promise<{ data: Record<string, unknown> }>;
      updateComment(params: {
        owner: string;
        repo: string;
        comment_id: number;
        body: string;
      }): Promise<{ data: Record<string, unknown> }>;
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
  listInstallationRepositories?(): Promise<GitHubRepositoryInfo[]>;
  listOpenPullRequests?(
    owner: string,
    repo: string
  ): Promise<GitHubPullRequestInfo[]>;
  startReviewCheckRun?(
    owner: string,
    repo: string,
    params: { headSha: string; externalId: string; summary: string }
  ): Promise<number>;
  completeReviewCheckRun?(
    owner: string,
    repo: string,
    checkRunId: number,
    params: {
      conclusion: "success" | "failure" | "cancelled";
      title: string;
      summary: string;
    }
  ): Promise<void>;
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
  listPullRequestReviewComments(
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<GitHubPullRequestReviewComment[]>;
  createPullRequestReview(
    owner: string,
    repo: string,
    pullNumber: number,
    params: {
      commitId: string;
      body: string;
      comments: GitHubPullRequestReviewCommentInput[];
    }
  ): Promise<GitHubCreatedReview>;
  createPullRequestReviewComment(
    owner: string,
    repo: string,
    pullNumber: number,
    params: {
      commitId: string;
      path: string;
      line: number;
      side: "RIGHT";
      body: string;
    }
  ): Promise<GitHubPullRequestReviewComment>;
  updatePullRequestReviewComment(
    owner: string,
    repo: string,
    commentId: string,
    body: string
  ): Promise<GitHubPullRequestReviewComment>;
  deletePullRequestReviewComment(
    owner: string,
    repo: string,
    commentId: string
  ): Promise<void>;
  listIssueComments(
    owner: string,
    repo: string,
    issueNumber: number
  ): Promise<GitHubIssueComment[]>;
  createIssueComment(
    owner: string,
    repo: string,
    issueNumber: number,
    body: string
  ): Promise<GitHubIssueComment>;
  updateIssueComment(
    owner: string,
    repo: string,
    commentId: string,
    body: string
  ): Promise<GitHubIssueComment>;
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
    if (
      typeof errObj.status === "number" &&
      errObj.status >= 100 &&
      errObj.status < 600
    ) {
      return errObj.status;
    }
    if (
      typeof errObj.response?.status === "number" &&
      errObj.response.status >= 100 &&
      errObj.response.status < 600
    ) {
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
    operation: (client: OctokitLike) => Promise<T>,
    opts?: { retryTransient5xx?: boolean | undefined }
  ): Promise<T> {
    const retryTransient5xx = opts?.retryTransient5xx ?? true;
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

        // Retry transient 5xx / network failures ONLY for idempotent operations.
        // Non-idempotent POST mutations propagate so higher-level marker reconciliation runs first.
        if (
          retryTransient5xx &&
          status >= 500 &&
          status < 600 &&
          attempt < maxRetries
        ) {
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

        async listInstallationRepositories(): Promise<GitHubRepositoryInfo[]> {
          return executeWithResilience(
            installationId,
            false,
            async (client) => {
              const listRepos =
                client.rest.apps.listReposAccessibleToInstallation;
              if (!listRepos) {
                throw new GitHubApiError({
                  message:
                    "Octokit apps.listReposAccessibleToInstallation is unavailable.",
                  status: 500,
                  code: "API_ERROR"
                });
              }
              const repositories: GitHubRepositoryInfo[] = [];
              for (let page = 1; page <= 10; page += 1) {
                const res = await listRepos({ per_page: 100, page });
                for (const data of res.data) {
                  const owner = (data.owner ?? {}) as Record<string, unknown>;
                  const name = String(data.name ?? "");
                  if (!name) continue;
                  const login = String(owner.login ?? "");
                  repositories.push({
                    id: Number(data.id),
                    owner: login,
                    name,
                    fullName: String(data.full_name ?? `${login}/${name}`),
                    defaultBranch: String(data.default_branch ?? "main"),
                    isPrivate: Boolean(data.private)
                  });
                }
                if (res.data.length < 100) break;
              }
              return repositories;
            }
          );
        },

        async listOpenPullRequests(
          owner: string,
          repo: string
        ): Promise<GitHubPullRequestInfo[]> {
          assertRepoIdentifiers(owner, repo);
          return executeWithResilience(
            installationId,
            false,
            async (client) => {
              if (!client.rest.pulls.list) {
                throw new GitHubApiError({
                  message: "Octokit pulls.list is unavailable.",
                  status: 500,
                  code: "API_ERROR"
                });
              }
              const pullRequests: GitHubPullRequestInfo[] = [];
              for (let page = 1; page <= 5; page += 1) {
                const res = await client.rest.pulls.list({
                  owner,
                  repo,
                  state: "open",
                  per_page: 100,
                  page
                });
                for (const item of res.data) {
                  const base = (item.base ?? {}) as Record<string, unknown>;
                  const head = (item.head ?? {}) as Record<string, unknown>;
                  pullRequests.push({
                    id: Number(item.id),
                    number: Number(item.number),
                    title: String(item.title ?? ""),
                    state: item.state === "closed" ? "closed" : "open",
                    draft: Boolean(item.draft),
                    baseSha: String(base.sha ?? ""),
                    headSha: String(head.sha ?? ""),
                    baseRef: String(base.ref ?? ""),
                    headRef: String(head.ref ?? ""),
                    changedFiles: Number(item.changed_files ?? 0),
                    additions: Number(item.additions ?? 0),
                    deletions: Number(item.deletions ?? 0)
                  });
                }
                if (res.data.length < 100) break;
              }
              return pullRequests;
            }
          );
        },

        async startReviewCheckRun(
          owner: string,
          repo: string,
          params: { headSha: string; externalId: string; summary: string }
        ): Promise<number> {
          assertRepoIdentifiers(owner, repo);
          return executeWithResilience(
            installationId,
            false,
            async (client) => {
              const checks = client.rest.checks;
              if (!checks?.create || !checks.update) {
                throw new GitHubApiError({
                  message: "GitHub Checks API is unavailable.",
                  status: 500,
                  code: "API_ERROR"
                });
              }
              const externalId = params.externalId.slice(0, 255);
              const existing = checks.listForRef
                ? await checks.listForRef({
                    owner,
                    repo,
                    ref: params.headSha,
                    check_name: "ReviewPilot",
                    per_page: 100,
                    page: 1
                  })
                : null;
              const matchingRun = existing?.data.check_runs?.find(
                (run) =>
                  run.external_id === externalId &&
                  typeof run.id === "number"
              );
              if (matchingRun && typeof matchingRun.id === "number") {
                await checks.update({
                  owner,
                  repo,
                  check_run_id: matchingRun.id,
                  status: "in_progress",
                  output: {
                    title: "Review in progress",
                    summary: params.summary.slice(0, 60_000)
                  }
                });
                return matchingRun.id;
              }
              const created = await checks.create({
                owner,
                repo,
                name: "ReviewPilot",
                head_sha: params.headSha,
                external_id: externalId,
                status: "in_progress",
                output: {
                  title: "Review in progress",
                  summary: params.summary.slice(0, 60_000)
                }
              });
              const checkRunId = Number(created.data.id);
              if (!Number.isSafeInteger(checkRunId) || checkRunId <= 0) {
                throw new GitHubApiError({
                  message: "GitHub returned an invalid Check Run ID.",
                  status: 502,
                  code: "API_ERROR"
                });
              }
              return checkRunId;
            },
            { retryTransient5xx: false }
          );
        },

        async completeReviewCheckRun(
          owner: string,
          repo: string,
          checkRunId: number,
          params: {
            conclusion: "success" | "failure" | "cancelled";
            title: string;
            summary: string;
          }
        ): Promise<void> {
          assertRepoIdentifiers(owner, repo);
          assertPositiveInt(checkRunId, "checkRunId");
          return executeWithResilience(
            installationId,
            false,
            async (client) => {
              if (!client.rest.checks?.update) {
                throw new GitHubApiError({
                  message: "GitHub Checks API is unavailable.",
                  status: 500,
                  code: "API_ERROR"
                });
              }
              await client.rest.checks.update({
                owner,
                repo,
                check_run_id: checkRunId,
                status: "completed",
                conclusion: params.conclusion,
                output: {
                  title: params.title.slice(0, 255),
                  summary: params.summary.slice(0, 60_000)
                }
              });
            },
            { retryTransient5xx: false }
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
        },

        async listPullRequestReviewComments(
          owner: string,
          repo: string,
          pullNumber: number
        ): Promise<GitHubPullRequestReviewComment[]> {
          assertRepoIdentifiers(owner, repo);
          assertPositiveInt(pullNumber, "pullNumber");

          return executeWithResilience(
            installationId,
            false,
            async (client) => {
              if (!client.rest.pulls.listReviewComments) {
                return [];
              }
              const collected: GitHubPullRequestReviewComment[] = [];
              for (let page = 1; page <= 5; page += 1) {
                const res = await client.rest.pulls.listReviewComments({
                  owner,
                  repo,
                  pull_number: pullNumber,
                  per_page: 100,
                  page
                });
                const items = Array.isArray(res.data) ? res.data : [];
                for (const item of items) {
                  const userObj = (item.user ?? {}) as Record<string, unknown>;
                  collected.push({
                    id: String(item.id),
                    path: String(item.path ?? ""),
                    line:
                      typeof item.line === "number" ? item.line : null,
                    originalLine:
                      typeof item.original_line === "number"
                        ? item.original_line
                        : null,
                    body: String(item.body ?? ""),
                    commitId:
                      typeof item.commit_id === "string"
                        ? item.commit_id
                        : null,
                    userLogin:
                      typeof userObj.login === "string" ? userObj.login : null
                  });
                }
                if (items.length < 100) break;
              }
              return collected;
            }
          );
        },

        async createPullRequestReview(
          owner: string,
          repo: string,
          pullNumber: number,
          params: {
            commitId: string;
            body: string;
            comments: GitHubPullRequestReviewCommentInput[];
          }
        ): Promise<GitHubCreatedReview> {
          assertRepoIdentifiers(owner, repo);
          assertPositiveInt(pullNumber, "pullNumber");

          return executeWithResilience(
            installationId,
            false,
            async (client) => {
              if (!client.rest.pulls.createReview) {
                throw new GitHubApiError({
                  message: "Octokit pulls.createReview is unavailable.",
                  status: 500,
                  code: "API_ERROR"
                });
              }
              const res = await client.rest.pulls.createReview({
                owner,
                repo,
                pull_number: pullNumber,
                commit_id: params.commitId,
                body: params.body,
                event: "COMMENT",
                comments: params.comments.map((c) => ({
                  path: c.path,
                  line: c.line,
                  side: c.side,
                  body: c.body
                }))
              });
              const data = res.data;
              return {
                id: String(data.id ?? ""),
                commitId:
                  typeof data.commit_id === "string" ? data.commit_id : null
              };
            },
            { retryTransient5xx: false }
          );
        },

        async createPullRequestReviewComment(
          owner: string,
          repo: string,
          pullNumber: number,
          params: {
            commitId: string;
            path: string;
            line: number;
            side: "RIGHT";
            body: string;
          }
        ): Promise<GitHubPullRequestReviewComment> {
          assertRepoIdentifiers(owner, repo);
          assertPositiveInt(pullNumber, "pullNumber");

          return executeWithResilience(
            installationId,
            false,
            async (client) => {
              if (!client.rest.pulls.createReviewComment) {
                throw new GitHubApiError({
                  message: "Octokit pulls.createReviewComment is unavailable.",
                  status: 500,
                  code: "API_ERROR"
                });
              }
              const res = await client.rest.pulls.createReviewComment({
                owner,
                repo,
                pull_number: pullNumber,
                commit_id: params.commitId,
                path: params.path,
                line: params.line,
                side: params.side,
                body: params.body
              });
              const item = res.data;
              const userObj = (item.user ?? {}) as Record<string, unknown>;
              return {
                id: String(item.id),
                path: String(item.path ?? params.path),
                line: typeof item.line === "number" ? item.line : params.line,
                originalLine:
                  typeof item.original_line === "number"
                    ? item.original_line
                    : null,
                body: String(item.body ?? params.body),
                commitId:
                  typeof item.commit_id === "string"
                    ? item.commit_id
                    : params.commitId,
                userLogin:
                  typeof userObj.login === "string" ? userObj.login : null
              };
            },
            { retryTransient5xx: false }
          );
        },

        async updatePullRequestReviewComment(
          owner: string,
          repo: string,
          commentId: string,
          body: string
        ): Promise<GitHubPullRequestReviewComment> {
          assertRepoIdentifiers(owner, repo);
          const numericId = Number(commentId);
          assertPositiveInt(numericId, "commentId");

          return executeWithResilience(
            installationId,
            false,
            async (client) => {
              if (!client.rest.pulls.updateReviewComment) {
                throw new GitHubApiError({
                  message: "Octokit pulls.updateReviewComment is unavailable.",
                  status: 500,
                  code: "API_ERROR"
                });
              }
              const res = await client.rest.pulls.updateReviewComment({
                owner,
                repo,
                comment_id: numericId,
                body
              });
              const item = res.data;
              const userObj = (item.user ?? {}) as Record<string, unknown>;
              return {
                id: String(item.id ?? commentId),
                path: String(item.path ?? ""),
                line: typeof item.line === "number" ? item.line : null,
                originalLine:
                  typeof item.original_line === "number"
                    ? item.original_line
                    : null,
                body: String(item.body ?? body),
                commitId:
                  typeof item.commit_id === "string" ? item.commit_id : null,
                userLogin:
                  typeof userObj.login === "string" ? userObj.login : null
              };
            },
            { retryTransient5xx: false }
          );
        },

        async deletePullRequestReviewComment(
          owner: string,
          repo: string,
          commentId: string
        ): Promise<void> {
          assertRepoIdentifiers(owner, repo);
          const numericId = Number(commentId);
          assertPositiveInt(numericId, "commentId");

          await executeWithResilience(
            installationId,
            false,
            async (client) => {
              if (!client.rest.pulls.deleteReviewComment) {
                return;
              }
              await client.rest.pulls.deleteReviewComment({
                owner,
                repo,
                comment_id: numericId
              });
            }
          );
        },

        async listIssueComments(
          owner: string,
          repo: string,
          issueNumber: number
        ): Promise<GitHubIssueComment[]> {
          assertRepoIdentifiers(owner, repo);
          assertPositiveInt(issueNumber, "issueNumber");

          return executeWithResilience(
            installationId,
            false,
            async (client) => {
              if (!client.rest.issues?.listComments) {
                return [];
              }
              const collected: GitHubIssueComment[] = [];
              for (let page = 1; page <= 5; page += 1) {
                const res = await client.rest.issues.listComments({
                  owner,
                  repo,
                  issue_number: issueNumber,
                  per_page: 100,
                  page
                });
                const items = Array.isArray(res.data) ? res.data : [];
                for (const item of items) {
                  const userObj = (item.user ?? {}) as Record<string, unknown>;
                  collected.push({
                    id: String(item.id),
                    body: String(item.body ?? ""),
                    userLogin:
                      typeof userObj.login === "string" ? userObj.login : null
                  });
                }
                if (items.length < 100) break;
              }
              return collected;
            }
          );
        },

        async createIssueComment(
          owner: string,
          repo: string,
          issueNumber: number,
          body: string
        ): Promise<GitHubIssueComment> {
          assertRepoIdentifiers(owner, repo);
          assertPositiveInt(issueNumber, "issueNumber");

          return executeWithResilience(
            installationId,
            false,
            async (client) => {
              if (!client.rest.issues?.createComment) {
                throw new GitHubApiError({
                  message: "Octokit issues.createComment is unavailable.",
                  status: 500,
                  code: "API_ERROR"
                });
              }
              const res = await client.rest.issues.createComment({
                owner,
                repo,
                issue_number: issueNumber,
                body
              });
              const item = res.data;
              const userObj = (item.user ?? {}) as Record<string, unknown>;
              return {
                id: String(item.id),
                body: String(item.body ?? body),
                userLogin:
                  typeof userObj.login === "string" ? userObj.login : null
              };
            },
            { retryTransient5xx: false }
          );
        },

        async updateIssueComment(
          owner: string,
          repo: string,
          commentId: string,
          body: string
        ): Promise<GitHubIssueComment> {
          assertRepoIdentifiers(owner, repo);
          const numericId = Number(commentId);
          assertPositiveInt(numericId, "commentId");

          return executeWithResilience(
            installationId,
            false,
            async (client) => {
              if (!client.rest.issues?.updateComment) {
                throw new GitHubApiError({
                  message: "Octokit issues.updateComment is unavailable.",
                  status: 500,
                  code: "API_ERROR"
                });
              }
              const res = await client.rest.issues.updateComment({
                owner,
                repo,
                comment_id: numericId,
                body
              });
              const item = res.data;
              const userObj = (item.user ?? {}) as Record<string, unknown>;
              return {
                id: String(item.id ?? commentId),
                body: String(item.body ?? body),
                userLogin:
                  typeof userObj.login === "string" ? userObj.login : null
              };
            }
          );
        }
      };
    }
  };
}
