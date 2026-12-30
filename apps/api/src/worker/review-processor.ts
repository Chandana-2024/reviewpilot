import {
  calculateCodeStrength,
  calculatePrRisk,
  reviewRepositoryDiff,
  type Finding,
  type PrRiskLevel,
  type RepositoryReviewDependencies,
  type RepositoryReviewResult
} from "@review-bot/review-engine";
import type {
  InstallationStatus,
  PersistenceUnit,
  ReviewFindingRecord,
  ReviewResultRecord
} from "../db/index.js";
import {
  publishPullRequestReview,
  type GitHubInstallationClient
} from "../github/index.js";
import {
  buildPrReviewJobId,
  InstallationLifecycleJobPayloadSchema,
  PermanentJobError,
  PrReviewJobPayloadSchema,
  type PrReviewJobPayload,
  type ReviewJobProcessor
} from "../queue/index.js";
import {
  createGroqDiffAiReviewer,
  createPrBudgetedAiReviewer
} from "./ai-provider.js";
import { loadPrSnapshot } from "./pr-snapshot-loader.js";
import {
  classifyWorkerError,
  TransientJobError,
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
  workerId?: string | undefined;
  maxInlineComments?: number | undefined;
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

function buildReviewResultFromPersisted(
  payload: PrReviewJobPayload,
  result: ReviewResultRecord,
  findings: readonly ReviewFindingRecord[],
  maxComments = 25
): RepositoryReviewResult {
  const mappedFindings: Finding[] = findings.map((f) => ({
    id: f.findingKey,
    repositoryId: `${payload.repositoryOwner}/${payload.repositoryName}`,
    pullRequestId: payload.pullRequestNumber,
    filePath: f.filePath,
    ruleId: f.ruleId,
    title: f.title,
    severity: f.severity as Finding["severity"],
    confidence: f.confidence,
    line: f.lineNumber,
    column: 1,
    evidence: f.title,
    explanation: f.description,
    description: f.description,
    suggestion: f.recommendation,
    suggestedFix: f.recommendation,
    source: (f.source === "ai" ? "ai" : "deterministic") as Finding["source"],
    ...(f.category ? { category: f.category } : {}),
    ...(f.analyzer ? { analyzer: f.analyzer } : {}),
    inlineCommentLine: f.lineNumber
  }));

  const presentedFindings = mappedFindings.slice(0, maxComments);
  const riskAssessment = calculatePrRisk(mappedFindings);
  const codeStrength = calculateCodeStrength(mappedFindings);

  return {
    repositoryId: `${payload.repositoryOwner}/${payload.repositoryName}`,
    pullRequestId: payload.pullRequestNumber,
    baseSha: payload.baseSha,
    headSha: payload.headSha,
    reviewMode: "changed-lines",
    diffStats: {
      filesChanged: result.filesReviewedCount,
      additions: 0,
      deletions: 0
    },
    fileStatuses: [],
    skippedFiles: [],
    analyzerStatuses: [],
    contextSummaries: [],
    findings: presentedFindings,
    allFindings: mappedFindings,
    preExistingFindingsCount: 0,
    summary: result.summary,
    prRisk: result.riskLevel as PrRiskLevel,
    riskAssessment: {
      ...riskAssessment,
      level: result.riskLevel as PrRiskLevel
    },
    codeStrength: {
      ...codeStrength,
      score: result.codeStrengthScore
    },
    findingStats: {
      totalCount: result.totalFindingsCount,
      presentedCount: Math.min(
        result.presentedFindingsCount,
        presentedFindings.length
      ),
      omittedCount: Math.max(
        0,
        result.totalFindingsCount - presentedFindings.length
      ),
      maxComments,
      truncated: result.totalFindingsCount > presentedFindings.length,
      filteredByConfidenceCount: 0,
      duplicatesRemovedCount: 0
    },
    aiReviewStatus: result.aiReviewStatus as RepositoryReviewResult["aiReviewStatus"],
    aiReviewMessage:
      result.aiReviewMessage ?? `AI review status: ${result.aiReviewStatus}`,
    limitations: []
  };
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

      let checkRunId: number | undefined;
      let reviewGithubClient: ReturnType<
        GitHubClientFactoryLike["forInstallation"]
      > | undefined;
      try {
        const githubClient = (reviewGithubClient =
          options.githubClientFactory.forInstallation(payload.installationId));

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

        checkRunId = await githubClient.startReviewCheckRun?.(
          payload.repositoryOwner,
          payload.repositoryName,
          {
            headSha: payload.headSha,
            externalId: jobId,
            summary: `Reviewing pull request #${payload.pullRequestNumber} at ${payload.headSha.slice(0, 12)}.`
          }
        );

        const finishCheckRun = async (
          conclusion: "success" | "failure" | "cancelled",
          title: string,
          summary: string
        ): Promise<void> => {
          if (checkRunId === undefined) return;
          await githubClient.completeReviewCheckRun?.(
            payload.repositoryOwner,
            payload.repositoryName,
            checkRunId,
            { conclusion, title, summary }
          );
        };

        // Resume from already-persisted ReviewResult on publication retries without re-running analysis.
        const existingPersisted = claim.job
          ? await options.persistence.reviewResults.findWithFindingsByReviewJobId(
              claim.job.id
            )
          : null;

        let reviewResult: RepositoryReviewResult;
        let diffForPublication: string;
        let reviewResultId: string;
        let persistedFindingsCount: number;
        let alreadyCompletedFlag = false;

        if (
          existingPersisted &&
          existingPersisted.result.installationId === payload.installationId &&
          existingPersisted.result.repositoryId === payload.repositoryId &&
          existingPersisted.result.pullRequestNumber ===
            payload.pullRequestNumber &&
          existingPersisted.result.headSha.trim().toLowerCase() ===
            payload.headSha.trim().toLowerCase()
        ) {
          diffForPublication = await githubClient.getPullRequestDiff(
            payload.repositoryOwner,
            payload.repositoryName,
            payload.pullRequestNumber
          );
          reviewResult = buildReviewResultFromPersisted(
            payload,
            existingPersisted.result,
            existingPersisted.findings,
            Number(options.reviewOptions?.maxComments ?? 25) || 25
          );
          reviewResultId = existingPersisted.result.id;
          persistedFindingsCount = existingPersisted.findings.length;
          alreadyCompletedFlag =
            existingPersisted.result.publicationStatus === "PUBLISHED";
        } else {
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

          if (snapshot.emptyDiff) {
            reviewResult = buildEmptyDiffReviewResult(
              payload,
              Boolean(resolvedAiReviewer)
            );
          } else {
            const perRunAiReviewer =
              options.aiReviewer === undefined && resolvedAiReviewer
                ? createPrBudgetedAiReviewer(resolvedAiReviewer)
                : resolvedAiReviewer;
            const deps: RepositoryReviewDependencies | undefined =
              perRunAiReviewer
                ? { aiReviewer: perRunAiReviewer }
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
            await finishCheckRun(
              "cancelled",
              "Review cancelled",
              "The pull request was closed while ReviewPilot was analyzing it."
            );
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
            await finishCheckRun(
              "cancelled",
              "Review superseded",
              "A newer commit was pushed while ReviewPilot was analyzing this pull request."
            );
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

          // Stale SHA check #3 + atomic DB persistence of ReviewResult and ReviewFinding.
          // ReviewJob stays PROCESSING until GitHub comment publication finishes so retries
          // can resume publication if GitHub returns a transient 429/5xx error.
          const persisted =
            await options.persistence.reviewResults.persistResultAndCompleteJob({
              jobId,
              installationId: payload.installationId,
              repositoryId: payload.repositoryId,
              pullRequestNumber: payload.pullRequestNumber,
              headSha: payload.headSha,
              review: reviewResult,
              completeJob: false
            });

          if (persisted.stale || !persisted.reviewResult) {
            await finishCheckRun(
              "cancelled",
              "Review superseded",
              "A newer review job superseded this result."
            );
            logger?.info?.(
              { jobId, reason: persisted.reason },
              "Skipped persisting stale review result inside DB transaction."
            );
            return;
          }

          diffForPublication = snapshot.diff;
          reviewResultId = persisted.reviewResult.id;
          persistedFindingsCount = persisted.findingsCount;
          alreadyCompletedFlag = persisted.alreadyCompleted;
        }

        const lockOwner = `${options.workerId ?? "worker"}-${jobId}-${context.attemptsMade}`;
        const pubOutcome = await publishPullRequestReview({
          persistence: options.persistence,
          githubClient,
          reviewResultId,
          jobId,
          installationId: payload.installationId,
          repositoryId: payload.repositoryId,
          owner: payload.repositoryOwner,
          repo: payload.repositoryName,
          pullNumber: payload.pullRequestNumber,
          headSha: payload.headSha,
          diff: diffForPublication,
          review: reviewResult,
          lockOwner,
          maxInlineComments: options.maxInlineComments,
          logger
        });

        if (pubOutcome.skippedReason === "lease_held") {
          throw new TransientJobError(
            `Publication lease for ReviewResult "${reviewResultId}" is held by another worker.`,
            "PUBLICATION_LEASE_HELD"
          );
        }

        if (
          pubOutcome.skippedReason === "stale_head_sha" ||
          pubOutcome.skippedReason === "pr_closed"
        ) {
          await finishCheckRun(
            "cancelled",
            pubOutcome.skippedReason === "pr_closed"
              ? "Review cancelled"
              : "Review superseded",
            pubOutcome.skippedReason === "pr_closed"
              ? "The pull request was closed before results could be published."
              : "A newer commit was pushed before results could be published."
          );
          await options.persistence.reviewJobs.markSupersededIfNotCompleted(
            jobId,
            pubOutcome.skippedReason === "pr_closed"
              ? "PR_CLOSED"
              : "STALE_HEAD_SHA"
          );
          logger?.info?.(
            { jobId, reason: pubOutcome.skippedReason },
            "Skipped marking job completed because PR became stale/closed before publication."
          );
          return;
        }

        const latestJobState = await options.persistence.reviewJobs.findByJobId(
          jobId
        );
        if (
          latestJobState &&
          latestJobState.status !== "COMPLETED" &&
          latestJobState.status !== "SUPERSEDED"
        ) {
          await options.persistence.reviewJobs.transitionStatus(
            jobId,
            "COMPLETED"
          );
        }

        await finishCheckRun(
          reviewResult.prRisk === "Critical" || reviewResult.prRisk === "High"
            ? "failure"
            : "success",
          `${reviewResult.prRisk} risk · ${persistedFindingsCount} finding(s)`,
          reviewResult.summary
        );

        logger?.info?.(
          {
            jobId,
            pullRequestNumber: payload.pullRequestNumber,
            riskLevel: reviewResult.prRisk,
            codeStrengthScore: Math.round(reviewResult.codeStrength.score),
            findingsCount: persistedFindingsCount,
            aiReviewStatus: reviewResult.aiReviewStatus,
            alreadyCompleted: alreadyCompletedFlag,
            published: pubOutcome.published,
            inlineCreated: pubOutcome.inlineCreatedCount,
            inlineUpdated: pubOutcome.inlineUpdatedCount,
            inlineResolved: pubOutcome.inlineResolvedCount,
            summaryAction: pubOutcome.summaryAction
          },
          "Completed background PR review, persisted findings, and published GitHub comments."
        );
      } catch (error) {
        const classified = classifyWorkerError(error);
        const failedCheckRunClient = reviewGithubClient;
        if (
          checkRunId !== undefined &&
          failedCheckRunClient?.completeReviewCheckRun
        ) {
          try {
            await failedCheckRunClient.completeReviewCheckRun(
              payload.repositoryOwner,
              payload.repositoryName,
              checkRunId,
              {
                conclusion: "failure",
                title: "Review failed",
                summary: classified.safeMessage
              }
            );
          } catch (checkError) {
            logger?.warn?.(
              {
                jobId,
                error:
                  checkError instanceof Error
                    ? checkError.name
                    : "UnknownCheckRunError"
              },
              "Failed to update GitHub Check Run after review failure."
            );
          }
        }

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
