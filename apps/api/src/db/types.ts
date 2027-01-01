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
export type OutboxEventStatus =
  | "PENDING"
  | "PROCESSING"
  | "DISPATCHED"
  | "FAILED";
export type PrPublicationStatus =
  | "PENDING"
  | "PUBLISHING"
  | "PUBLISHED"
  | "FAILED";
export type PrCommentKind = "SUMMARY" | "INLINE";
export type PrCommentStatus = "ACTIVE" | "RESOLVED" | "OUTDATED" | "FAILED";
export type FindingVerificationStatusDb =
  | "VERIFIED"
  | "REJECTED"
  | "UNCERTAIN"
  | "UNAVAILABLE";
export type FindingFeedbackStateDb =
  | "PENDING"
  | "ACCEPTED"
  | "DISMISSED"
  | "FALSE_POSITIVE"
  | "RESOLVED";
export type FindingFeedbackVerdict =
  | "HELPFUL"
  | "NOT_HELPFUL"
  | "CORRECT"
  | "INCORRECT"
  | "FALSE_POSITIVE";

export function mapVerdictToFeedbackState(
  verdict: FindingFeedbackVerdict
): FindingFeedbackStateDb {
  switch (verdict) {
    case "FALSE_POSITIVE":
      return "FALSE_POSITIVE";
    case "INCORRECT":
    case "NOT_HELPFUL":
      return "DISMISSED";
    case "CORRECT":
    case "HELPFUL":
      return "ACCEPTED";
  }
}

export class DuplicateFeedbackError extends Error {
  readonly code = "DUPLICATE_FEEDBACK";

  constructor(message = "Feedback has already been submitted for this finding.") {
    super(message);
    this.name = "DuplicateFeedbackError";
  }
}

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
  sequence?: number | undefined;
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
  updatedAt?: Date;
  processedAt: Date | null;
  lockedAt?: Date | null;
  lockedBy?: string | null;
  leaseExpiresAt?: Date | null;
  nextRetryAt?: Date | null;
  lastError: string | null;
  reviewJobId: string | null;
}

export interface ReviewResultRecord {
  id: string;
  reviewJobId: string;
  installationId: number;
  repositoryId: number;
  pullRequestNumber: number;
  headSha: string;
  riskLevel: string;
  codeStrengthScore: number;
  summary: string;
  aiReviewStatus: string;
  aiReviewMessage: string | null;
  filesReviewedCount: number;
  totalFindingsCount: number;
  presentedFindingsCount: number;
  publicationStatus?: PrPublicationStatus | undefined;
  publishedAt?: Date | null | undefined;
  publicationAttempts?: number | undefined;
  publicationErrorCode?: string | null | undefined;
  publicationLockOwner?: string | null | undefined;
  publicationLeaseExpiresAt?: Date | null | undefined;
  dimensionScores?: unknown;
  limitedConfidence?: unknown;
  reviewStatus?: string | undefined;
  completedAt?: Date | null | undefined;
  llmProvider?: string | null | undefined;
  llmDetectorModel?: string | null | undefined;
  llmVerifierModel?: string | null | undefined;
  reviewDurationMs?: number | null | undefined;
  inputTokens?: number | null | undefined;
  outputTokens?: number | null | undefined;
  totalTokens?: number | null | undefined;
  estimatedCostUsd?: number | null | undefined;
  createdAt: Date;
  updatedAt: Date;
}

