import { createHash } from "node:crypto";
import type {
  Finding,
  RepositoryReviewResult,
  VerificationStatus
} from "@review-bot/review-engine";
import type { PrismaClientLike } from "./client.js";
import {
  DatabaseUnavailableError,
  isReviewJobNewerThan,
  LATEST_REVIEW_JOB_ORDER_BY,
  type FindingFeedbackStateDb,
  type FindingVerificationStatusDb,
  type ReviewFindingRecord,
  type ReviewJobRecord,
  type ReviewResultRecord
} from "./types.js";

export interface ReviewExecutionMetadata {
  reviewStatus?: "COMPLETED" | "FAILED" | "SUPERSEDED" | undefined;
  completedAt?: Date | null | undefined;
  llmProvider?: string | null | undefined;
  llmDetectorModel?: string | null | undefined;
  llmVerifierModel?: string | null | undefined;
  reviewDurationMs?: number | null | undefined;
  inputTokens?: number | null | undefined;
  outputTokens?: number | null | undefined;
  totalTokens?: number | null | undefined;
  estimatedCostUsd?: number | null | undefined;
}

export interface PersistReviewResultInput {
  jobId: string;
  installationId: number;
  repositoryId: number;
  pullRequestNumber: number;
  headSha: string;
  review: RepositoryReviewResult;
  /** Optional execution/LLM usage metadata (never invented when unavailable). */
  executionMetadata?: ReviewExecutionMetadata | undefined;
  /** Mark ReviewJob COMPLETED in the same transaction (default: true). */
  completeJob?: boolean | undefined;
}

export interface PersistReviewResultOutcome {
  persisted: boolean;
  stale: boolean;
  alreadyCompleted: boolean;
  reason?: string | undefined;
  reviewResult: ReviewResultRecord | null;
  findingsCount: number;
}

export interface DashboardReviewResultRecord extends ReviewResultRecord {
  findings: ReviewFindingRecord[];
  reviewJob: Pick<
    ReviewJobRecord,
    "repositoryOwner" | "repositoryName" | "status"
  > | null;
}

export interface ReviewResultRepository {
  persistResultAndCompleteJob(
    input: PersistReviewResultInput
  ): Promise<PersistReviewResultOutcome>;
  findByReviewJobId(reviewJobId: string): Promise<ReviewResultRecord | null>;
  findWithFindingsByReviewJobId(reviewJobId: string): Promise<{
    result: ReviewResultRecord;
    findings: ReviewFindingRecord[];
  } | null>;
  findFindingsByResultId(
    reviewResultId: string
  ): Promise<ReviewFindingRecord[]>;
  listRecentForInstallations(
    installationIds: readonly number[],
    limit: number
  ): Promise<DashboardReviewResultRecord[]>;
}

/**
 * Build a deterministic, collision-safe finding key scoped to a review result.
 */
export function buildReviewFindingKey(
  finding: Finding,
  occurrenceIndex = 0
): string {
  const filePath = finding.filePath ?? "unknown";
  const lineNumber = finding.inlineCommentLine ?? finding.line;
  const raw = [
    finding.ruleId,
    finding.source,
    finding.analyzer ?? "",
    filePath,
    String(lineNumber),
    String(finding.column),
    finding.title
  ].join("|");
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return occurrenceIndex > 0 ? `${digest}-${occurrenceIndex}` : digest;
}

function mapVerificationStatusToDb(
  status?: VerificationStatus
): FindingVerificationStatusDb | null {
  switch (status) {
    case "verified":
      return "VERIFIED";
    case "rejected":
      return "REJECTED";
    case "uncertain":
      return "UNCERTAIN";
    case "unavailable":
      return "UNAVAILABLE";
    default:
      return null;
  }
}

function mapFeedbackStateToDb(
  state?: Finding["feedbackState"]
): FindingFeedbackStateDb {
  switch (state) {
    case "accepted":
      return "ACCEPTED";
    case "dismissed":
      return "DISMISSED";
    case "false_positive":
      return "FALSE_POSITIVE";
    case "resolved":
      return "RESOLVED";
    default:
      return "PENDING";
  }
}

