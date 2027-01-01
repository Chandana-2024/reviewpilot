import {
  DiffParseError,
  type AiContextReviewRequest,
  type AiContextReviewResult,
  type CommandRunner,
  type GitleaksConfig,
  type NpmAuditConfig,
  type OsvScannerConfig,
  type ReviewMode,
  type SemgrepConfig
} from "@review-bot/review-engine";
import { z } from "zod";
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

export type WorkerScannerName =
  | "semgrep"
  | "gitleaks"
  | "npm-audit"
  | "osv-scanner";

export type WorkerScannerStatusState =
  | "completed"
  | "skipped"
  | "unavailable"
  | "failed";

export interface WorkerScannerStatus {
  analyzer: WorkerScannerName;
  enabled: boolean;
  status: WorkerScannerStatusState;
  findingCount: number;
  durationMs: number;
  reason?: string | undefined;
}

export interface WorkerAnalyzersConfig {
  semgrep?: SemgrepConfig | undefined;
  gitleaks?: GitleaksConfig | undefined;
  npmAudit?: NpmAuditConfig | undefined;
  osvScanner?: OsvScannerConfig | undefined;
}

const MIN_ANALYZER_TIMEOUT_MS = 500;
const MAX_ANALYZER_TIMEOUT_MS = 120_000;
const ALLOWED_EXECUTABLE_BASENAMES: Record<
  keyof WorkerAnalyzersConfig,
  ReadonlySet<string>
> = {
  semgrep: new Set(["semgrep"]),
  gitleaks: new Set(["gitleaks"]),
  npmAudit: new Set(["npm", "npm.cmd"]),
  osvScanner: new Set(["osv-scanner"])
};
const SAFE_CONFIG_REF_REGEX = /^[a-zA-Z0-9._/:@-]+$/;

function buildExecutableSchema(analyzerKey: keyof WorkerAnalyzersConfig) {
  return z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine(
      (value) => {
        if (/[\r\n\t\0;&|`$<>]/.test(value)) {
          return false;
        }
        const normalized = value.replace(/\\/g, "/");
        if (normalized.includes("..")) {
          return false;
        }
        const base = normalized.split("/").pop()?.toLowerCase() ?? "";
        return ALLOWED_EXECUTABLE_BASENAMES[analyzerKey].has(base);
      },
      {
        message: `Executable is not allow-listed for ${analyzerKey}.`
      }
    )
    .optional();
}

const AnalyzerTimeoutSchema = z
  .number()
  .int()
  .min(MIN_ANALYZER_TIMEOUT_MS)
  .max(MAX_ANALYZER_TIMEOUT_MS)
  .optional();

const CommandRunnerSchema = z
  .custom<CommandRunner>((val) => typeof val === "function", {
    message: "runner must be a function"
  })
  .optional();

const SemgrepConfigRefSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(
    (value) => !value.startsWith("-") && SAFE_CONFIG_REF_REGEX.test(value),
    {
      message: "Semgrep configRef contains unsafe characters or starts with '-'."
    }
  )
  .optional();

const OfflineDirSchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine(
    (value) =>
      !/[\r\n\t\0,]/.test(value) &&
      !value.split(/[\\/]/).includes("..") &&
      (/^\//.test(value) || /^[a-zA-Z]:[\\/]/.test(value)),
    {
      message: "Offline analyzer data directory must be a safe absolute path without traversal."
    }
  )
  .optional();

export const WorkerAnalyzersConfigSchema = z
  .object({
    semgrep: z
      .object({
        enabled: z.boolean().optional(),
        executable: buildExecutableSchema("semgrep"),
        configRef: SemgrepConfigRefSchema,
        rulesDir: OfflineDirSchema,
        timeoutMs: AnalyzerTimeoutSchema,
        runner: CommandRunnerSchema
      })
      .strict()
      .optional(),
    gitleaks: z
      .object({
        enabled: z.boolean().optional(),
        executable: buildExecutableSchema("gitleaks"),
        timeoutMs: AnalyzerTimeoutSchema,
        runner: CommandRunnerSchema
      })
      .strict()
      .optional(),
    npmAudit: z
      .object({
        enabled: z.boolean().optional(),
        executable: buildExecutableSchema("npmAudit"),
        timeoutMs: AnalyzerTimeoutSchema,
        offline: z.boolean().optional(),
        offlineCacheDir: OfflineDirSchema,
        runner: CommandRunnerSchema
      })
      .strict()
      .optional(),
    osvScanner: z
      .object({
        enabled: z.boolean().optional(),
        executable: buildExecutableSchema("osvScanner"),
        timeoutMs: AnalyzerTimeoutSchema,
        offline: z.boolean().optional(),
        offlineDbDir: OfflineDirSchema,
        runner: CommandRunnerSchema
      })
      .strict()
      .optional()
  })
  .strict();

export function validateWorkerAnalyzersConfig(
  analyzers?: WorkerAnalyzersConfig
): WorkerAnalyzersConfig | undefined {
  if (analyzers === undefined) {
    return undefined;
  }
  const parsed = WorkerAnalyzersConfigSchema.safeParse(analyzers);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid worker analyzer configuration: ${issues}`);
  }
  return parsed.data;
}

function parseOptionalEnvBoolean(
  env: NodeJS.ProcessEnv,
  name: string
): boolean | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new Error(
    `Invalid boolean value for ${name}: expected true/false or 1/0.`
  );
}

function parseOptionalEnvTimeout(
  env: NodeJS.ProcessEnv,
  name: string
): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const num = Number(raw.trim());
  if (
    !Number.isInteger(num) ||
    num < MIN_ANALYZER_TIMEOUT_MS ||
    num > MAX_ANALYZER_TIMEOUT_MS
  ) {
    throw new Error(
      `Invalid timeout value for ${name}: expected an integer between ${MIN_ANALYZER_TIMEOUT_MS} and ${MAX_ANALYZER_TIMEOUT_MS} ms.`
    );
  }
  return num;
}

