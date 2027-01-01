import type { PrismaClientLike } from "./client.js";
import {
  DatabaseUnavailableError,
  DuplicateFeedbackError,
  isUniqueConstraintError,
  mapVerdictToFeedbackState,
  type FindingFeedbackRecord,
  type FindingFeedbackStateDb,
  type FindingFeedbackVerdict,
  type ReviewFindingRecord,
  type ReviewResultRecord
} from "./types.js";

export interface SubmitFeedbackInput {
  findingId: string;
  installationId: number;
  repositoryId: number;
  pullRequestNumber: number;
  githubUserId: string;
  githubLogin: string;
  verdict: FindingFeedbackVerdict;
  explanation?: string | null | undefined;
}

export interface SubmitFeedbackResult {
  feedback: FindingFeedbackRecord;
  feedbackState: FindingFeedbackStateDb;
}

export interface FindingWithReviewContext {
  finding: ReviewFindingRecord;
  reviewResult: Pick<
    ReviewResultRecord,
    "id" | "installationId" | "repositoryId" | "pullRequestNumber"
  >;
}

export interface FindingFeedbackRepository {
  findFindingWithContext(findingId: string): Promise<FindingWithReviewContext | null>;
  submitFeedback(input: SubmitFeedbackInput): Promise<SubmitFeedbackResult>;
  listByFindingId(findingId: string): Promise<FindingFeedbackRecord[]>;
}

export function createFindingFeedbackRepository(
  prisma: PrismaClientLike
): FindingFeedbackRepository {
  return {
    async findFindingWithContext(
      findingId: string
    ): Promise<FindingWithReviewContext | null> {
      if (!prisma.reviewFinding?.findUnique || !prisma.reviewResult) {
        return null;
      }
      const finding = (await prisma.reviewFinding.findUnique({
        where: { id: findingId }
      })) as ReviewFindingRecord | null;
      if (!finding) return null;

      const reviewResult = (await prisma.reviewResult.findUnique({
        where: { id: finding.reviewResultId }
      })) as ReviewResultRecord | null;
      if (!reviewResult) return null;

      return {
        finding,
        reviewResult: {
          id: reviewResult.id,
          installationId: reviewResult.installationId,
          repositoryId: reviewResult.repositoryId,
          pullRequestNumber: reviewResult.pullRequestNumber
        }
      };
    },

    async submitFeedback(
      input: SubmitFeedbackInput
    ): Promise<SubmitFeedbackResult> {
      const nextState = mapVerdictToFeedbackState(input.verdict);
      try {
        return await prisma.$transaction(async (tx) => {
          if (!tx.findingFeedback || !tx.reviewFinding?.update) {
            throw new Error(
              "PrismaClientLike is missing findingFeedback/reviewFinding.update delegates."
            );
          }

          const existing = await tx.findingFeedback.findUnique({
            where: {
              reviewFindingId_githubUserId: {
                reviewFindingId: input.findingId,
                githubUserId: input.githubUserId
              }
            }
          });
          if (existing) {
            throw new DuplicateFeedbackError();
          }

          const feedback = (await tx.findingFeedback.create({
            data: {
              reviewFindingId: input.findingId,
              installationId: input.installationId,
              repositoryId: input.repositoryId,
              pullRequestNumber: input.pullRequestNumber,
              githubUserId: input.githubUserId,
              githubLogin: input.githubLogin,
              verdict: input.verdict,
              explanation: input.explanation?.trim() || null
            }
          })) as FindingFeedbackRecord;

          await tx.reviewFinding.update({
            where: { id: input.findingId },
            data: { feedbackState: nextState }
          });

          return { feedback, feedbackState: nextState };
        });
      } catch (error) {
        if (error instanceof DuplicateFeedbackError) {
          throw error;
        }
        if (isUniqueConstraintError(error)) {
          throw new DuplicateFeedbackError();
        }
        const raw = error instanceof Error ? error.message : String(error);
        throw new DatabaseUnavailableError(
          `Failed to persist finding feedback: ${raw}`
        );
      }
    },

    async listByFindingId(findingId: string): Promise<FindingFeedbackRecord[]> {
      if (!prisma.findingFeedback) return [];
      return (await prisma.findingFeedback.findMany({
        where: { reviewFindingId: findingId },
        orderBy: { createdAt: "desc" }
      })) as FindingFeedbackRecord[];
    }
  };
}