export interface PullRequestCommentRecord {
  id: string;
  installationId: number;
  repositoryId: number;
  pullRequestNumber: number;
  kind: PrCommentKind;
  commentKey: string;
  findingKey: string | null;
  headSha: string;
  filePath: string | null;
  lineNumber: number | null;
  githubCommentId: string | null;
  githubReviewId: string | null;
  bodyHash: string;
  status: PrCommentStatus;
  reviewResultId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ReviewFindingRecord {
  id: string;
  reviewResultId: string;
  findingKey: string;
  ruleId: string;
  severity: string;
  confidence: number | null;
  filePath: string;
  lineNumber: number;
  startLine?: number | null | undefined;
  endLine?: number | null | undefined;
  title: string;
  description: string;
  recommendation: string;
  evidence?: string | null | undefined;
  suggestedReplacement?: string | null | undefined;
  source: string;
  category: string | null;
  analyzer: string | null;
  model?: string | null | undefined;
  promptVersion?: string | null | undefined;
  verificationStatus?: FindingVerificationStatusDb | null | undefined;
  feedbackState?: FindingFeedbackStateDb | undefined;
  createdAt: Date;
}

export interface FindingFeedbackRecord {
  id: string;
  reviewFindingId: string;
  installationId: number;
  repositoryId: number;
  pullRequestNumber: number;
  githubUserId: string;
  githubLogin: string;
  verdict: FindingFeedbackVerdict;
  explanation: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RepositorySettingsRecord {
  id: string;
  installationId: number;
  repositoryId: number;
  repositoryOwner: string;
  repositoryName: string;
  autoReviewEnabled: boolean;
  minSeverity: string;
  minConfidence: number;
  maxComments: number;
  reviewMode: string;
  enableTypeCheck: boolean;
  enableAstContext: boolean;
  enableSemgrep: boolean;
  enableGitleaks: boolean;
  enableNpmAudit: boolean;
  enableOsvScanner: boolean;
  ignorePatterns: unknown;
  includePatterns: unknown;
  customInstructions: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ReviewUsageRecord {
  id: string;
  reviewJobId: string;
  installationId: number;
  repositoryId: number;
  pullRequestNumber: number;
  reviewStatus: string;
  llmProvider: string | null;
  llmDetectorModel: string | null;
  llmVerifierModel: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  estimatedCostUsd: number | null;
  reviewDurationMs: number | null;
  createdAt: Date;
  updatedAt: Date;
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
  RECEIVED: new Set(["PENDING", "QUEUED", "PROCESSING", "FAILED", "SUPERSEDED"]),
  PENDING: new Set(["QUEUED", "PROCESSING", "FAILED", "SUPERSEDED"]),
  QUEUED: new Set(["PROCESSING", "FAILED", "SUPERSEDED"]),
  PROCESSING: new Set(["COMPLETED", "FAILED", "SUPERSEDED"]),
  COMPLETED: new Set([]),
  // Retryable failures re-enter PENDING/PROCESSING without creating a duplicate row.
  FAILED: new Set(["PENDING", "QUEUED", "PROCESSING", "SUPERSEDED"]),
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

export const LATEST_REVIEW_JOB_ORDER_BY = [
  { createdAt: "desc" },
  { sequence: "desc" },
  { id: "desc" }
] as const;

/**
 * Deterministic total ordering for ReviewJob records belonging to the same PR.
 * Orders by createdAt millisecond timestamp, then monotonic DB sequence, then unique id.
 * Returns < 0 if `a` is older than `b`, > 0 if `a` is newer than `b`, and 0 if identical.
 */
export function compareReviewJobOrder(
  a: Pick<ReviewJobRecord, "createdAt" | "sequence" | "id">,
  b: Pick<ReviewJobRecord, "createdAt" | "sequence" | "id">
): number {
  const timeDiff = a.createdAt.getTime() - b.createdAt.getTime();
  if (timeDiff !== 0) {
    return timeDiff;
  }

  if (
    typeof a.sequence === "number" &&
    typeof b.sequence === "number" &&
    a.sequence !== b.sequence
  ) {
    return a.sequence - b.sequence;
  }

  if (a.id === b.id) {
    return 0;
  }
  return a.id < b.id ? -1 : 1;
}

export function isReviewJobNewerThan(
  candidate: Pick<ReviewJobRecord, "createdAt" | "sequence" | "id">,
  current: Pick<ReviewJobRecord, "createdAt" | "sequence" | "id">
): boolean {
  return compareReviewJobOrder(candidate, current) > 0;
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
