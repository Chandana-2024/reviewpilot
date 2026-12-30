import type { PrismaClientLike } from "./client.js";
import {
  isReviewJobNewerThan,
  LATEST_REVIEW_JOB_ORDER_BY,
  type PrCommentKind,
  type PrCommentStatus,
  type PullRequestCommentRecord,
  type ReviewJobRecord,
  type ReviewResultRecord
} from "./types.js";

export interface AcquirePublicationLeaseParams {
  reviewResultId: string;
  jobId: string;
  installationId: number;
  repositoryId: number;
  pullRequestNumber: number;
  headSha: string;
  lockOwner: string;
  leaseDurationMs: number;
  now?: Date | undefined;
}

export interface AcquirePublicationLeaseResult {
  acquired: boolean;
  reason:
    | "acquired"
    | "not_found"
    | "already_published"
    | "lease_held"
    | "stale_head_sha";
  reviewResult: ReviewResultRecord | null;
}

export interface UpsertPullRequestCommentInput {
  installationId: number;
  repositoryId: number;
  pullRequestNumber: number;
  kind: PrCommentKind;
  commentKey: string;
  findingKey?: string | null | undefined;
  headSha: string;
  filePath?: string | null | undefined;
  lineNumber?: number | null | undefined;
  githubCommentId?: string | null | undefined;
  githubReviewId?: string | null | undefined;
  bodyHash: string;
  status?: PrCommentStatus | undefined;
  reviewResultId?: string | null | undefined;
}

export interface PrCommentRepository {
  acquirePublicationLease(
    params: AcquirePublicationLeaseParams
  ): Promise<AcquirePublicationLeaseResult>;
  markPublicationCompleted(params: {
    reviewResultId: string;
    lockOwner: string;
    now?: Date | undefined;
  }): Promise<boolean>;
  markPublicationFailed(params: {
    reviewResultId: string;
    lockOwner: string;
    errorCode: string;
    now?: Date | undefined;
  }): Promise<boolean>;
  listByPullRequest(
    repositoryId: number,
    pullRequestNumber: number
  ): Promise<PullRequestCommentRecord[]>;
  upsertComment(
    input: UpsertPullRequestCommentInput
  ): Promise<PullRequestCommentRecord>;
  markCommentStatus(params: {
    repositoryId: number;
    pullRequestNumber: number;
    kind: PrCommentKind;
    commentKey: string;
    status: PrCommentStatus;
    headSha: string;
    bodyHash?: string | undefined;
    reviewResultId?: string | null | undefined;
  }): Promise<PullRequestCommentRecord | null>;
}

