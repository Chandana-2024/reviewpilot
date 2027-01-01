import {
  assessLimitedConfidence,
  calculateCodeStrength,
  calculatePrRisk,
  reviewRepositoryDiff,
  type Finding,
  type PrRiskLevel,
  type RepositoryReviewDependencies,
  type RepositoryReviewResult,
  type Severity,
  type VerificationStatus
} from "@review-bot/review-engine";
import {
  calculateEstimatedCostUsd,
  loadLlmPricingFromEnv,
  type InstallationStatus,
  type PersistenceUnit,
  type ReviewFindingRecord,
  type ReviewResultRecord
} from "../db/index.js";
import type { LlmUsageEvent } from "../llm/index.js";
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
  validateWorkerAnalyzersConfig,
  type AiFileReviewer,
  type WorkerAnalyzersConfig,
  type WorkerLogger,
  type WorkerReviewOptions,
  type WorkerScannerName,
  type WorkerScannerStatus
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
  const limitedConfidence = assessLimitedConfidence({
    unmeasuredDimensions: codeStrength.unmeasuredDimensions
  });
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
    limitedConfidence,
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

function mapDbVerificationStatus(
  status: ReviewFindingRecord["verificationStatus"]
): VerificationStatus | undefined {
  switch (status) {
    case "VERIFIED":
      return "verified";
    case "REJECTED":
      return "rejected";
    case "UNCERTAIN":
      return "uncertain";
    case "UNAVAILABLE":
      return "unavailable";
    default:
      return undefined;
  }
}

function mapDbFeedbackState(
  state: ReviewFindingRecord["feedbackState"]
): Finding["feedbackState"] | undefined {
  switch (state) {
    case "ACCEPTED":
      return "accepted";
    case "DISMISSED":
      return "dismissed";
    case "FALSE_POSITIVE":
      return "false_positive";
    case "RESOLVED":
      return "resolved";
    case "PENDING":
      return "pending";
    default:
      return undefined;
  }
}

const SEVERITY_RANK: Record<Severity, number> = {
  Critical: 5,
  High: 4,
  Medium: 3,
  Low: 2,
  Info: 1
};

function createUsageAccumulator() {
  let llmProvider: string | null = null;
  let llmDetectorModel: string | null = null;
  let llmVerifierModel: string | null = null;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let totalTokens: number | null = null;

  return {
    record(event: LlmUsageEvent): void {
      if (!llmProvider) llmProvider = event.provider;
      if (event.role === "detector" && !llmDetectorModel) {
        llmDetectorModel = event.model;
      }
      if (event.role === "verifier" && !llmVerifierModel) {
        llmVerifierModel = event.model;
      }
      if (event.cached || !event.usage) return;
      if (typeof event.usage.promptTokens === "number") {
        inputTokens = (inputTokens ?? 0) + event.usage.promptTokens;
      }
      if (typeof event.usage.completionTokens === "number") {
        outputTokens = (outputTokens ?? 0) + event.usage.completionTokens;
      }
      if (typeof event.usage.totalTokens === "number") {
        totalTokens = (totalTokens ?? 0) + event.usage.totalTokens;
      } else if (
        typeof event.usage.promptTokens === "number" &&
        typeof event.usage.completionTokens === "number"
      ) {
        totalTokens =
          (totalTokens ?? 0) +
          event.usage.promptTokens +
          event.usage.completionTokens;
      }
    },
    snapshot(reviewDurationMs: number) {
      const pricing = loadLlmPricingFromEnv();
      const estimatedCostUsd = calculateEstimatedCostUsd(
        inputTokens,
        outputTokens,
        pricing
      );
      return {
        llmProvider,
        llmDetectorModel,
        llmVerifierModel,
        inputTokens,
        outputTokens,
        totalTokens,
        estimatedCostUsd,
        reviewDurationMs: Math.max(0, Math.round(reviewDurationMs))
      };
    }
  };
}

