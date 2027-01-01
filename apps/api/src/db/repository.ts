import type { NormalizedWebhookEvent } from "../github/webhook-validator.js";
import { normalizeWebhookToJobPayload } from "../queue/job-types.js";
import {
  closeDatabaseConnection,
  verifyDatabaseConnection,
  type PrismaClientLike
} from "./client.js";
import {
  createFindingFeedbackRepository,
  type FindingFeedbackRepository
} from "./finding-feedback-repository.js";
import {
  createInstallationRepository,
  type InstallationRepository
} from "./installation-repository.js";
import {
  createOutboxRepository,
  type OutboxRepository
} from "./outbox-repository.js";
import {
  createPrCommentRepository,
  type PrCommentRepository
} from "./pr-comment-repository.js";
import {
  createRepositorySettingsRepository,
  type RepositorySettingsRepository
} from "./repository-settings-repository.js";
import {
  createReviewJobRepository,
  type ReviewJobRepository
} from "./review-job-repository.js";
import {
  createReviewResultRepository,
  type ReviewResultRepository
} from "./review-result-repository.js";
import {
  createReviewUsageRepository,
  type ReviewUsageRepository
} from "./review-usage-repository.js";
import {
  DatabaseUnavailableError,
  isReviewJobNewerThan,
  type InstallationStatus,
  type OutboxEventRecord,
  type ReviewJobStatus
} from "./types.js";
import {
  createWebhookDeliveryRepository,
  type WebhookDeliveryRepository
} from "./webhook-repository.js";

export interface RecordWebhookResult {
  duplicateDelivery: boolean;
  duplicateJob: boolean;
  deliveryId: string;
  jobId: string | null;
  outboxEventId: string | null;
  reviewJobStatus: ReviewJobStatus | null;
}

export interface PersistenceUnit {
  readonly installations: InstallationRepository;
  readonly webhookDeliveries: WebhookDeliveryRepository;
  readonly reviewJobs: ReviewJobRepository;
  readonly reviewResults: ReviewResultRepository;
  readonly findingFeedback: FindingFeedbackRepository;
  readonly repositorySettings: RepositorySettingsRepository;
  readonly reviewUsage: ReviewUsageRepository;
  readonly prComments: PrCommentRepository;
  readonly outbox: OutboxRepository;
  recordWebhookDeliveryWithOutbox(
    event: NormalizedWebhookEvent
  ): Promise<RecordWebhookResult>;
  listPendingOutboxEvents(limit?: number): Promise<OutboxEventRecord[]>;
  verifyReady(): Promise<void>;
  close(): Promise<void>;
}

function mapInstallationActionToStatus(
  action: "created" | "deleted" | "suspend" | "unsuspend" | "new_permissions_accepted"
): InstallationStatus {
  if (action === "deleted") return "DELETED";
  if (action === "suspend") return "SUSPENDED";
  return "ACTIVE";
}

/**
 * Create the Stage 3 PostgreSQL persistence unit implementing the Transactional Outbox pattern.
 * Ensures WebhookDelivery, ReviewJob/Installation, and OutboxEvent commit atomically
 * without assuming PostgreSQL and Redis share a single distributed transaction.
 */
