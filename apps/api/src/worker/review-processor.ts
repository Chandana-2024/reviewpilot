import {
  calculateCodeStrength,
  calculatePrRisk,
  reviewRepositoryDiff,
  type RepositoryReviewDependencies,
  type RepositoryReviewResult
} from "@review-bot/review-engine";
import type { InstallationStatus, PersistenceUnit } from "../db/index.js";
import type { GitHubInstallationClient } from "../github/github-client.js";
import {
  buildPrReviewJobId,
  InstallationLifecycleJobPayloadSchema,
  PermanentJobError,
  PrReviewJobPayloadSchema,
  type PrReviewJobPayload,
  type ReviewJobProcessor
} from "../queue/index.js";
import { createGroqDiffAiReviewer } from "./ai-provider.js";
import { loadPrSnapshot } from "./pr-snapshot-loader.js";
import {
  classifyWorkerError,
  type AiFileReviewer,
  type WorkerLogger,
  type WorkerReviewOptions
} from "./worker-types.js";

export interface GitHubClientFactoryLike {
  forInstallation(installationId: number): GitHubInstallationClient;
}

export interface CreateReviewWorkerProcessorOptions {
  persistence: PersistenceUnit;
  githubClientFactory: GitHubClientFactoryLike;
  reviewOptions?: WorkerReviewOptions | undefined;
  aiReviewer?: AiFileReviewer | null | undefined;
  maxAttempts?: number | undefined;
  logger?: WorkerLogger | undefined;
  reviewRunner?: typeof reviewRepositoryDiff | undefined;
}

function buildEmptyDiffReviewResult(
  payload: PrReviewJobPayload,
  aiConfigured: boolean
): RepositoryReviewResult {
  const riskAssessment = calculatePrRisk([]);
  const codeStrength = calculateCodeStrength([]);
  return {
    repositoryId: `${payload.repositoryOwner}/${payload.repositoryName}`,
    pullRequestId: payload.pullRequestNumber,
    baseSha: payload.baseSha,
    headSha: payload.headSha,
    reviewMode: "changed-lines",
    diffStats: {
      filesChanged: 0,
      additions: 0,
      deletions: 0
    },
    fileStatuses: [],
    skippedFiles: [],
    analyzerStatuses: [],
    contextSummaries: [],
    findings: [],
    allFindings: [],
    preExistingFindingsCount: 0,
    summary: `Reviewed 0 changed file(s) in changed-lines mode with 0 findings. Code Strength Score: ${codeStrength.score}/100.`,
    prRisk: riskAssessment.level,
    riskAssessment,
    codeStrength,
    findingStats: {
      totalCount: 0,
      presentedCount: 0,
      omittedCount: 0,
      maxComments: 25,
      truncated: false,
      filteredByConfidenceCount: 0,
      duplicatesRemovedCount: 0
    },
    aiReviewStatus: aiConfigured ? "skipped" : "skipped",
    aiReviewMessage: "No diff changes to review.",
    limitations: ["PR diff was empty."]
  };
}

function mapInstallationActionToStatus(action: string): InstallationStatus {
  if (action === "deleted") return "DELETED";
  if (action === "suspend") return "SUSPENDED";
  return "ACTIVE";
}

/**
 * Create the Stage 3 Milestone 6 BullMQ job processor executing PR reviews via the
 * Phase 2 reviewRepositoryDiff pipeline and persisting ReviewResult + ReviewFinding records.
 */
