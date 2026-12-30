import {
  DiffParseError,
  type AiContextReviewRequest,
  type AiContextReviewResult,
  type ReviewMode
} from "@review-bot/review-engine";
import { DatabaseUnavailableError } from "../db/index.js";
import { GitHubApiError, redactGitHubSecrets } from "../github/github-types.js";
import {
  PermanentJobError,
  QueueUnavailableError,
  redactRedisUrl
} from "../queue/index.js";

export interface WorkerLogger {
  info?(meta: Record<string, unknown>, message: string): void;
  warn?(meta: Record<string, unknown>, message: string): void;
  error?(meta: Record<string, unknown>, message: string): void;
}

export type AiFileReviewer = (
  request: AiContextReviewRequest
) => Promise<AiContextReviewResult>;

export interface WorkerReviewOptions {
  reviewMode?: ReviewMode | undefined;
  minConfidence?: number | string | undefined;
  maxComments?: number | string | undefined;
  tokenBudget?: number | undefined;
  enableTypeCheck?: boolean | undefined;
  enableAstContext?: boolean | undefined;
  maxFiles?: number | undefined;
  maxSnapshotBytes?: number | undefined;
}

export interface ClassifiedWorkerError {
  transient: boolean;
  code: string;
  safeMessage: string;
}

export class TransientJobError extends Error {
  readonly code: string;

  constructor(message: string, code = "TRANSIENT_JOB_ERROR") {
    super(message);
    this.name = "TransientJobError";
    this.code = code;
  }
}

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET"
]);

export function redactWorkerSecrets(raw: string): string {
  return redactGitHubSecrets(redactRedisUrl(raw))
    .replace(/gsk_[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/postgresql:\/\/[^@\s]+@/gi, "postgresql://[REDACTED]@")
    .replace(/postgres:\/\/[^@\s]+@/gi, "postgres://[REDACTED]@");
}

/**
 * Classify errors thrown during background PR review processing into
 * transient (retryable via BullMQ backoff) vs permanent (fail-fast).
 */
export function classifyWorkerError(error: unknown): ClassifiedWorkerError {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const safeMessage = redactWorkerSecrets(rawMessage);

  if (error instanceof PermanentJobError) {
    return {
      transient: false,
      code: error.code,
      safeMessage
    };
  }

  if (error instanceof TransientJobError) {
    return {
      transient: true,
      code: error.code,
      safeMessage
    };
  }

  if (error instanceof DiffParseError) {
    return {
      transient: false,
      code: "MALFORMED_DIFF",
      safeMessage
    };
  }

  if (error instanceof DatabaseUnavailableError) {
    return {
      transient: true,
      code: "DATABASE_UNAVAILABLE",
      safeMessage
    };
  }

  if (error instanceof QueueUnavailableError) {
    return {
      transient: true,
      code: error.code,
      safeMessage
    };
  }

  if (error instanceof GitHubApiError) {
    if (error.code === "RATE_LIMITED") {
      return {
        transient: true,
        code: "GITHUB_RATE_LIMITED",
        safeMessage
      };
    }
    if (error.status >= 500 || error.code === "API_ERROR") {
      return {
        transient: error.status >= 500,
        code: error.status >= 500 ? "GITHUB_SERVER_ERROR" : "GITHUB_API_ERROR",
        safeMessage
      };
    }
    return {
      transient: false,
      code: `GITHUB_${error.code}`,
      safeMessage
    };
  }

  if (typeof error === "object" && error !== null) {
    const errObj = error as { code?: unknown; cause?: { code?: unknown } };
    const netCode =
      typeof errObj.code === "string"
        ? errObj.code
        : typeof errObj.cause?.code === "string"
          ? errObj.cause.code
          : undefined;
    if (netCode && TRANSIENT_NETWORK_CODES.has(netCode)) {
      return {
        transient: true,
        code: `NETWORK_${netCode}`,
        safeMessage
      };
    }
  }

  if (
    /fetch failed|network|socket hang up|timed out|timeout|econnreset|etimedout/i.test(
      rawMessage
    )
  ) {
    return {
      transient: true,
      code: "TRANSIENT_NETWORK_ERROR",
      safeMessage
    };
  }

  return {
    transient: false,
    code: "PERMANENT_PROCESSING_ERROR",
    safeMessage
  };
}
