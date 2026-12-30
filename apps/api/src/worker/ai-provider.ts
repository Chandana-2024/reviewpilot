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
  logger?: WorkerLogger | undefined;
  maxFileChars?: number | undefined;
  skipTestFiles?: boolean | undefined;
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
 * so very large PRs never exhaust Groq quotas or BullMQ worker lock timeouts.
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
 * Reuse the existing Phase 1/2 Groq detector, evidence validator, and AI verifier.
 * Returns `undefined` when GROQ_API_KEY is unconfigured so reviewRepositoryDiff
 * records `aiReviewStatus: "skipped"` and completes deterministic checks cleanly.
 * Temporary AI provider errors degrade safely to `aiReviewStatus: "unavailable"`.
 */
export function createGroqDiffAiReviewer(
  options?: CreateAiFileReviewerOptions
): AiFileReviewer | undefined {
  const apiKey =
    options?.apiKey !== undefined
      ? options.apiKey.trim()
      : process.env.GROQ_API_KEY?.trim();

  if (!apiKey) {
    return undefined;
  }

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

      const rawAi = await reviewWithAi(filename, code, { contextPackage });
      const validated = validateAiEvidence(rawAi, code);

      if (validated.accepted.length === 0) {
        return {
          status: "completed",
          findings: [],
          message: "No AI findings passed evidence validation."
        };
      }

      const verified = await verifyAiFindings(validated.accepted, code);
      if (
        verified.length > 0 &&
        verified.every((f) => f.verificationStatus === "unavailable")
      ) {
        const reason = redactWorkerSecrets(
          verified[0]?.rejectionReason ?? "AI verification unavailable."
        );
        return {
          status: "unavailable",
          findings: [],
          message: reason
        };
      }

      const kept = verified.filter((f) => f.verificationStatus === "verified");

      return {
        status: "completed",
        findings: kept,
        message: `Verified ${kept.length} AI finding(s).`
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