function buildReviewResultFromPersisted(
  payload: PrReviewJobPayload,
  result: ReviewResultRecord,
  findings: readonly ReviewFindingRecord[],
  maxComments = 25
): RepositoryReviewResult {
  const mappedFindings: Finding[] = findings.map((f) => {
    const verificationStatus = mapDbVerificationStatus(f.verificationStatus);
    const feedbackState = mapDbFeedbackState(f.feedbackState);
    return {
      id: f.findingKey,
      repositoryId: `${payload.repositoryOwner}/${payload.repositoryName}`,
      pullRequestId: payload.pullRequestNumber,
      filePath: f.filePath,
      ruleId: f.ruleId,
      title: f.title,
      severity: f.severity as Finding["severity"],
      confidence: f.confidence,
      line: f.lineNumber,
      ...(typeof f.startLine === "number" ? { startLine: f.startLine } : {}),
      ...(typeof f.endLine === "number" ? { endLine: f.endLine } : {}),
      column: 1,
      evidence: f.evidence ?? "",
      explanation: f.description,
      description: f.description,
      suggestion: f.recommendation,
      suggestedFix: f.recommendation,
      ...(f.suggestedReplacement
        ? { suggestedReplacement: f.suggestedReplacement }
        : {}),
      ...(f.model ? { model: f.model } : {}),
      ...(f.promptVersion ? { promptVersion: f.promptVersion } : {}),
      ...(verificationStatus ? { verificationStatus } : {}),
      ...(feedbackState ? { feedbackState } : {}),
      source: (f.source === "ai" ? "ai" : "deterministic") as Finding["source"],
      ...(f.category ? { category: f.category } : {}),
      ...(f.analyzer ? { analyzer: f.analyzer } : {}),
      inlineCommentLine: f.lineNumber
    };
  });

  const presentedFindings = mappedFindings.slice(0, maxComments);
  const riskAssessment = calculatePrRisk(mappedFindings);
  const codeStrength = calculateCodeStrength(mappedFindings);
  const limitedConfidence = assessLimitedConfidence({
    findings: mappedFindings,
    aiReviewStatus: result.aiReviewStatus as RepositoryReviewResult["aiReviewStatus"],
    aiReviewMessage:
      result.aiReviewMessage ?? `AI review status: ${result.aiReviewStatus}`,
    unmeasuredDimensions: codeStrength.unmeasuredDimensions
  });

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
    limitedConfidence,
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

function resolveExplicitAnalyzersConfig(
  analyzers?: WorkerAnalyzersConfig
): WorkerAnalyzersConfig {
  const validated = validateWorkerAnalyzersConfig(analyzers);
  return {
    semgrep:
      validated?.semgrep?.enabled === true
        ? validated.semgrep
        : { enabled: false },
    gitleaks:
      validated?.gitleaks?.enabled === true
        ? validated.gitleaks
        : { enabled: false },
    npmAudit:
      validated?.npmAudit?.enabled === true
        ? validated.npmAudit
        : { enabled: false },
    osvScanner:
      validated?.osvScanner?.enabled === true
        ? validated.osvScanner
        : { enabled: false }
  };
}

const SCANNER_NAMES: ReadonlyArray<{
  name: WorkerScannerName;
  configKey: keyof WorkerAnalyzersConfig;
}> = [
  { name: "semgrep", configKey: "semgrep" },
  { name: "gitleaks", configKey: "gitleaks" },
  { name: "npm-audit", configKey: "npmAudit" },
  { name: "osv-scanner", configKey: "osvScanner" }
];

function extractWorkerScannerStatuses(
  reviewResult: RepositoryReviewResult,
  resolvedAnalyzers: WorkerAnalyzersConfig
): WorkerScannerStatus[] {
  const ranPipeline = reviewResult.analyzerStatuses.length > 0;
  return SCANNER_NAMES.map(({ name, configKey }) => {
    const enabled = resolvedAnalyzers[configKey]?.enabled === true;
    const entry = reviewResult.analyzerStatuses.find((a) => a.analyzer === name);
    if (!entry) {
      const missingStatus = enabled && ranPipeline ? "unavailable" : "skipped";
      return {
        analyzer: name,
        enabled,
        status: missingStatus,
        findingCount: 0,
        durationMs: 0,
        reason:
          missingStatus === "unavailable"
            ? `Scanner ${name} did not report a status.`
            : `${name} analyzer skipped.`
      };
    }
    return {
      analyzer: name,
      enabled,
      status: entry.status === "error" ? "failed" : entry.status,
      findingCount: entry.findingCount,
      durationMs: entry.durationMs,
      ...(entry.reason ? { reason: entry.reason } : {})
    };
  });
}

function formatScannerStatusSummary(
  scannerStatuses: readonly WorkerScannerStatus[]
): string {
  return scannerStatuses
    .map((s) => `${s.analyzer}: ${s.status}`)
    .join(", ");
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
  const resolvedAnalyzers = resolveExplicitAnalyzersConfig(
    options.reviewOptions?.analyzers
  );
  const shouldLoadDependencyManifests =
    resolvedAnalyzers.npmAudit?.enabled === true ||
    resolvedAnalyzers.osvScanner?.enabled === true;

  const hasExplicitAiReviewer = options.aiReviewer !== undefined;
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
      const reviewStartedAtMs = Date.now();
      const usageAccumulator = createUsageAccumulator();
      const recordUsageSafe = async (
        reviewStatus: "COMPLETED" | "FAILED" | "SUPERSEDED"
      ): Promise<void> => {
        if (!claim.job || !options.persistence.reviewUsage) return;
        const snapshot = usageAccumulator.snapshot(
          Date.now() - reviewStartedAtMs
        );
        await options.persistence.reviewUsage
          .upsert({
            reviewJobId: claim.job.id,
            installationId: payload.installationId,
            repositoryId: payload.repositoryId,
            pullRequestNumber: payload.pullRequestNumber,
            reviewStatus,
            ...snapshot
          })
          .catch(() => undefined);
      };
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

        try {
          checkRunId = await githubClient.startReviewCheckRun?.(
            payload.repositoryOwner,
            payload.repositoryName,
            {
              headSha: payload.headSha,
              externalId: jobId,
              summary: `Reviewing pull request #${payload.pullRequestNumber} at ${payload.headSha.slice(0, 12)}.`
            }
          );
        } catch (checkError) {
          const classifiedCheckErr = classifyWorkerError(checkError);
          checkRunId = undefined;
          logger?.warn?.(
            {
              jobId,
              pullRequestNumber: payload.pullRequestNumber,
              code: classifiedCheckErr.code,
              error: classifiedCheckErr.safeMessage
            },
            "Failed to create GitHub Check Run; continuing PR review and comment publication."
          );
        }

        const finishCheckRun = async (
          conclusion: "success" | "failure" | "neutral" | "cancelled",
          title: string,
          summary: string
        ): Promise<void> => {
          if (checkRunId === undefined) return;
          try {
            await githubClient.completeReviewCheckRun?.(
              payload.repositoryOwner,
              payload.repositoryName,
              checkRunId,
              { conclusion, title, summary }
            );
          } catch (checkError) {
            const classifiedCheckErr = classifyWorkerError(checkError);
            logger?.warn?.(
              {
                jobId,
                pullRequestNumber: payload.pullRequestNumber,
                checkRunId,
                code: classifiedCheckErr.code,
                error: classifiedCheckErr.safeMessage
              },
              "Failed to update GitHub Check Run; review result and comments were not reverted."
            );
          }
        };

        // Load persistent repository settings (safe defaults when unconfigured).
        const repoSettings = options.persistence.repositorySettings
          ? await options.persistence.repositorySettings.getEffective({
              installationId: payload.installationId,
              repositoryId: payload.repositoryId,
              repositoryOwner: payload.repositoryOwner,
              repositoryName: payload.repositoryName
            })
          : null;

        if (repoSettings && !repoSettings.autoReviewEnabled) {
          await finishCheckRun(
            "cancelled",
            "Review skipped",
            "Automated reviews are disabled in repository settings."
          );
          await options.persistence.reviewJobs.markSupersededIfNotCompleted(
            jobId,
            "AUTO_REVIEW_DISABLED"
          );
          await recordUsageSafe("SUPERSEDED");
          logger?.info?.(
            { jobId, repositoryId: payload.repositoryId },
            "Skipped PR review job because automated reviews are disabled in repository settings."
          );
          return;
        }

        const effectiveAnalyzers: WorkerAnalyzersConfig = repoSettings && !repoSettings.isDefault
          ? {
              semgrep:
                resolvedAnalyzers.semgrep?.enabled && repoSettings.enableSemgrep
                  ? resolvedAnalyzers.semgrep
                  : { enabled: false },
              gitleaks:
                resolvedAnalyzers.gitleaks?.enabled && repoSettings.enableGitleaks
                  ? resolvedAnalyzers.gitleaks
                  : { enabled: false },
              npmAudit:
                resolvedAnalyzers.npmAudit?.enabled && repoSettings.enableNpmAudit
                  ? resolvedAnalyzers.npmAudit
                  : { enabled: false },
              osvScanner:
                resolvedAnalyzers.osvScanner?.enabled && repoSettings.enableOsvScanner
                  ? resolvedAnalyzers.osvScanner
                  : { enabled: false }
            }
          : resolvedAnalyzers;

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
              maxSnapshotBytes: options.reviewOptions?.maxSnapshotBytes,
              maxSourceSnapshotBytes:
                options.reviewOptions?.maxSourceSnapshotBytes,
              maxLockfileSnapshotBytes:
                options.reviewOptions?.maxLockfileSnapshotBytes,
              includeUnchangedContext:
                options.reviewOptions?.includeUnchangedContext,
              maxContextFiles: options.reviewOptions?.maxContextFiles,
              maxContextBytes: options.reviewOptions?.maxContextBytes,
              includeDependencyManifests: shouldLoadDependencyManifests
            }
          );

          if (snapshot.warnings.length > 0) {
            logger?.warn?.(
              {
                jobId,
                pullRequestNumber: payload.pullRequestNumber,
                warnings: snapshot.warnings
              },
              "PR snapshot loader reached one or more file/budget limits."
            );
          }

          if (snapshot.emptyDiff) {
            reviewResult = buildEmptyDiffReviewResult(
              payload,
              Boolean(resolvedAiReviewer)
            );
          } else {
            const jobAiReviewer = !hasExplicitAiReviewer
              ? createGroqDiffAiReviewer({
                  logger,
                  onUsage: (evt) => usageAccumulator.record(evt)
                })
              : resolvedAiReviewer;
            const perRunAiReviewer =
              !hasExplicitAiReviewer && jobAiReviewer
                ? createPrBudgetedAiReviewer(jobAiReviewer)
                : jobAiReviewer;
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
                snapshotWarnings: snapshot.warnings,
                config: {
                  reviewMode:
                    repoSettings && !repoSettings.isDefault
                      ? repoSettings.reviewMode
                      : (options.reviewOptions?.reviewMode ?? "changed-lines"),
                  minConfidence:
                    repoSettings && !repoSettings.isDefault
                      ? repoSettings.minConfidence
                      : options.reviewOptions?.minConfidence,
                  maxComments:
                    repoSettings && !repoSettings.isDefault
                      ? repoSettings.maxComments
                      : options.reviewOptions?.maxComments,
                  tokenBudget: options.reviewOptions?.tokenBudget,
                  enableTypeCheck:
                    repoSettings && !repoSettings.isDefault
                      ? repoSettings.enableTypeCheck
                      : options.reviewOptions?.enableTypeCheck,
                  enableAstContext:
                    repoSettings && !repoSettings.isDefault
                      ? repoSettings.enableAstContext
                      : options.reviewOptions?.enableAstContext,
                  ...(repoSettings &&
                  !repoSettings.isDefault &&
                  repoSettings.ignorePatterns.length > 0
                    ? { ignorePatterns: repoSettings.ignorePatterns }
                    : {}),
                  ...(repoSettings &&
                  !repoSettings.isDefault &&
                  repoSettings.includePatterns.length > 0
                    ? { includePatterns: repoSettings.includePatterns }
                    : {}),
                  analyzers: effectiveAnalyzers
                }
              },
              deps
            );

            if (repoSettings && !repoSettings.isDefault) {
              const minRank = SEVERITY_RANK[repoSettings.minSeverity] ?? 1;
              const filteredPresented = reviewResult.findings.filter(
                (f) => (SEVERITY_RANK[f.severity] ?? 1) >= minRank
              );
              if (filteredPresented.length !== reviewResult.findings.length) {
                reviewResult = {
                  ...reviewResult,
                  findings: filteredPresented,
                  findingStats: {
                    ...reviewResult.findingStats,
                    presentedCount: filteredPresented.length,
                    omittedCount: Math.max(
                      0,
                      reviewResult.findingStats.totalCount -
                        filteredPresented.length
                    )
                  }
                };
              }
            }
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
          const executionUsage = usageAccumulator.snapshot(
            Date.now() - reviewStartedAtMs
          );
          const persisted =
            await options.persistence.reviewResults.persistResultAndCompleteJob({
              jobId,
              installationId: payload.installationId,
              repositoryId: payload.repositoryId,
              pullRequestNumber: payload.pullRequestNumber,
              headSha: payload.headSha,
              review: reviewResult,
              executionMetadata: {
                reviewStatus: "COMPLETED",
                ...executionUsage
              },
              completeJob: false
            });

          await recordUsageSafe(persisted.stale ? "SUPERSEDED" : "COMPLETED");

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

        const scannerStatuses = extractWorkerScannerStatuses(
          reviewResult,
          resolvedAnalyzers
        );
        const anyScannerEnabled = scannerStatuses.some((s) => s.enabled);
        const incompleteEnabledScanners = scannerStatuses.filter(
          (s) =>
            s.enabled && (s.status === "unavailable" || s.status === "failed")
        );

        const checkRunConclusion: "success" | "failure" | "neutral" =
          reviewResult.prRisk === "Critical" || reviewResult.prRisk === "High"
            ? "failure"
            : incompleteEnabledScanners.length > 0
              ? "neutral"
              : "success";
        const checkRunTitle =
          incompleteEnabledScanners.length > 0
            ? `${reviewResult.prRisk} risk · ${persistedFindingsCount} finding(s) (${incompleteEnabledScanners.length} scanner(s) incomplete)`
            : `${reviewResult.prRisk} risk · ${persistedFindingsCount} finding(s)`;
        const checkRunSummaryParts = [reviewResult.summary];
        if (anyScannerEnabled) {
          checkRunSummaryParts.push(
            `Security & dependency scanners: ${formatScannerStatusSummary(scannerStatuses)}.`
          );
          if (incompleteEnabledScanners.length > 0) {
            checkRunSummaryParts.push(
              `Warning: ${incompleteEnabledScanners.map((s) => `${s.analyzer} (${s.status})`).join(", ")} did not complete.`
            );
          }
        }
        if (reviewResult.limitedConfidence?.active) {
          checkRunSummaryParts.push(
            `Limited Confidence: ${reviewResult.limitedConfidence.summary}`
          );
        }
        const checkRunSummary = checkRunSummaryParts.join("\n\n");

        await finishCheckRun(
          checkRunConclusion,
          checkRunTitle,
          checkRunSummary
        );

        if (incompleteEnabledScanners.length > 0) {
          logger?.warn?.(
            {
              jobId,
              pullRequestNumber: payload.pullRequestNumber,
              incompleteScanners: incompleteEnabledScanners.map((s) => ({
                analyzer: s.analyzer,
                status: s.status,
                reason: s.reason
              }))
            },
            "One or more enabled security/dependency scanners did not complete."
          );
        }

        logger?.info?.(
          {
            jobId,
            pullRequestNumber: payload.pullRequestNumber,
            riskLevel: reviewResult.prRisk,
            codeStrengthScore: Math.round(reviewResult.codeStrength.score),
            findingsCount: persistedFindingsCount,
            aiReviewStatus: reviewResult.aiReviewStatus,
            scannerStatuses: scannerStatuses.map((s) => ({
              analyzer: s.analyzer,
              status: s.status,
              findingCount: s.findingCount
            })),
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
          await recordUsageSafe("FAILED");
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
