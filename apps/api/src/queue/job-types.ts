import { z } from "zod";
import {
  SUPPORTED_PR_ACTIONS,
  type NormalizedWebhookEvent
} from "../github/webhook-validator.js";

/**
 * Normalized PR review job payload.
 * Contains ONLY structured identifiers needed for asynchronous processing —
 * never raw webhook payloads, GitHub tokens, or private keys.
 */
export const PrReviewJobPayloadSchema = z
  .object({
    jobType: z.literal("pull_request_review"),
    deliveryId: z.string().min(1),
    event: z.literal("pull_request"),
    action: z.enum(SUPPORTED_PR_ACTIONS),
    installationId: z.number().int().positive(),
    repositoryId: z.number().int().positive(),
    repositoryOwner: z.string().min(1),
    repositoryName: z.string().min(1),
    pullRequestNumber: z.number().int().positive(),
    baseSha: z.string().min(7),
    headSha: z.string().min(7),
    receivedAt: z.string().datetime()
  })
  .strict();

export type PrReviewJobPayload = z.infer<typeof PrReviewJobPayloadSchema>;

/**
 * Normalized installation lifecycle job payload (kept separate from PR review jobs).
 */
export const InstallationLifecycleJobPayloadSchema = z
  .object({
    jobType: z.literal("installation_lifecycle"),
    deliveryId: z.string().min(1),
    event: z.enum(["installation", "installation_repositories"]),
    action: z.string().min(1),
    installationId: z.number().int().positive(),
    accountLogin: z.string().min(1).optional(),
    repositories: z
      .array(
        z.object({
          id: z.number().int().positive(),
          name: z.string().min(1),
          fullName: z.string().min(1)
        })
      )
      .optional(),
    repositoriesAdded: z
      .array(
        z.object({
          id: z.number().int().positive(),
          name: z.string().min(1),
          fullName: z.string().min(1)
        })
      )
      .optional(),
    repositoriesRemoved: z
      .array(
        z.object({
          id: z.number().int().positive(),
          name: z.string().min(1),
          fullName: z.string().min(1)
        })
      )
      .optional(),
    receivedAt: z.string().datetime()
  })
  .strict();

export type InstallationLifecycleJobPayload = z.infer<
  typeof InstallationLifecycleJobPayloadSchema
>;

export type ReviewPilotJobPayload =
  | PrReviewJobPayload
  | InstallationLifecycleJobPayload;

export interface EnqueueResult {
  enqueued: boolean;
  duplicateJob: boolean;
  queueName: string;
  jobId: string;
  jobType: ReviewPilotJobPayload["jobType"];
}

export interface ReviewJobProcessor {
  processPullRequestReview(
    payload: PrReviewJobPayload,
    context: { jobId: string; attemptsMade: number }
  ): Promise<void>;
  processInstallationLifecycle?(
    payload: InstallationLifecycleJobPayload,
    context: { jobId: string; attemptsMade: number }
  ): Promise<void>;
}

/**
 * Permanent errors must not be retried indefinitely by BullMQ.
 */
export class PermanentJobError extends Error {
  readonly code: string;

  constructor(message: string, code = "PERMANENT_JOB_ERROR") {
    super(message);
    this.name = "PermanentJobError";
    this.code = code;
  }
}

export class QueueUnavailableError extends Error {
  readonly code: "QUEUE_UNAVAILABLE" | "QUEUE_NOT_CONFIGURED";

  constructor(
    message: string,
    code: "QUEUE_UNAVAILABLE" | "QUEUE_NOT_CONFIGURED" = "QUEUE_UNAVAILABLE"
  ) {
    super(message);
    this.name = "QueueUnavailableError";
    this.code = code;
  }
}

/**
 * Build a deterministic BullMQ job ID for PR review jobs.
 * Note: BullMQ forbids ':' inside custom jobIds, so '__' is used as separator.
 * A new headSha produces a distinct job ID; repeated deliveries of the same headSha
 * map to the same job ID to prevent duplicate review jobs.
 */
export function buildPrReviewJobId(params: {
  installationId: number;
  repositoryId: number;
  pullRequestNumber: number;
  headSha: string;
}): string {
  const safeSha = params.headSha.trim().toLowerCase();
  return [
    "pr-review",
    `inst-${params.installationId}`,
    `repo-${params.repositoryId}`,
    `pr-${params.pullRequestNumber}`,
    `sha-${safeSha}`
  ].join("__");
}

/**
 * Build a deterministic BullMQ job ID for installation lifecycle events.
 */
export function buildLifecycleJobId(params: {
  event: "installation" | "installation_repositories";
  installationId: number;
  deliveryId: string;
}): string {
  const safeDelivery = params.deliveryId.replace(/[:\s]/g, "_");
  return [
    "lifecycle",
    params.event,
    `inst-${params.installationId}`,
    `deliv-${safeDelivery}`
  ].join("__");
}

export function normalizeWebhookToJobPayload(
  event: NormalizedWebhookEvent,
  now: () => string = () => new Date().toISOString()
): {
  jobId: string;
  payload: ReviewPilotJobPayload;
} {
  const receivedAt = now();

  if (event.event === "pull_request") {
    const payload = PrReviewJobPayloadSchema.parse({
      jobType: "pull_request_review",
      deliveryId: event.deliveryId,
      event: "pull_request",
      action: event.action,
      installationId: event.installationId,
      repositoryId: event.repository.id,
      repositoryOwner: event.repository.owner,
      repositoryName: event.repository.name,
      pullRequestNumber: event.pullRequest.number,
      baseSha: event.pullRequest.baseSha,
      headSha: event.pullRequest.headSha,
      receivedAt
    });

    return {
      jobId: buildPrReviewJobId({
        installationId: payload.installationId,
        repositoryId: payload.repositoryId,
        pullRequestNumber: payload.pullRequestNumber,
        headSha: payload.headSha
      }),
      payload
    };
  }

  if (event.event === "installation") {
    const payload = InstallationLifecycleJobPayloadSchema.parse({
      jobType: "installation_lifecycle",
      deliveryId: event.deliveryId,
      event: "installation",
      action: event.action,
      installationId: event.installationId,
      accountLogin: event.account.login,
      repositories: event.repositories,
      receivedAt
    });

    return {
      jobId: buildLifecycleJobId({
        event: "installation",
        installationId: payload.installationId,
        deliveryId: payload.deliveryId
      }),
      payload
    };
  }

  const payload = InstallationLifecycleJobPayloadSchema.parse({
    jobType: "installation_lifecycle",
    deliveryId: event.deliveryId,
    event: "installation_repositories",
    action: event.action,
    installationId: event.installationId,
    repositoriesAdded: event.repositoriesAdded,
    repositoriesRemoved: event.repositoriesRemoved,
    receivedAt
  });

  return {
    jobId: buildLifecycleJobId({
      event: "installation_repositories",
      installationId: payload.installationId,
      deliveryId: payload.deliveryId
    }),
    payload
  };
}
