import {
  redactWorkerSecrets,
  type AiFileReviewer,
  type WorkerLogger
} from "./worker-types.js";

export interface CreateAiFileReviewerOptions {
  apiKey?: string | undefined;
  logger?: WorkerLogger | undefined;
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

  return async ({ filename, code, contextPackage }) => {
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
