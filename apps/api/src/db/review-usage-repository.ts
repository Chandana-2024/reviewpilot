import type { PrismaClientLike } from "./client.js";
import {
  DatabaseUnavailableError,
  type ReviewUsageRecord
} from "./types.js";

export interface LlmTokenPricing {
  inputCostPer1MTokensUsd?: number | undefined;
  outputCostPer1MTokensUsd?: number | undefined;
}

export interface UpsertReviewUsageInput {
  reviewJobId: string;
  installationId: number;
  repositoryId: number;
  pullRequestNumber: number;
  reviewStatus: "COMPLETED" | "FAILED" | "SUPERSEDED";
  llmProvider?: string | null | undefined;
  llmDetectorModel?: string | null | undefined;
  llmVerifierModel?: string | null | undefined;
  inputTokens?: number | null | undefined;
  outputTokens?: number | null | undefined;
  totalTokens?: number | null | undefined;
  estimatedCostUsd?: number | null | undefined;
  reviewDurationMs?: number | null | undefined;
}

/**
 * Load optional token pricing from environment variables.
 * Returns null unless both non-negative rates are explicitly configured —
 * ReviewPilot never invents vendor pricing.
 */
export function loadLlmPricingFromEnv(
  env: NodeJS.ProcessEnv = process.env
): LlmTokenPricing | null {
  const rawIn = env.LLM_INPUT_COST_PER_1M_TOKENS_USD?.trim();
  const rawOut = env.LLM_OUTPUT_COST_PER_1M_TOKENS_USD?.trim();
  if (!rawIn || !rawOut) return null;

  const inputCostPer1MTokensUsd = Number(rawIn);
  const outputCostPer1MTokensUsd = Number(rawOut);
  if (
    !Number.isFinite(inputCostPer1MTokensUsd) ||
    inputCostPer1MTokensUsd < 0 ||
    !Number.isFinite(outputCostPer1MTokensUsd) ||
    outputCostPer1MTokensUsd < 0
  ) {
    return null;
  }

  return { inputCostPer1MTokensUsd, outputCostPer1MTokensUsd };
}

/**
 * Compute estimated USD cost ONLY when both token counts and pricing are known.
 * Returns null otherwise so missing pricing or token usage is never fabricated.
 */
export function calculateEstimatedCostUsd(
  inputTokens: number | null | undefined,
  outputTokens: number | null | undefined,
  pricing: LlmTokenPricing | null | undefined
): number | null {
  if (
    !pricing ||
    typeof pricing.inputCostPer1MTokensUsd !== "number" ||
    typeof pricing.outputCostPer1MTokensUsd !== "number" ||
    !Number.isFinite(pricing.inputCostPer1MTokensUsd) ||
    !Number.isFinite(pricing.outputCostPer1MTokensUsd) ||
    pricing.inputCostPer1MTokensUsd < 0 ||
    pricing.outputCostPer1MTokensUsd < 0
  ) {
    return null;
  }
  if (
    typeof inputTokens !== "number" ||
    typeof outputTokens !== "number" ||
    !Number.isFinite(inputTokens) ||
    !Number.isFinite(outputTokens) ||
    inputTokens < 0 ||
    outputTokens < 0
  ) {
    return null;
  }
  const cost =
    (inputTokens / 1_000_000) * pricing.inputCostPer1MTokensUsd +
    (outputTokens / 1_000_000) * pricing.outputCostPer1MTokensUsd;
  return Number.isFinite(cost) ? Number(cost.toFixed(8)) : null;
}

export interface ReviewUsageRepository {
  upsert(input: UpsertReviewUsageInput): Promise<ReviewUsageRecord>;
  findByReviewJobId(reviewJobId: string): Promise<ReviewUsageRecord | null>;
  listForInstallations(
    installationIds: readonly number[],
    limit?: number
  ): Promise<ReviewUsageRecord[]>;
}

export function createReviewUsageRepository(
  prisma: PrismaClientLike
): ReviewUsageRepository {
  return {
    async upsert(input: UpsertReviewUsageInput): Promise<ReviewUsageRecord> {
      if (!prisma.reviewUsageRecord) {
        throw new DatabaseUnavailableError(
          "PrismaClientLike is missing reviewUsageRecord delegate."
        );
      }
      try {
        const data = {
          installationId: input.installationId,
          repositoryId: input.repositoryId,
          pullRequestNumber: input.pullRequestNumber,
          reviewStatus: input.reviewStatus,
          llmProvider: input.llmProvider ?? null,
          llmDetectorModel: input.llmDetectorModel ?? null,
          llmVerifierModel: input.llmVerifierModel ?? null,
          inputTokens: input.inputTokens ?? null,
          outputTokens: input.outputTokens ?? null,
          totalTokens: input.totalTokens ?? null,
          estimatedCostUsd: input.estimatedCostUsd ?? null,
          reviewDurationMs: input.reviewDurationMs ?? null
        };
        return (await prisma.reviewUsageRecord.upsert({
          where: { reviewJobId: input.reviewJobId },
          create: {
            reviewJobId: input.reviewJobId,
            ...data
          },
          update: data
        })) as ReviewUsageRecord;
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        throw new DatabaseUnavailableError(
          `Failed to persist review usage record: ${raw}`
        );
      }
    },

    async findByReviewJobId(
      reviewJobId: string
    ): Promise<ReviewUsageRecord | null> {
      if (!prisma.reviewUsageRecord) return null;
      return (await prisma.reviewUsageRecord.findUnique({
        where: { reviewJobId }
      })) as ReviewUsageRecord | null;
    },

    async listForInstallations(
      installationIds: readonly number[],
      limit = 50
    ): Promise<ReviewUsageRecord[]> {
      if (installationIds.length === 0 || !prisma.reviewUsageRecord) {
        return [];
      }
      const safeLimit = Math.min(200, Math.max(1, Math.trunc(limit)));
      return (await prisma.reviewUsageRecord.findMany({
        where: { installationId: { in: [...installationIds] } },
        orderBy: { createdAt: "desc" },
        take: safeLimit
      })) as ReviewUsageRecord[];
    }
  };
}
