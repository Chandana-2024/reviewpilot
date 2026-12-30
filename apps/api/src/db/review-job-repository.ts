import type { PrismaClientLike } from "./client.js";
import {
  assertValidJobTransition,
  isReviewJobNewerThan,
  LATEST_REVIEW_JOB_ORDER_BY,
  type ReviewJobRecord,
  type ReviewJobStatus
} from "./types.js";

export interface CreateReviewJobInput {
  jobId: string;
  installationId: number;
  repositoryId: number;
  repositoryOwner: string;
  repositoryName: string;
  pullRequestNumber: number;
  baseSha: string;
  headSha: string;
  status?: ReviewJobStatus | undefined;
  installationRefId?: string | null | undefined;
}

export interface ClaimReviewJobResult {
  claimed: boolean;
  reason:
    | "claimed"
    | "not_found"
    | "already_completed"
    | "superseded"
    | "stale_head_sha";
  job: ReviewJobRecord | null;
}

export interface ReviewJobRepository {
  create(input: CreateReviewJobInput): Promise<ReviewJobRecord>;
  findByJobId(jobId: string): Promise<ReviewJobRecord | null>;
  findLatestForPullRequest(
    installationId: number,
    repositoryId: number,
    pullRequestNumber: number
  ): Promise<ReviewJobRecord | null>;
  transitionStatus(
    jobId: string,
    nextStatus: ReviewJobStatus,
    details?: { errorCode?: string | null; incrementAttempts?: boolean }
  ): Promise<ReviewJobRecord>;
  retryJob(jobId: string): Promise<ReviewJobRecord>;
  markQueuedIfPending(jobId: string): Promise<boolean>;
  claimForProcessing(params: {
    jobId: string;
    expectedHeadSha: string;
  }): Promise<ClaimReviewJobResult>;
  markSupersededIfNotCompleted(
    jobId: string,
    errorCode?: string
  ): Promise<boolean>;
  markFailedIfNotCompleted(jobId: string, errorCode: string): Promise<boolean>;
  supersedeOlderJobs(params: {
    installationId: number;
    repositoryId: number;
    pullRequestNumber: number;
    currentJobId: string;
  }): Promise<number>;
}

