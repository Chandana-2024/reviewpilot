import {
  createLlmResponseCache,
  loadLlmConfigFromEnv,
  resolveLlmProvider,
  type LlmProvider,
  type LlmResponseCache,
  type LlmUsageEvent
} from "../llm/index.js";
import type { AdditionalContextSnippet } from "../ai-verifier.js";
import {
  redactWorkerSecrets,
  type AiFileReviewer,
  type WorkerLogger
} from "./worker-types.js";

export const DEFAULT_MAX_AI_FILE_CHARS = 35_000;
export const DEFAULT_MAX_AI_FILES_PER_PR = 15;
const TEST_FILE_REGEX =
  /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

export interface CreateAiFileReviewerOptions {
  apiKey?: string | undefined;
  provider?: LlmProvider | undefined;
  detectorModel?: string | undefined;
  verifierModel?: string | undefined;
  cache?: LlmResponseCache<string> | null | undefined;
  loadAdditionalContext?:
    | ((requestedItems: string[]) => Promise<AdditionalContextSnippet[]>)
    | undefined;
  logger?: WorkerLogger | undefined;
  maxFileChars?: number | undefined;
  skipTestFiles?: boolean | undefined;
  onUsage?: ((event: LlmUsageEvent) => void) | undefined;
}

export interface PrAiBudgetOptions {
  maxFilesPerPr?: number | undefined;
}

function isFatalOrRateLimitAiError(message: string): boolean {
  return /\b(?:429|401|403)\b|rate[\s_-]*limit|too many requests|invalid api key|unauthorized/i.test(
    message
  );
}

/**
 * Wrap an AiFileReviewer with per-PR call budgeting and rate-limit short-circuiting
 * so very large PRs never exhaust LLM quotas or BullMQ worker lock timeouts.
 */
export function createPrBudgetedAiReviewer(
  inner: AiFileReviewer,
  options?: PrAiBudgetOptions
): AiFileReviewer {
  const maxFilesPerPr = Math.max(
    1,
    options?.maxFilesPerPr ?? DEFAULT_MAX_AI_FILES_PER_PR
  );
  let attemptedFiles = 0;
  let circuitOpenReason: string | null = null;

  return async (request) => {
    if (circuitOpenReason !== null) {
      return {
        status: "unavailable",
        findings: [],
        message: circuitOpenReason
      };
    }

    if (attemptedFiles >= maxFilesPerPr) {
      return {
        status: "skipped",
        findings: [],
        message: `Skipped AI review after reaching per-PR limit of ${maxFilesPerPr} file(s).`
      };
    }

    attemptedFiles += 1;
    const result = await inner(request);
    if (
      result.status === "unavailable" &&
      isFatalOrRateLimitAiError(result.message)
    ) {
      circuitOpenReason = result.message;
    }
    return result;
  };
}

/**
 * Provider-agnostic AI diff reviewer factory (defaults to Groq when GROQ_API_KEY is set).
 * Returns `undefined` when no explicit provider or GROQ_API_KEY is configured so
 * reviewRepositoryDiff records `aiReviewStatus: "skipped"` and completes deterministic checks.
 */
export function createGroqDiffAiReviewer(
  options?: CreateAiFileReviewerOptions
): AiFileReviewer | undefined {
  const llmConfig = loadLlmConfigFromEnv();
  const explicitProvider = options?.provider;
  const apiKey =
    options?.apiKey !== undefined
      ? options.apiKey.trim()
      : process.env.GROQ_API_KEY?.trim();

  if (!explicitProvider && !apiKey) {
    return undefined;
  }

  const provider =
    explicitProvider ??
    resolveLlmProvider(llmConfig.provider, { apiKey });
  const detectorModel = options?.detectorModel?.trim() || llmConfig.detectorModel;
  const verifierModel = options?.verifierModel?.trim() || llmConfig.verifierModel;
  const cache =
    options?.cache === null
      ? undefined
      : (options?.cache ??
        (llmConfig.cacheEnabled
          ? createLlmResponseCache<string>({
              ttlMs: llmConfig.cacheTtlMs,
              maxEntries: llmConfig.cacheMaxEntries
            })
          : undefined));

  const maxFileChars = Math.max(
    1000,
    options?.maxFileChars ?? DEFAULT_MAX_AI_FILE_CHARS
  );
  const skipTestFiles = options?.skipTestFiles ?? true;

  return async ({ filename, code, contextPackage }) => {
    if (skipTestFiles && TEST_FILE_REGEX.test(filename)) {
      return {
        status: "skipped",
        findings: [],
        message: "Skipped AI review for test file."
      };
    }

    if (code.length > maxFileChars) {
      return {
        status: "skipped",
        findings: [],
        message: `Skipped AI review for oversized file (${code.length} chars > ${maxFileChars}).`
      };
    }

    try {
      const [{ reviewWithAi }, { validateAiEvidence }, { verifyAiFindings }] =
        await Promise.all([
          import("../ai-review.js"),
          import("../ai-evidence-validator.js"),
          import("../ai-verifier.js")
        ]);

      const rawAi = await reviewWithAi(filename, code, {
        contextPackage,
        provider,
        model: detectorModel,
        cache,
        onUsage: options?.onUsage
      });
      const validated = validateAiEvidence(rawAi, code);

      if (validated.accepted.length === 0) {
        return {
          status: "completed",
          findings: [],
          message: "No AI findings passed evidence validation."
        };
      }

      const verified = await verifyAiFindings(validated.accepted, code, {
        provider,
        model: verifierModel,
        cache,
        contextPackage,
        loadAdditionalContext: options?.loadAdditionalContext,
        onUsage: options?.onUsage
      });

      const unavailableCount = verified.filter(
        (f) => f.verificationStatus === "unavailable"
      ).length;
      if (unavailableCount > 0) {
        const firstReason = verified.find(
          (f) => f.verificationStatus === "unavailable" && f.rejectionReason
        )?.rejectionReason;
        const reason = redactWorkerSecrets(
          firstReason ??
            `AI verification unavailable for ${unavailableCount} finding(s).`
        );
        return {
          status: "unavailable",
          findings: [],
          message: reason
        };
      }

      const kept = verified.filter((f) => f.verificationStatus === "verified");
      const uncertainCount = verified.filter(
        (f) => f.verificationStatus === "uncertain"
      ).length;

      return {
        status: "completed",
        findings: kept,
        message:
          uncertainCount > 0
            ? `Verified ${kept.length} AI finding(s); ${uncertainCount} uncertain finding(s) withheld pending more context.`
            : `Verified ${kept.length} AI finding(s).`
      };
    } catch (error) {
      const rawMsg = error instanceof Error ? error.message : String(error);
      const safeMsg = redactWorkerSecrets(rawMsg);
      options?.logger?.warn?.(
        { filename, aiError: safeMsg },
        "AI review provider unavailable; continuing with deterministic/static findings."
      );
      return {
        status: "unavailable",
        findings: [],
        message: safeMsg
      };
    }
  };
}
