import type { PrismaClientLike } from "./client.js";
import {
  assertValidJobTransition,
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
        orderBy: { createdAt: "desc" }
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