/**
 * Load explicit opt-in security & dependency scanner configuration from environment variables.
 * Safe default: all external scanners remain disabled unless explicitly set to true/1.
 */
export function loadWorkerAnalyzersConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): WorkerAnalyzersConfig {
  const timeoutMs = parseOptionalEnvTimeout(env, "REVIEW_ANALYZER_TIMEOUT_MS");
  const semgrepConfigRef = env.REVIEW_SEMGREP_CONFIG?.trim() || undefined;
  const semgrepRulesDir = env.REVIEW_SEMGREP_RULES_DIR?.trim() || undefined;
  const osvDbDir = env.REVIEW_OSV_DB_DIR?.trim() || undefined;
  const npmCacheDir = env.REVIEW_NPM_CACHE_DIR?.trim() || undefined;
  const npmAuditOffline =
    parseOptionalEnvBoolean(env, "REVIEW_NPM_AUDIT_OFFLINE") ?? true;
  const osvScannerOffline =
    parseOptionalEnvBoolean(env, "REVIEW_OSV_SCANNER_OFFLINE") ?? true;

  const semgrepEnabled =
    parseOptionalEnvBoolean(env, "REVIEW_ENABLE_SEMGREP") ?? false;
  const gitleaksEnabled =
    parseOptionalEnvBoolean(env, "REVIEW_ENABLE_GITLEAKS") ?? false;
  const npmAuditEnabled =
    parseOptionalEnvBoolean(env, "REVIEW_ENABLE_NPM_AUDIT") ?? false;
  const osvScannerEnabled =
    parseOptionalEnvBoolean(env, "REVIEW_ENABLE_OSV_SCANNER") ?? false;

  const config: WorkerAnalyzersConfig = {
    semgrep: {
      enabled: semgrepEnabled,
      ...(semgrepConfigRef ? { configRef: semgrepConfigRef } : {}),
      ...(semgrepRulesDir ? { rulesDir: semgrepRulesDir } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    },
    gitleaks: {
      enabled: gitleaksEnabled,
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    },
    npmAudit: {
      enabled: npmAuditEnabled,
      offline: npmAuditOffline,
      ...(npmCacheDir ? { offlineCacheDir: npmCacheDir } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    },
    osvScanner: {
      enabled: osvScannerEnabled,
      offline: osvScannerOffline,
      ...(osvDbDir ? { offlineDbDir: osvDbDir } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {})
    }
  };

  return validateWorkerAnalyzersConfig(config)!;
}

export interface WorkerReviewOptions {
  reviewMode?: ReviewMode | undefined;
  minConfidence?: number | string | undefined;
  maxComments?: number | string | undefined;
  tokenBudget?: number | undefined;
  enableTypeCheck?: boolean | undefined;
  enableAstContext?: boolean | undefined;
  maxFiles?: number | undefined;
  maxSnapshotBytes?: number | undefined;
  maxSourceSnapshotBytes?: number | undefined;
  maxLockfileSnapshotBytes?: number | undefined;
  includeUnchangedContext?: boolean | undefined;
  maxContextFiles?: number | undefined;
  maxContextBytes?: number | undefined;
  analyzers?: WorkerAnalyzersConfig | undefined;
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