function serializeDimensionScores(
  review: RepositoryReviewResult
): Record<string, unknown> {
  const cs = review.codeStrength;
  const dims: Record<string, unknown> = {};
  for (const [id, dim] of Object.entries(cs.dimensions ?? {})) {
    dims[id] = {
      score: dim.score,
      status: dim.status,
      weight: dim.weight,
      penalty: dim.penalty,
      findingCount: dim.findingCount
    };
  }
  return {
    score: cs.score,
    measuredWeight: cs.measuredWeight,
    unavailableWeight: cs.unavailableWeight,
    unmeasuredDimensions: cs.unmeasuredDimensions,
    dimensions: dims
  };
}

function mapFindingsToRows(
  reviewResultId: string,
  findings: readonly Finding[]
): Array<Omit<ReviewFindingRecord, "id" | "createdAt">> {
  const seenKeys = new Map<string, number>();

  return findings.map((finding) => {
    const baseKey = buildReviewFindingKey(finding, 0);
    const prevCount = seenKeys.get(baseKey) ?? 0;
    seenKeys.set(baseKey, prevCount + 1);
    const findingKey =
      prevCount === 0 ? baseKey : buildReviewFindingKey(finding, prevCount);

    return {
      reviewResultId,
      findingKey,
      ruleId: finding.ruleId,
      severity: finding.severity,
      confidence:
        typeof finding.confidence === "number" &&
        Number.isFinite(finding.confidence)
          ? finding.confidence
          : null,
      filePath: finding.filePath ?? "unknown",
      lineNumber: finding.inlineCommentLine ?? finding.line,
      startLine: finding.startLine ?? finding.line ?? null,
      endLine: finding.endLine ?? finding.startLine ?? finding.line ?? null,
      title: finding.title,
      description: finding.description ?? finding.explanation,
      recommendation: finding.suggestedFix ?? finding.suggestion,
      evidence:
        typeof finding.evidence === "string" && finding.evidence.length > 0
          ? finding.evidence
          : null,
      suggestedReplacement:
        typeof finding.suggestedReplacement === "string" &&
        finding.suggestedReplacement.length > 0
          ? finding.suggestedReplacement
          : null,
      source: finding.source,
      category: finding.category ?? null,
      analyzer: finding.analyzer ?? null,
      model: finding.model ?? null,
      promptVersion: finding.promptVersion ?? null,
      verificationStatus: mapVerificationStatusToDb(finding.verificationStatus),
      feedbackState: mapFeedbackStateToDb(finding.feedbackState)
    };
  });
}

