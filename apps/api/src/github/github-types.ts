import { z } from "zod";

export const GitHubAppConfigSchema = z
  .object({
    appId: z.coerce
      .number()
      .int()
      .positive("GITHUB_APP_ID must be a positive integer"),
    privateKey: z
      .string()
      .trim()
      .min(1, "GITHUB_PRIVATE_KEY is required"),
    webhookSecret: z
      .string()
      .trim()
      .min(1, "GITHUB_WEBHOOK_SECRET is required")
      .optional(),
    clientId: z.string().trim().min(1).optional(),
    clientSecret: z.string().trim().min(1).optional(),
    apiUrl: z.string().trim().url().optional()
  })
  .strict();

export type GitHubAppConfig = z.infer<typeof GitHubAppConfigSchema>;

export interface InstallationToken {
  token: string;
  installationId: number;
  expiresAt: string;
  expiresAtMs: number;
  permissions?: Record<string, string> | undefined;
}

export interface InstallationTokenMetadata {
  installationId: number;
  expiresAt: string;
  isExpired: boolean;
}

export interface GitHubInstallationInfo {
  id: number;
  accountLogin: string;
  accountType: string;
  permissions: Record<string, string>;
  appId?: number | null | undefined;
  appSlug?: string | null | undefined;
}

export interface GitHubRepositoryInfo {
  id: number;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  isPrivate: boolean;
}

export interface GitHubPullRequestInfo {
  id: number;
  number: number;
  title: string;
  state: "open" | "closed";
  draft: boolean;
  baseSha: string;
  headSha: string;
  baseRef: string;
  headRef: string;
  changedFiles: number;
  additions: number;
  deletions: number;
}

export interface GitHubPullRequestReviewCommentInput {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
}

export interface GitHubPullRequestReviewComment {
  id: string;
  path: string;
  line: number | null;
  originalLine: number | null;
  body: string;
  commitId: string | null;
  userLogin: string | null;
  userType?: string | null | undefined;
  performedViaGitHubAppId?: number | null | undefined;
  performedViaGitHubAppSlug?: string | null | undefined;
}

export interface GitHubIssueComment {
  id: string;
  body: string;
  userLogin: string | null;
  userType?: string | null | undefined;
  performedViaGitHubAppId?: number | null | undefined;
  performedViaGitHubAppSlug?: string | null | undefined;
}

export interface GitHubCreatedReview {
  id: string;
  commitId: string | null;
}

export interface GitHubRateLimitInfo {
  remaining: number | null;
  limit: number | null;
  resetAt: string | null;
  retryAfterSeconds: number | null;
}

export type GitHubApiErrorCode =
  | "RATE_LIMITED"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "VALIDATION_ERROR"
  | "API_ERROR";

/**
 * Redact GitHub tokens, PEM private keys, and authorization headers from any string.
 */
export function redactGitHubSecrets(input: string): string {
  return input
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[REDACTED_PRIVATE_KEY]"
    )
    .replace(/\b(?:ghs|ghp|gho|ghu|ghr)_[A-Za-z0-9_]{8,}\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
}

export class GitHubApiError extends Error {
  readonly status: number;
  readonly code: GitHubApiErrorCode;
  readonly rateLimit: GitHubRateLimitInfo | undefined;

  constructor(params: {
    message: string;
    status: number;
    code: GitHubApiErrorCode;
    rateLimit?: GitHubRateLimitInfo | undefined;
  }) {
    super(redactGitHubSecrets(params.message));
    this.name = "GitHubApiError";
    this.status = params.status;
    this.code = params.code;
    this.rateLimit = params.rateLimit;
  }
}