export function createReviewJobRepository(
  prisma: PrismaClientLike
): ReviewJobRepository {
  return {
    async create(input: CreateReviewJobInput): Promise<ReviewJobRecord> {
      return (await prisma.reviewJob.create({
        data: {
          jobId: input.jobId,
          installationId: input.installationId,
          repositoryId: input.repositoryId,
          repositoryOwner: input.repositoryOwner,
          repositoryName: input.repositoryName,
          pullRequestNumber: input.pullRequestNumber,
          baseSha: input.baseSha,
          headSha: input.headSha,
          status: input.status ?? "RECEIVED",
          attempts: 0,
          installationRefId: input.installationRefId ?? null
        }
      })) as ReviewJobRecord;
    },

    async findByJobId(jobId: string): Promise<ReviewJobRecord | null> {
      return (await prisma.reviewJob.findUnique({
        where: { jobId }
      })) as ReviewJobRecord | null;
    },

    async findLatestForPullRequest(
      installationId: number,
      repositoryId: number,
      pullRequestNumber: number
    ): Promise<ReviewJobRecord | null> {
      return (await prisma.reviewJob.findFirst({
        where: {
          installationId,
          repositoryId,
          pullRequestNumber
        },
        orderBy: LATEST_REVIEW_JOB_ORDER_BY
      })) as ReviewJobRecord | null;
    },

    async transitionStatus(
      jobId: string,
      nextStatus: ReviewJobStatus,
      details?: { errorCode?: string | null; incrementAttempts?: boolean }
    ): Promise<ReviewJobRecord> {
      const existing = await this.findByJobId(jobId);
      if (!existing) {
        throw new Error(`ReviewJob "${jobId}" not found.`);
      }

      assertValidJobTransition(existing.status, nextStatus);

      const now = new Date();
      return (await prisma.reviewJob.update({
        where: { jobId },
        data: {
          status: nextStatus,
          ...(details?.incrementAttempts
            ? { attempts: existing.attempts + 1 }
            : {}),
          ...(nextStatus === "PROCESSING" && !existing.startedAt
            ? { startedAt: now }
            : {}),
          ...(nextStatus === "COMPLETED" ||
          nextStatus === "FAILED" ||
          nextStatus === "SUPERSEDED"
            ? { completedAt: now }
            : {}),
          ...(nextStatus === "PENDING" || nextStatus === "QUEUED"
            ? { completedAt: null, errorCode: null }
            : {}),
          ...(details?.errorCode !== undefined
            ? { errorCode: details.errorCode }
            : {})
        }
      })) as ReviewJobRecord;
    },

    async retryJob(jobId: string): Promise<ReviewJobRecord> {
      return this.transitionStatus(jobId, "PENDING", {
        incrementAttempts: true,
        errorCode: null
      });
    },

    async markQueuedIfPending(jobId: string): Promise<boolean> {
      return prisma.$transaction(async (tx) => {
        const existing = (await tx.reviewJob.findUnique({
          where: { jobId }
        })) as ReviewJobRecord | null;

        if (!existing) {
          return false;
        }
        if (existing.status !== "RECEIVED" && existing.status !== "PENDING") {
          return false;
        }

        await tx.reviewJob.update({
          where: { jobId },
          data: {
            status: "QUEUED",
            completedAt: null,
            errorCode: null
          }
        });
        return true;
      });
    },

    async claimForProcessing(params: {
      jobId: string;
      expectedHeadSha: string;
    }): Promise<ClaimReviewJobResult> {
      return prisma.$transaction(async (tx) => {
        const existing = (await tx.reviewJob.findUnique({
          where: { jobId: params.jobId }
        })) as ReviewJobRecord | null;

        if (!existing) {
          return { claimed: false, reason: "not_found", job: null };
        }
        if (existing.status === "COMPLETED") {
          return { claimed: false, reason: "already_completed", job: existing };
        }
        if (existing.status === "SUPERSEDED") {
          return { claimed: false, reason: "superseded", job: existing };
        }
        if (
          existing.headSha.trim().toLowerCase() !==
          params.expectedHeadSha.trim().toLowerCase()
        ) {
          const updated = (await tx.reviewJob.update({
            where: { jobId: params.jobId },
            data: {
              status: "SUPERSEDED",
              completedAt: new Date(),
              errorCode: "STALE_HEAD_SHA"
            }
          })) as ReviewJobRecord;
          return { claimed: false, reason: "stale_head_sha", job: updated };
        }

        const latestForPr = (await tx.reviewJob.findFirst({
          where: {
            installationId: existing.installationId,
            repositoryId: existing.repositoryId,
            pullRequestNumber: existing.pullRequestNumber
          },
          orderBy: LATEST_REVIEW_JOB_ORDER_BY
        })) as ReviewJobRecord | null;

        const isNewerRevisionExists =
          latestForPr !== null &&
          latestForPr.jobId !== existing.jobId &&
          latestForPr.status !== "SUPERSEDED" &&
          latestForPr.headSha.trim().toLowerCase() !==
            params.expectedHeadSha.trim().toLowerCase() &&
          isReviewJobNewerThan(latestForPr, existing);

        if (isNewerRevisionExists) {
          const updated = (await tx.reviewJob.update({
            where: { jobId: params.jobId },
            data: {
              status: "SUPERSEDED",
              completedAt: new Date(),
              errorCode: "STALE_HEAD_SHA"
            }
          })) as ReviewJobRecord;
          return { claimed: false, reason: "stale_head_sha", job: updated };
        }

        const now = new Date();
        const updated = (await tx.reviewJob.update({
          where: { jobId: params.jobId },
          data: {
            status: "PROCESSING",
            startedAt: existing.startedAt ?? now,
            completedAt: null,
            errorCode: null,
            attempts: existing.attempts + 1
          }
        })) as ReviewJobRecord;

        return { claimed: true, reason: "claimed", job: updated };
      });
    },

    async markSupersededIfNotCompleted(
      jobId: string,
      errorCode = "STALE_HEAD_SHA"
    ): Promise<boolean> {
      return prisma.$transaction(async (tx) => {
        const existing = (await tx.reviewJob.findUnique({
          where: { jobId }
        })) as ReviewJobRecord | null;
        if (
          !existing ||
          existing.status === "COMPLETED" ||
          existing.status === "SUPERSEDED"
        ) {
          return false;
        }
        await tx.reviewJob.update({
          where: { jobId },
          data: {
            status: "SUPERSEDED",
            completedAt: new Date(),
            errorCode
          }
        });
        return true;
      });
    },

    async markFailedIfNotCompleted(
      jobId: string,
      errorCode: string
    ): Promise<boolean> {
      return prisma.$transaction(async (tx) => {
        const existing = (await tx.reviewJob.findUnique({
          where: { jobId }
        })) as ReviewJobRecord | null;
        if (
          !existing ||
          existing.status === "COMPLETED" ||
          existing.status === "SUPERSEDED"
        ) {
          return false;
        }
        await tx.reviewJob.update({
          where: { jobId },
          data: {
            status: "FAILED",
            completedAt: new Date(),
            errorCode: errorCode.slice(0, 100)
          }
        });
        return true;
      });
    },

    async supersedeOlderJobs(params: {
      installationId: number;
      repositoryId: number;
      pullRequestNumber: number;
      currentJobId: string;
    }): Promise<number> {
      const res = await prisma.reviewJob.updateMany({
        where: {
          installationId: params.installationId,
          repositoryId: params.repositoryId,
          pullRequestNumber: params.pullRequestNumber,
          jobId: { not: params.currentJobId },
          status: { in: ["RECEIVED", "PENDING", "QUEUED"] }
        },
        data: {
          status: "SUPERSEDED",
          completedAt: new Date()
        }
      });
      return res.count;
    }
  };
}