export function createReviewResultRepository(
  prisma: PrismaClientLike
): ReviewResultRepository {
  return {
    async persistResultAndCompleteJob(
      input: PersistReviewResultInput
    ): Promise<PersistReviewResultOutcome> {
      try {
        return await prisma.$transaction(async (tx) => {
          if (!tx.reviewResult || !tx.reviewFinding) {
            throw new Error(
              "PrismaClientLike is missing reviewResult/reviewFinding delegates."
            );
          }

          const job = (await tx.reviewJob.findUnique({
            where: { jobId: input.jobId }
          })) as ReviewJobRecord | null;

          if (!job) {
            return {
              persisted: false,
              stale: true,
              alreadyCompleted: false,
              reason: "job_not_found",
              reviewResult: null,
              findingsCount: 0
            };
          }

          if (job.status === "SUPERSEDED") {
            return {
              persisted: false,
              stale: true,
              alreadyCompleted: false,
              reason: "job_superseded",
              reviewResult: null,
              findingsCount: 0
            };
          }

          const normalizedInputSha = input.headSha.trim().toLowerCase();
          if (job.headSha.trim().toLowerCase() !== normalizedInputSha) {
            await tx.reviewJob.update({
              where: { jobId: job.jobId },
              data: {
                status: "SUPERSEDED",
                completedAt: new Date(),
                errorCode: "STALE_HEAD_SHA"
              }
            });
            return {
              persisted: false,
              stale: true,
              alreadyCompleted: false,
              reason: "head_sha_mismatch",
              reviewResult: null,
              findingsCount: 0
            };
          }

          // Check whether a newer non-superseded job exists for this PR with a different head SHA.
          const latestJob = (await tx.reviewJob.findFirst({
            where: {
              installationId: input.installationId,
              repositoryId: input.repositoryId,
              pullRequestNumber: input.pullRequestNumber
            },
            orderBy: LATEST_REVIEW_JOB_ORDER_BY
          })) as ReviewJobRecord | null;

          if (
            latestJob &&
            latestJob.jobId !== job.jobId &&
            latestJob.status !== "SUPERSEDED" &&
            latestJob.headSha.trim().toLowerCase() !== normalizedInputSha &&
            isReviewJobNewerThan(latestJob, job)
          ) {
            await tx.reviewJob.update({
              where: { jobId: job.jobId },
              data: {
                status: "SUPERSEDED",
                completedAt: new Date(),
                errorCode: "STALE_HEAD_SHA"
              }
            });
            return {
              persisted: false,
              stale: true,
              alreadyCompleted: false,
              reason: "newer_job_exists",
              reviewResult: null,
              findingsCount: 0
            };
          }

          // Also ensure no newer ReviewResult already exists for this PR with a different head SHA.
          const latestPrResult = (await tx.reviewResult.findFirst({
            where: {
              repositoryId: input.repositoryId,
              pullRequestNumber: input.pullRequestNumber
            },
            orderBy: { createdAt: "desc" }
          })) as ReviewResultRecord | null;

          if (
            latestPrResult &&
            latestPrResult.reviewJobId !== job.id &&
            latestPrResult.headSha.trim().toLowerCase() !== normalizedInputSha &&
            latestPrResult.createdAt.getTime() > job.createdAt.getTime()
          ) {
            await tx.reviewJob.update({
              where: { jobId: job.jobId },
              data: {
                status: "SUPERSEDED",
                completedAt: new Date(),
                errorCode: "STALE_HEAD_SHA"
              }
            });
            return {
              persisted: false,
              stale: true,
              alreadyCompleted: false,
              reason: "newer_result_exists",
              reviewResult: null,
              findingsCount: 0
            };
          }

          const existingForJob = (await tx.reviewResult.findUnique({
            where: { reviewJobId: job.id }
          })) as ReviewResultRecord | null;

          if (job.status === "COMPLETED" && existingForJob) {
            const existingFindings = (await tx.reviewFinding.findMany({
              where: { reviewResultId: existingForJob.id }
            })) as ReviewFindingRecord[];
            return {
              persisted: false,
              stale: false,
              alreadyCompleted: true,
              reason: "already_completed",
              reviewResult: existingForJob,
              findingsCount: existingFindings.length
            };
          }

          const filesReviewedCount = input.review.fileStatuses.filter(
            (fs) => fs.status === "reviewed"
          ).length;
          const findingsToPersist =
            input.review.allFindings ?? input.review.findings;
          const totalFindingsCount =
            input.review.findingStats?.totalCount ?? findingsToPersist.length;
          const presentedFindingsCount =
            input.review.findingStats?.presentedCount ??
            input.review.findings.length;
          const codeStrengthScore = Math.round(input.review.codeStrength.score);
          const dimensionScores = serializeDimensionScores(input.review);
          const limitedConfidence = input.review.limitedConfidence ?? null;
          const meta = input.executionMetadata;
          const completedAt =
            meta?.completedAt !== undefined
              ? meta.completedAt
              : (input.completeJob ?? true)
                ? new Date()
                : null;
          const resultMetadata = {
            dimensionScores,
            limitedConfidence,
            reviewStatus: meta?.reviewStatus ?? "COMPLETED",
            completedAt,
            llmProvider: meta?.llmProvider ?? null,
            llmDetectorModel: meta?.llmDetectorModel ?? null,
            llmVerifierModel: meta?.llmVerifierModel ?? null,
            reviewDurationMs: meta?.reviewDurationMs ?? null,
            inputTokens: meta?.inputTokens ?? null,
            outputTokens: meta?.outputTokens ?? null,
            totalTokens: meta?.totalTokens ?? null,
            estimatedCostUsd: meta?.estimatedCostUsd ?? null
          };

          const savedResult = (await tx.reviewResult.upsert({
            where: { reviewJobId: job.id },
            create: {
              reviewJobId: job.id,
              installationId: input.installationId,
              repositoryId: input.repositoryId,
              pullRequestNumber: input.pullRequestNumber,
              headSha: input.headSha,
              riskLevel: input.review.prRisk,
              codeStrengthScore,
              summary: input.review.summary,
              aiReviewStatus: input.review.aiReviewStatus,
              aiReviewMessage: input.review.aiReviewMessage ?? null,
              filesReviewedCount,
              totalFindingsCount,
              presentedFindingsCount,
              ...resultMetadata
            },
            update: {
              headSha: input.headSha,
              riskLevel: input.review.prRisk,
              codeStrengthScore,
              summary: input.review.summary,
              aiReviewStatus: input.review.aiReviewStatus,
              aiReviewMessage: input.review.aiReviewMessage ?? null,
              filesReviewedCount,
              totalFindingsCount,
              presentedFindingsCount,
              ...resultMetadata
            }
          })) as ReviewResultRecord;

          await tx.reviewFinding.deleteMany({
            where: { reviewResultId: savedResult.id }
          });

          const findingRows = mapFindingsToRows(
            savedResult.id,
            findingsToPersist
          );
          if (findingRows.length > 0) {
            await tx.reviewFinding.createMany({
              data: findingRows
            });
          }

          if (input.completeJob ?? true) {
            await tx.reviewJob.update({
              where: { jobId: job.jobId },
              data: {
                status: "COMPLETED",
                completedAt: new Date(),
                errorCode: null
              }
            });
          }

          return {
            persisted: true,
            stale: false,
            alreadyCompleted: false,
            reviewResult: savedResult,
            findingsCount: findingRows.length
          };
        });
      } catch (error) {
        if (error instanceof DatabaseUnavailableError) {
          throw error;
        }
        const raw = error instanceof Error ? error.message : String(error);
        throw new DatabaseUnavailableError(
          `Failed to persist review result for job "${input.jobId}": ${raw}`
        );
      }
    },

    async findByReviewJobId(
      reviewJobId: string
    ): Promise<ReviewResultRecord | null> {
      if (!prisma.reviewResult) return null;
      return (await prisma.reviewResult.findUnique({
        where: { reviewJobId }
      })) as ReviewResultRecord | null;
    },

    async findWithFindingsByReviewJobId(reviewJobId: string): Promise<{
      result: ReviewResultRecord;
      findings: ReviewFindingRecord[];
    } | null> {
      if (!prisma.reviewResult || !prisma.reviewFinding) return null;
      const result = (await prisma.reviewResult.findUnique({
        where: { reviewJobId }
      })) as ReviewResultRecord | null;
      if (!result) return null;
      const findings = (await prisma.reviewFinding.findMany({
        where: { reviewResultId: result.id },
        orderBy: { createdAt: "asc" }
      })) as ReviewFindingRecord[];
      return { result, findings };
    },

    async findFindingsByResultId(
      reviewResultId: string
    ): Promise<ReviewFindingRecord[]> {
      if (!prisma.reviewFinding) return [];
      return (await prisma.reviewFinding.findMany({
        where: { reviewResultId },
        orderBy: { createdAt: "asc" }
      })) as ReviewFindingRecord[];
    },

    async listRecentForInstallations(
      installationIds: readonly number[],
      limit: number
    ): Promise<DashboardReviewResultRecord[]> {
      if (
        installationIds.length === 0 ||
        !prisma.reviewResult?.findMany
      ) {
        return [];
      }
      const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit)));
      return (await prisma.reviewResult.findMany({
        where: { installationId: { in: [...installationIds] } },
        orderBy: { createdAt: "desc" },
        take: safeLimit,
        include: {
          findings: { orderBy: { createdAt: "asc" } },
          reviewJob: {
            select: {
              repositoryOwner: true,
              repositoryName: true,
              status: true
            }
          }
        }
      })) as DashboardReviewResultRecord[];
    }
  };
}