export function createPrCommentRepository(
  prisma: PrismaClientLike
): PrCommentRepository {
  return {
    async acquirePublicationLease(
      params: AcquirePublicationLeaseParams
    ): Promise<AcquirePublicationLeaseResult> {
      const now = params.now ?? new Date();
      const leaseExpiresAt = new Date(
        now.getTime() + Math.max(1000, params.leaseDurationMs)
      );

      return prisma.$transaction(async (tx) => {
        if (!tx.reviewResult) {
          throw new Error("PrismaClientLike is missing reviewResult delegate.");
        }

        const existingResult = (await tx.reviewResult.findUnique({
          where: { id: params.reviewResultId }
        })) as ReviewResultRecord | null;

        if (!existingResult) {
          return {
            acquired: false,
            reason: "not_found",
            reviewResult: null
          };
        }

        if (existingResult.publicationStatus === "PUBLISHED") {
          return {
            acquired: false,
            reason: "already_published",
            reviewResult: existingResult
          };
        }

        const currentJob = (await tx.reviewJob.findUnique({
          where: { jobId: params.jobId }
        })) as ReviewJobRecord | null;

        if (!currentJob || currentJob.status === "SUPERSEDED") {
          return {
            acquired: false,
            reason: "stale_head_sha",
            reviewResult: existingResult
          };
        }

        const latestJob = (await tx.reviewJob.findFirst({
          where: {
            installationId: params.installationId,
            repositoryId: params.repositoryId,
            pullRequestNumber: params.pullRequestNumber
          },
          orderBy: LATEST_REVIEW_JOB_ORDER_BY
        })) as ReviewJobRecord | null;

        const normalizedSha = params.headSha.trim().toLowerCase();
        if (
          latestJob &&
          latestJob.jobId !== currentJob.jobId &&
          latestJob.status !== "SUPERSEDED" &&
          latestJob.headSha.trim().toLowerCase() !== normalizedSha &&
          isReviewJobNewerThan(latestJob, currentJob)
        ) {
          return {
            acquired: false,
            reason: "stale_head_sha",
            reviewResult: existingResult
          };
        }

        if (
          existingResult.publicationStatus === "PUBLISHING" &&
          existingResult.publicationLeaseExpiresAt &&
          existingResult.publicationLeaseExpiresAt.getTime() > now.getTime() &&
          existingResult.publicationLockOwner !== params.lockOwner
        ) {
          return {
            acquired: false,
            reason: "lease_held",
            reviewResult: existingResult
          };
        }

        if (typeof tx.reviewResult.updateMany === "function") {
          const res = await tx.reviewResult.updateMany({
            where: {
              id: params.reviewResultId,
              OR: [
                { publicationStatus: { in: ["PENDING", "FAILED"] } },
                {
                  publicationStatus: "PUBLISHING",
                  publicationLeaseExpiresAt: null
                },
                {
                  publicationStatus: "PUBLISHING",
                  publicationLeaseExpiresAt: { lte: now }
                },
                {
                  publicationStatus: "PUBLISHING",
                  publicationLockOwner: params.lockOwner
                }
              ]
            },
            data: {
              publicationStatus: "PUBLISHING",
              publicationLockOwner: params.lockOwner,
              publicationLeaseExpiresAt: leaseExpiresAt,
              publicationAttempts: { increment: 1 },
              publicationErrorCode: null
            }
          });

          if (res.count === 0) {
            const latest = (await tx.reviewResult.findUnique({
              where: { id: params.reviewResultId }
            })) as ReviewResultRecord | null;
            return {
              acquired: false,
              reason:
                latest?.publicationStatus === "PUBLISHED"
                  ? "already_published"
                  : "lease_held",
              reviewResult: latest
            };
          }

          const updated = (await tx.reviewResult.findUnique({
            where: { id: params.reviewResultId }
          })) as ReviewResultRecord | null;
          return {
            acquired: true,
            reason: "acquired",
            reviewResult: updated
          };
        }

        const updated = (await tx.reviewResult.update?.({
          where: { id: params.reviewResultId },
          data: {
            publicationStatus: "PUBLISHING",
            publicationLockOwner: params.lockOwner,
            publicationLeaseExpiresAt: leaseExpiresAt,
            publicationAttempts: (existingResult.publicationAttempts ?? 0) + 1,
            publicationErrorCode: null
          }
        })) as ReviewResultRecord | undefined;

        return {
          acquired: true,
          reason: "acquired",
          reviewResult: updated ?? existingResult
        };
      });
    },

    async markPublicationCompleted(params: {
      reviewResultId: string;
      lockOwner: string;
      now?: Date | undefined;
    }): Promise<boolean> {
      const now = params.now ?? new Date();
      if (prisma.reviewResult?.updateMany) {
        const res = await prisma.reviewResult.updateMany({
          where: {
            id: params.reviewResultId,
            publicationStatus: "PUBLISHING",
            publicationLockOwner: params.lockOwner
          },
          data: {
            publicationStatus: "PUBLISHED",
            publishedAt: now,
            publicationLockOwner: null,
            publicationLeaseExpiresAt: null,
            publicationErrorCode: null
          }
        });
        return res.count > 0;
      }

      if (prisma.reviewResult?.update) {
        await prisma.reviewResult.update({
          where: { id: params.reviewResultId },
          data: {
            publicationStatus: "PUBLISHED",
            publishedAt: now,
            publicationLockOwner: null,
            publicationLeaseExpiresAt: null,
            publicationErrorCode: null
          }
        });
        return true;
      }
      return false;
    },

    async markPublicationFailed(params: {
      reviewResultId: string;
      lockOwner: string;
      errorCode: string;
    }): Promise<boolean> {
      const safeCode = params.errorCode.slice(0, 100);
      if (prisma.reviewResult?.updateMany) {
        const res = await prisma.reviewResult.updateMany({
          where: {
            id: params.reviewResultId,
            publicationStatus: "PUBLISHING",
            publicationLockOwner: params.lockOwner
          },
          data: {
            publicationStatus: "FAILED",
            publicationLockOwner: null,
            publicationLeaseExpiresAt: null,
            publicationErrorCode: safeCode
          }
        });
        return res.count > 0;
      }

      if (prisma.reviewResult?.update) {
        await prisma.reviewResult.update({
          where: { id: params.reviewResultId },
          data: {
            publicationStatus: "FAILED",
            publicationLockOwner: null,
            publicationLeaseExpiresAt: null,
            publicationErrorCode: safeCode
          }
        });
        return true;
      }
      return false;
    },

    async listByPullRequest(
      repositoryId: number,
      pullRequestNumber: number
    ): Promise<PullRequestCommentRecord[]> {
      if (!prisma.pullRequestComment) return [];
      return (await prisma.pullRequestComment.findMany({
        where: {
          repositoryId,
          pullRequestNumber
        },
        orderBy: { createdAt: "asc" }
      })) as PullRequestCommentRecord[];
    },

    async upsertComment(
      input: UpsertPullRequestCommentInput
    ): Promise<PullRequestCommentRecord> {
      if (!prisma.pullRequestComment) {
        throw new Error(
          "PrismaClientLike is missing pullRequestComment delegate."
        );
      }

      return (await prisma.pullRequestComment.upsert({
        where: {
          repositoryId_pullRequestNumber_kind_commentKey: {
            repositoryId: input.repositoryId,
            pullRequestNumber: input.pullRequestNumber,
            kind: input.kind,
            commentKey: input.commentKey
          }
        },
        create: {
          installationId: input.installationId,
          repositoryId: input.repositoryId,
          pullRequestNumber: input.pullRequestNumber,
          kind: input.kind,
          commentKey: input.commentKey,
          findingKey: input.findingKey ?? null,
          headSha: input.headSha,
          filePath: input.filePath ?? null,
          lineNumber: input.lineNumber ?? null,
          githubCommentId: input.githubCommentId ?? null,
          githubReviewId: input.githubReviewId ?? null,
          bodyHash: input.bodyHash,
          status: input.status ?? "ACTIVE",
          reviewResultId: input.reviewResultId ?? null
        },
        update: {
          findingKey: input.findingKey ?? null,
          headSha: input.headSha,
          filePath: input.filePath ?? null,
          lineNumber: input.lineNumber ?? null,
          ...(input.githubCommentId !== undefined
            ? { githubCommentId: input.githubCommentId }
            : {}),
          ...(input.githubReviewId !== undefined
            ? { githubReviewId: input.githubReviewId }
            : {}),
          bodyHash: input.bodyHash,
          status: input.status ?? "ACTIVE",
          reviewResultId: input.reviewResultId ?? null
        }
      })) as PullRequestCommentRecord;
    },

    async markCommentStatus(params: {
      repositoryId: number;
      pullRequestNumber: number;
      kind: PrCommentKind;
      commentKey: string;
      status: PrCommentStatus;
      headSha: string;
      bodyHash?: string | undefined;
      reviewResultId?: string | null | undefined;
    }): Promise<PullRequestCommentRecord | null> {
      if (!prisma.pullRequestComment) return null;
      const existing = (await prisma.pullRequestComment.findUnique({
        where: {
          repositoryId_pullRequestNumber_kind_commentKey: {
            repositoryId: params.repositoryId,
            pullRequestNumber: params.pullRequestNumber,
            kind: params.kind,
            commentKey: params.commentKey
          }
        }
      })) as PullRequestCommentRecord | null;

      if (!existing) return null;

      return (await prisma.pullRequestComment.update({
        where: {
          repositoryId_pullRequestNumber_kind_commentKey: {
            repositoryId: params.repositoryId,
            pullRequestNumber: params.pullRequestNumber,
            kind: params.kind,
            commentKey: params.commentKey
          }
        },
        data: {
          status: params.status,
          headSha: params.headSha,
          ...(params.bodyHash !== undefined
            ? { bodyHash: params.bodyHash }
            : {}),
          ...(params.reviewResultId !== undefined
            ? { reviewResultId: params.reviewResultId }
            : {})
        }
      })) as PullRequestCommentRecord;
    }
  };
}