export function createPersistenceUnit(
  prisma: PrismaClientLike
): PersistenceUnit {
  const installations = createInstallationRepository(prisma);
  const webhookDeliveries = createWebhookDeliveryRepository(prisma);
  const reviewJobs = createReviewJobRepository(prisma);
  const reviewResults = createReviewResultRepository(prisma);
  const findingFeedback = createFindingFeedbackRepository(prisma);
  const repositorySettings = createRepositorySettingsRepository(prisma);
  const reviewUsage = createReviewUsageRepository(prisma);
  const prComments = createPrCommentRepository(prisma);
  const outbox = createOutboxRepository(prisma);

  return {
    installations,
    webhookDeliveries,
    reviewJobs,
    reviewResults,
    findingFeedback,
    repositorySettings,
    reviewUsage,
    prComments,
    outbox,

    async recordWebhookDeliveryWithOutbox(
      event: NormalizedWebhookEvent
    ): Promise<RecordWebhookResult> {
      try {
        return await prisma.$transaction(async (tx) => {
          const txInst = createInstallationRepository(tx);
          const txWebhooks = createWebhookDeliveryRepository(tx);
          const txJobs = createReviewJobRepository(tx);
          const txOutbox = createOutboxRepository(tx);

          const existingInst = await txInst.findByInstallationId(
            event.installationId
          );

          const repoId =
            event.event === "pull_request" ? event.repository.id : null;
          const prNumber =
            event.event === "pull_request" ? event.pullRequest.number : null;
          const headSha =
            event.event === "pull_request" ? event.pullRequest.headSha : null;

          const deliveryInsert = await txWebhooks.createIfNotExists({
            deliveryId: event.deliveryId,
            event: event.event,
            action: event.action,
            installationId: event.installationId,
            repositoryId: repoId,
            pullRequestNumber: prNumber,
            headSha,
            status: "RECEIVED",
            installationRefId: existingInst?.id ?? null
          });

          if (!deliveryInsert.created) {
            return {
              duplicateDelivery: true,
              duplicateJob: false,
              deliveryId: event.deliveryId,
              jobId: null,
              outboxEventId: null,
              reviewJobStatus: null
            };
          }

          const { jobId, payload } = normalizeWebhookToJobPayload(event);

          if (event.event === "installation") {
            await txInst.upsert({
              installationId: event.installationId,
              accountLogin: event.account.login,
              accountType: event.account.type,
              status: mapInstallationActionToStatus(event.action)
            });

            const outboxEvent = await txOutbox.create({
              eventType: "INSTALLATION_LIFECYCLE_REQUESTED",
              aggregateId: String(event.installationId),
              payload
            });

            await txWebhooks.markProcessed(event.deliveryId);

            return {
              duplicateDelivery: false,
              duplicateJob: false,
              deliveryId: event.deliveryId,
              jobId,
              outboxEventId: outboxEvent.id,
              reviewJobStatus: null
            };
          }

          if (event.event === "installation_repositories") {
            const outboxEvent = await txOutbox.create({
              eventType: "INSTALLATION_LIFECYCLE_REQUESTED",
              aggregateId: String(event.installationId),
              payload
            });

            await txWebhooks.markProcessed(event.deliveryId);

            return {
              duplicateDelivery: false,
              duplicateJob: false,
              deliveryId: event.deliveryId,
              jobId,
              outboxEventId: outboxEvent.id,
              reviewJobStatus: null
            };
          }

          // pull_request event
          const existingJob = await txJobs.findByJobId(jobId);

          if (existingJob) {
            if (existingJob.status === "FAILED") {
              const latestJob = await txJobs.findLatestForPullRequest(
                event.installationId,
                event.repository.id,
                event.pullRequest.number
              );
              const isStaleComparedToLatest =
                latestJob !== null &&
                latestJob.jobId !== jobId &&
                isReviewJobNewerThan(latestJob, existingJob);

              if (isStaleComparedToLatest) {
                const superseded = await txJobs.transitionStatus(
                  jobId,
                  "SUPERSEDED"
                );
                await txWebhooks.markProcessed(event.deliveryId);
                return {
                  duplicateDelivery: false,
                  duplicateJob: true,
                  deliveryId: event.deliveryId,
                  jobId,
                  outboxEventId: null,
                  reviewJobStatus: superseded.status
                };
              }

              const retried = await txJobs.retryJob(jobId);
              const outboxEvent = await txOutbox.create({
                eventType: "PR_REVIEW_REQUESTED",
                aggregateId: jobId,
                payload,
                reviewJobId: retried.id
              });

              await txWebhooks.markProcessed(event.deliveryId);

              return {
                duplicateDelivery: false,
                duplicateJob: false,
                deliveryId: event.deliveryId,
                jobId,
                outboxEventId: outboxEvent.id,
                reviewJobStatus: retried.status
              };
            }

            await txWebhooks.markProcessed(event.deliveryId);

            return {
              duplicateDelivery: false,
              duplicateJob: true,
              deliveryId: event.deliveryId,
              jobId,
              outboxEventId: null,
              reviewJobStatus: existingJob.status
            };
          }

          // New headSha for this PR: supersede older unstarted jobs for the same PR.
          await txJobs.supersedeOlderJobs({
            installationId: event.installationId,
            repositoryId: event.repository.id,
            pullRequestNumber: event.pullRequest.number,
            currentJobId: jobId
          });

          const createdJob = await txJobs.create({
            jobId,
            installationId: event.installationId,
            repositoryId: event.repository.id,
            repositoryOwner: event.repository.owner,
            repositoryName: event.repository.name,
            pullRequestNumber: event.pullRequest.number,
            baseSha: event.pullRequest.baseSha,
            headSha: event.pullRequest.headSha,
            status: "PENDING",
            installationRefId: existingInst?.id ?? null
          });

          const outboxEvent = await txOutbox.create({
            eventType: "PR_REVIEW_REQUESTED",
            aggregateId: jobId,
            payload,
            reviewJobId: createdJob.id
          });

          await txWebhooks.markProcessed(event.deliveryId);

          return {
            duplicateDelivery: false,
            duplicateJob: false,
            deliveryId: event.deliveryId,
            jobId,
            outboxEventId: outboxEvent.id,
            reviewJobStatus: createdJob.status
          };
        });
      } catch (error) {
        if (error instanceof DatabaseUnavailableError) {
          throw error;
        }
        const raw = error instanceof Error ? error.message : String(error);
        throw new DatabaseUnavailableError(
          `Database persistence failed for delivery "${event.deliveryId}": ${raw}`
        );
      }
    },

    async listPendingOutboxEvents(limit = 50): Promise<OutboxEventRecord[]> {
      return outbox.findPending(limit);
    },

    async verifyReady(): Promise<void> {
      await verifyDatabaseConnection(prisma);
    },

    async close(): Promise<void> {
      await closeDatabaseConnection(prisma);
    }
  };
}
