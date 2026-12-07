import { redactDatabaseUrl } from "./db-config.js";

export type InstallationStatus = "ACTIVE" | "SUSPENDED" | "DELETED";
export type WebhookDeliveryStatus =
  | "RECEIVED"
  | "PROCESSED"
  | "IGNORED"
  | "FAILED";
export type ReviewJobStatus =
  | "RECEIVED"
  | "PENDING"
  | "QUEUED"
  | "PROCESSING"
  | "COMPLETED"
  | "FAILED"
  | "SUPERSEDED";
export type OutboxEventStatus = "PENDING" | "DISPATCHED" | "FAILED";

export interface InstallationRecord {
  id: string;
  installationId: number;
  accountLogin: string;
  accountType: string;
  status: InstallationStatus;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

export interface WebhookDeliveryRecord {
  id: string;
  deliveryId: string;
  event: string;
  action: string;
  installationId: number;
  repositoryId: number | null;
  pullRequestNumber: number | null;
  headSha: string | null;
  status: WebhookDeliveryStatus;
  receivedAt: Date;
  processedAt: Date | null;
  errorCode: string | null;
  installationRefId: string | null;
}

export interface ReviewJobRecord {
  id: string;
  jobId: string;
  installationId: number;
  repositoryId: number;
  repositoryOwner: string;
  repositoryName: string;
  pullRequestNumber: number;
  baseSha: string;
  headSha: string;
  status: ReviewJobStatus;
  attempts: number;
  createdAt: Date;
  updatedAt: Date;
  startedAt: Date | null;
  completedAt: Date | null;
  errorCode: string | null;
  installationRefId: string | null;
}

export interface OutboxEventRecord {
  id: string;
  eventType: string;
  aggregateId: string;
  payload: unknown;
  status: OutboxEventStatus;
  attempts: number;
  createdAt: Date;
  processedAt: Date | null;
  lastError: string | null;
  reviewJobId: string | null;
}

export class DatabaseUnavailableError extends Error {
  readonly code = "DATABASE_UNAVAILABLE";

  constructor(message: string) {
    super(redactDatabaseUrl(message));
    this.name = "DatabaseUnavailableError";
  }
}

export class InvalidJobStateTransitionError extends Error {
  readonly from: ReviewJobStatus;
  readonly to: ReviewJobStatus;

  constructor(from: ReviewJobStatus, to: ReviewJobStatus) {
    super(`Invalid review job state transition: ${from} -> ${to}`);
    this.name = "InvalidJobStateTransitionError";
    this.from = from;
    this.to = to;
  }
}

export const ALLOWED_REVIEW_JOB_TRANSITIONS: Record<
  ReviewJobStatus,
  ReadonlySet<ReviewJobStatus>
> = {
  RECEIVED: new Set(["PENDING", "QUEUED", "FAILED", "SUPERSEDED"]),
  PENDING: new Set(["QUEUED", "PROCESSING", "FAILED", "SUPERSEDED"]),
  QUEUED: new Set(["PROCESSING", "FAILED", "SUPERSEDED"]),
  PROCESSING: new Set(["COMPLETED", "FAILED", "SUPERSEDED"]),
  COMPLETED: new Set([]),
  // Retryable failures re-enter PENDING without creating a duplicate row.
  FAILED: new Set(["PENDING", "QUEUED", "SUPERSEDED"]),
  SUPERSEDED: new Set([])
};

export function assertValidJobTransition(
  from: ReviewJobStatus,
  to: ReviewJobStatus
): void {
  if (!ALLOWED_REVIEW_JOB_TRANSITIONS[from].has(to)) {
    throw new InvalidJobStateTransitionError(from, to);
  }
}

/**
 * Detect Prisma unique constraint violation (P2002) safely without importing
 * runtime Prisma internals that may vary across versions.
 */
export function isUniqueConstraintError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const errObj = error as { code?: unknown; message?: unknown };
  if (errObj.code === "P2002") return true;
  if (
    typeof errObj.message === "string" &&
    /unique constraint/i.test(errObj.message)
  ) {
    return true;
  }
  return false;
}