export function createReviewWorkerProcessor(
  options: CreateReviewWorkerProcessorOptions
): ReviewJobProcessor {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const runRepositoryReview = options.reviewRunner ?? reviewRepositoryDiff;
  const logger = options.logger;

  const resolvedAiReviewer: AiFileReviewer | undefined =
    options.aiReviewer === null
      ? undefined
      : (options.aiReviewer ?? createGroqDiffAiReviewer({ logger }));

  return {
    async processPullRequestReview(rawPayload, context): Promise<void> {
      const parsed = PrReviewJobPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ");
        throw new PermanentJobError(
          `Invalid PR review job payload: ${issues}`,
          "INVALID_PAYLOAD"
        );
      }

      const payload = parsed.data;
      const jobId = buildPrReviewJobId({
        installationId: payload.installationId,
        repositoryId: payload.repositoryId,
        pullRequestNumber: payload.pullRequestNumber,
        headSha: payload.headSha
      });

      const claim = await options.persistence.reviewJobs.claimForProcessing({
        jobId,
        expectedHeadSha: payload.headSha
      });

      if (!claim.claimed) {
        if (claim.reason === "not_found") {
          throw new PermanentJobError(
            `ReviewJob "${jobId}" does not exist in PostgreSQL.`,
            "REVIEW_JOB_NOT_FOUND"
          );
        }
        logger?.info?.(
          {
            jobId,
            reason: claim.reason,
            pullRequestNumber: payload.pullRequestNumber
          },
          "Skipped PR review job during database claim."
        );
        return;
      }

      try {
        const githubClient = options.githubClientFactory.forInstallation(
          payload.installationId
        );

        // Stale SHA check #1: verify live PR head SHA before fetching files or running analysis.
        const initialPr = await githubClient.getPullRequest(
          payload.repositoryOwner,
          payload.repositoryName,
          payload.pullRequestNumber
        );

        if (initialPr.state === "closed") {
          await options.persistence.reviewJobs.markSupersededIfNotCompleted(
            jobId,
            "PR_CLOSED"
          );
          logger?.info?.(
            { jobId, pullRequestNumber: payload.pullRequestNumber },
            "Skipped PR review job because pull request is closed."
          );
          return;
        }

        if (
          initialPr.headSha.trim().toLowerCase() !==
          payload.headSha.trim().toLowerCase()
        ) {
          await options.persistence.reviewJobs.markSupersededIfNotCompleted(
            jobId,
            "STALE_HEAD_SHA"
          );
          logger?.info?.(
            {
              jobId,
              queuedHeadSha: payload.headSha,
              latestHeadSha: initialPr.headSha
            },
            "Skipped stale PR review job before analysis."
          );
          return;
        }

        const snapshot = await loadPrSnapshot(
          githubClient,
          {
            owner: payload.repositoryOwner,
            repo: payload.repositoryName,
            pullNumber: payload.pullRequestNumber,
            headSha: payload.headSha
          },
          {
            maxFiles: options.reviewOptions?.maxFiles,
            maxSnapshotBytes: options.reviewOptions?.maxSnapshotBytes
          }
        );

        let reviewResult: RepositoryReviewResult;
        if (snapshot.emptyDiff) {
          reviewResult = buildEmptyDiffReviewResult(
            payload,
            Boolean(resolvedAiReviewer)
          );
        } else {
          const deps: RepositoryReviewDependencies | undefined =
            resolvedAiReviewer
              ? { aiReviewer: resolvedAiReviewer }
              : undefined;

          reviewResult = await runRepositoryReview(
            {
              repositoryId: `${payload.repositoryOwner}/${payload.repositoryName}`,
              pullRequestId: payload.pullRequestNumber,
              baseSha: payload.baseSha,
              headSha: payload.headSha,
              diff: snapshot.diff,
              files: snapshot.files,
              config: {
                reviewMode: options.reviewOptions?.reviewMode ?? "changed-lines",
                minConfidence: options.reviewOptions?.minConfidence,
                maxComments: options.reviewOptions?.maxComments,
                tokenBudget: options.reviewOptions?.tokenBudget,
                enableTypeCheck: options.reviewOptions?.enableTypeCheck,
                enableAstContext: options.reviewOptions?.enableAstContext
              }
            },
            deps
          );
        }

        // Stale SHA check #2: verify live PR head SHA again immediately after analysis.
        const postAnalysisPr = await githubClient.getPullRequestHeadSha(
          payload.repositoryOwner,
          payload.repositoryName,
          payload.pullRequestNumber
        );

        if (postAnalysisPr.state === "closed") {
          await options.persistence.reviewJobs.markSupersededIfNotCompleted(
            jobId,
            "PR_CLOSED"
          );
          logger?.info?.(
            { jobId, pullRequestNumber: payload.pullRequestNumber },
            "Discarded review result because pull request closed during analysis."
          );
          return;
        }

        if (
          postAnalysisPr.headSha.trim().toLowerCase() !==
          payload.headSha.trim().toLowerCase()
        ) {
          await options.persistence.reviewJobs.markSupersededIfNotCompleted(
            jobId,
            "STALE_HEAD_SHA"
          );
          logger?.info?.(
            {
              jobId,
              queuedHeadSha: payload.headSha,
              latestHeadSha: postAnalysisPr.headSha
            },
            "Discarded stale PR review result after analysis."
          );
          return;
        }

        // Stale SHA check #3 + atomic DB persistence of ReviewResult, ReviewFinding, and COMPLETED status.
        const persisted =
          await options.persistence.reviewResults.persistResultAndCompleteJob({
            jobId,
            installationId: payload.installationId,
            repositoryId: payload.repositoryId,
            pullRequestNumber: payload.pullRequestNumber,
            headSha: payload.headSha,
            review: reviewResult
          });

        if (persisted.stale) {
          logger?.info?.(
            { jobId, reason: persisted.reason },
            "Skipped persisting stale review result inside DB transaction."
          );
          return;
        }

        logger?.info?.(
          {
            jobId,
            pullRequestNumber: payload.pullRequestNumber,
            riskLevel: reviewResult.prRisk,
            codeStrengthScore: Math.round(reviewResult.codeStrength.score),
            findingsCount: persisted.findingsCount,
            aiReviewStatus: reviewResult.aiReviewStatus,
            alreadyCompleted: persisted.alreadyCompleted
          },
          "Completed background PR review and persisted findings."
        );
      } catch (error) {
        const classified = classifyWorkerError(error);

        if (!classified.transient) {
          await options.persistence.reviewJobs
            .markFailedIfNotCompleted(jobId, classified.code)
            .catch(() => undefined);
          logger?.error?.(
            {
              jobId,
              code: classified.code,
              error: classified.safeMessage
            },
            "Permanent PR review job failure."
          );
          throw new PermanentJobError(classified.safeMessage, classified.code);
        }

        const isFinalAttempt = context.attemptsMade + 1 >= maxAttempts;
        if (isFinalAttempt) {
          await options.persistence.reviewJobs
            .markFailedIfNotCompleted(jobId, classified.code)
            .catch(() => undefined);
        }

        logger?.warn?.(
          {
            jobId,
            attemptsMade: context.attemptsMade,
            code: classified.code,
            error: classified.safeMessage
          },
          "Transient PR review job failure; eligible for retry."
        );
        throw new Error(classified.safeMessage);
      }
    },

    async processInstallationLifecycle(rawPayload): Promise<void> {
      const parsed =
        InstallationLifecycleJobPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        throw new PermanentJobError(
          "Invalid installation lifecycle job payload.",
          "INVALID_PAYLOAD"
        );
      }

      const payload = parsed.data;
      if (payload.event === "installation") {
        const status = mapInstallationActionToStatus(payload.action);
        const existing = await options.persistence.installations.findByInstallationId(
          payload.installationId
        );
        if (existing) {
          await options.persistence.installations.updateStatus(
            payload.installationId,
            status
          );
        } else if (payload.accountLogin) {
          await options.persistence.installations.upsert({
            installationId: payload.installationId,
            accountLogin: payload.accountLogin,
            accountType: "Organization",
            status
          });
        }
      }
    }
  };
}
