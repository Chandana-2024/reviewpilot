import {
  runGitleaksAnalyzer,
  type GitleaksConfig
} from "../analyzers/gitleaks.js";
import {
  runNpmAuditAnalyzer,
  type NpmAuditConfig
} from "../analyzers/npm-audit.js";
import {
  runOsvScannerAnalyzer,
  type OsvScannerConfig
} from "../analyzers/osv-scanner.js";
import {
  runSemgrepAnalyzer,
  type SemgrepConfig
} from "../analyzers/semgrep.js";
import type {
  AnalyzerRunResult,
  AnalyzerStatusState,
  ExternalAnalyzerName
} from "../analyzers/types.js";
import {
  filterFindingsByConfidence,
  type UnknownConfidencePolicy
} from "../confidence.js";
import {
  buildContextPackage,
  extractSecretFindingsForContext,
  retrieveAstContext,
  type AstContextResult,
  type ContextPackage
} from "../context/index.js";
import { deduplicateAllFindings } from "../dedup.js";
import { runTypeScriptDiagnostics } from "../diagnostics/typescript.js";
import {
  evaluatePathFilter,
  isUnsafeRepoPath,
  normalizeRepoPath,
  type SkippedFile
} from "../diff/filter.js";
import { filterChangedFiles } from "../diff/filter.js";
import { parseUnifiedDiff } from "../diff/parser.js";
import { mapFindingsToChangedLines, type ReviewMode } from "../diff/review.js";
import type {
  ChangedFile,
  FileChangeType,
  PullRequestDiffStats
} from "../diff/types.js";
import { collectDeterministicFindings } from "../index.js";
import { applyCommentCap } from "../limits.js";
import {
  assessLimitedConfidence,
  calculatePrRisk,
  type PrRiskAssessment
} from "../risk.js";
import { calculateCodeStrength, type CodeStrengthScore } from "../scoring.js";
import type {
  Finding,
  FindingPresentationStats,
  LimitedConfidenceNotice,
  PrRiskLevel
} from "../types.js";

const JS_TS_REGEX = /\.(?:[cm]?[jt]sx?)$/i;
const DEPENDENCY_MANIFEST_BASENAMES = new Set([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml"
]);
const IGNORED_DEPENDENCY_DIR_REGEX =
  /(?:^|\/)(?:node_modules|dist|build|coverage|\.next|generated|vendor)\//i;

function isDependencyManifestOrLockfile(normPath: string): boolean {
  if (IGNORED_DEPENDENCY_DIR_REGEX.test(normPath)) {
    return false;
  }
  const baseName = normPath.split("/").pop() ?? "";
  return DEPENDENCY_MANIFEST_BASENAMES.has(baseName);
}

async function runExternalSafely(
  analyzer: ExternalAnalyzerName,
  fn: () => Promise<AnalyzerRunResult>
): Promise<AnalyzerRunResult> {
  const startMs = Date.now();
  try {
    return await fn();
  } catch (error) {
    return {
      analyzer,
      status: "error",
      findings: [],
      reason: redactSecretsFromError(
        error instanceof Error ? error.message : String(error)
      ),
      durationMs: Date.now() - startMs
    };
  }
}

export interface RepositoryReviewConfig {
  reviewMode?: ReviewMode | undefined;
  minConfidence?: number | string | null | undefined;
  unknownConfidencePolicy?: UnknownConfidencePolicy | undefined;
  maxComments?: number | string | null | undefined;
  tokenBudget?: number | undefined;
  ignorePatterns?: readonly string[] | undefined;
  includePatterns?: readonly string[] | undefined;
  enableTypeCheck?: boolean | undefined;
  enableAstContext?: boolean | undefined;
  analyzers?:
    | {
        semgrep?: SemgrepConfig | undefined;
        gitleaks?: GitleaksConfig | undefined;
        npmAudit?: NpmAuditConfig | undefined;
        osvScanner?: OsvScannerConfig | undefined;
      }
    | undefined;
}

export interface RepositoryReviewInput {
  repositoryId?: string | undefined;
  pullRequestId?: string | number | undefined;
  baseSha?: string | undefined;
  headSha?: string | undefined;
  diff: string;
  files: Readonly<Record<string, string>>;
  snapshotWarnings?: readonly string[] | undefined;
  config?: RepositoryReviewConfig | undefined;
}

export interface AiContextReviewRequest {
  filename: string;
  code: string;
  changedFile: ChangedFile;
  contextPackage: ContextPackage;
}

export interface AiContextReviewResult {
  status: "completed" | "skipped" | "unavailable";
  findings: Finding[];
  message: string;
}

export interface RepositoryReviewDependencies {
  aiReviewer?:
    | ((request: AiContextReviewRequest) => Promise<AiContextReviewResult>)
    | undefined;
}

export interface FileReviewStatus {
  path: string;
  changeType: FileChangeType;
  status: "reviewed" | "skipped" | "error";
  reason?: string | undefined;
  addedLinesCount: number;
  findingCount: number;
  preExistingExcludedCount: number;
}

export interface AnalyzerStatusSummary {
  analyzer: string;
  status: AnalyzerStatusState;
  findingCount: number;
  durationMs: number;
  reason?: string | undefined;
}

export interface FileContextSummary {
  filePath: string;
  tokenBudget: number;
  estimatedTokens: number;
  includedCount: number;
  excludedCount: number;
  redactedSecretsCount: number;
  callersCount: number;
  calleesCount: number;
  relatedTestsCount: number;
  unresolvedImportsCount: number;
}

export interface RepositoryReviewResult {
  repositoryId?: string | undefined;
  pullRequestId?: string | number | undefined;
  baseSha?: string | undefined;
  headSha?: string | undefined;
  reviewMode: ReviewMode;
  diffStats: PullRequestDiffStats;
  fileStatuses: FileReviewStatus[];
  skippedFiles: SkippedFile[];
  analyzerStatuses: AnalyzerStatusSummary[];
  contextSummaries: FileContextSummary[];
  findings: Finding[];
  allFindings: Finding[];
  preExistingFindingsCount: number;
  summary: string;
  prRisk: PrRiskLevel;
  riskAssessment: PrRiskAssessment;
  codeStrength: CodeStrengthScore;
  limitedConfidence?: LimitedConfidenceNotice | undefined;
  findingStats: FindingPresentationStats;
  aiReviewStatus: "completed" | "skipped" | "unavailable";
  aiReviewMessage: string;
  limitations: string[];
}

function redactSecretsFromError(msg: string): string {
  return msg
    .replace(/gsk_[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/ghp_[A-Za-z0-9]{10,}/g, "[REDACTED]");
}

/**
 * Execute the unified Phase 2 PR diff and repository intelligence pipeline.
 * Reuses all Phase 1 scoring, risk, ranking, confidence, deduplication, and cap modules.
 */
export async function reviewRepositoryDiff(
  input: RepositoryReviewInput,
  deps?: RepositoryReviewDependencies
): Promise<RepositoryReviewResult> {
  const cfg = input.config;
  const reviewMode: ReviewMode = cfg?.reviewMode ?? "changed-lines";
  const tokenBudget = cfg?.tokenBudget ?? 4000;
  const enableTypeCheck = cfg?.enableTypeCheck ?? true;
  const enableAstContext = cfg?.enableAstContext ?? true;

  // 1-2. Parse unified diff.
  const parsedDiff = parseUnifiedDiff(input.diff);

  // Normalize safe repository snapshot files.
  const safeFiles: Record<string, string> = {};
  const filteredScanFiles: Record<string, string> = {};
  for (const [rawPath, content] of Object.entries(input.files)) {
    if (isUnsafeRepoPath(rawPath).unsafe) continue;
    const norm = normalizeRepoPath(rawPath);
    safeFiles[norm] = content;

    const filterCheck = evaluatePathFilter(norm, {
      ignorePatterns: cfg?.ignorePatterns,
      includePatterns: cfg?.includePatterns
    });
    if (filterCheck.included || isDependencyManifestOrLockfile(norm)) {
      filteredScanFiles[norm] = content;
    }
  }

  // 3. Filter changed files.
  const { included: includedFiles, skipped: skippedFiles } = filterChangedFiles(
    parsedDiff.files,
    {
      ignorePatterns: cfg?.ignorePatterns,
      includePatterns: cfg?.includePatterns
    }
  );

  const limitations = new Set<string>();
  for (const snapshotWarning of input.snapshotWarnings ?? []) {
    limitations.add(snapshotWarning);
  }
  const analyzerStatuses: AnalyzerStatusSummary[] = [];
  const fileStatuses: FileReviewStatus[] = [];
  const contextSummaries: FileContextSummary[] = [];

  const changedFileByPath = new Map<string, ChangedFile>();
  for (const cf of includedFiles) {
    changedFileByPath.set(cf.path, cf);
  }

  // Track raw findings per analyzer before unified mapping & Phase 1 pipeline.
  const collectedFindings: Finding[] = [];
  let preExistingFindingsCount = 0;

  // 4-5. Run deterministic analysis on each included changed file.
  const detStartMs = Date.now();
  const perFileDetFindings = new Map<string, Finding[]>();
  const reviewedSourceByPath = new Map<string, string>();

  for (const changedFile of includedFiles) {
    const sourceCode = safeFiles[changedFile.path];
    if (sourceCode === undefined) {
      fileStatuses.push({
        path: changedFile.path,
        changeType: changedFile.changeType,
        status: "skipped",
        reason: "Changed file contents were not provided in repository snapshot.",
        addedLinesCount: changedFile.addedLines.length,
        findingCount: 0,
        preExistingExcludedCount: 0
      });
      continue;
    }

    reviewedSourceByPath.set(changedFile.path, sourceCode);

    if (!JS_TS_REGEX.test(changedFile.path)) {
      fileStatuses.push({
        path: changedFile.path,
        changeType: changedFile.changeType,
        status: "reviewed",
        reason:
          "Analyzed with applicable security/context checks (JS/TS syntax rules do not apply).",
        addedLinesCount: changedFile.addedLines.length,
        findingCount: 0,
        preExistingExcludedCount: 0
      });
      continue;
    }

    try {
      const det = collectDeterministicFindings({
        filename: changedFile.path,
        code: sourceCode
      });
      for (const lim of det.limitations) {
        limitations.add(lim);
      }

      const annotated = det.findings.map((f) => ({
        ...f,
        analyzer: f.analyzer ?? "deterministic"
      }));
      const mapped = mapFindingsToChangedLines(
        annotated,
        changedFile,
        reviewMode
      );

      perFileDetFindings.set(changedFile.path, mapped.findings);
      collectedFindings.push(...mapped.findings);
      preExistingFindingsCount += mapped.excludedPreExisting.length;

      fileStatuses.push({
        path: changedFile.path,
        changeType: changedFile.changeType,
        status: "reviewed",
        addedLinesCount: changedFile.addedLines.length,
        findingCount: mapped.findings.length,
        preExistingExcludedCount: mapped.excludedPreExisting.length
      });
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : "Deterministic analysis error";
      fileStatuses.push({
        path: changedFile.path,
        changeType: changedFile.changeType,
        status: "error",
        reason,
        addedLinesCount: changedFile.addedLines.length,
        findingCount: 0,
        preExistingExcludedCount: 0
      });
      limitations.add(`Skipped deterministic check on ${changedFile.path}: ${reason}`);
    }
  }

  analyzerStatuses.push({
    analyzer: "deterministic",
    status: "completed",
    findingCount: collectedFindings.length,
    durationMs: Date.now() - detStartMs
  });

  // 6. Full TypeScript project diagnostics where configured.
  const tsTargetPaths = includedFiles
    .filter((f) => JS_TS_REGEX.test(f.path) && safeFiles[f.path] !== undefined)
    .map((f) => f.path);

  const tsDiagResult = runTypeScriptDiagnostics({
    files: safeFiles,
    targetFiles: tsTargetPaths,
    config: {
      enabled: enableTypeCheck && tsTargetPaths.length > 0,
      ignorePatterns: cfg?.ignorePatterns
    }
  });

  for (const lim of tsDiagResult.limitations) {
    limitations.add(lim);
  }

  let tsMappedCount = 0;
  if (tsDiagResult.status === "completed") {
    for (const f of tsDiagResult.findings) {
      const cf = f.filePath ? changedFileByPath.get(f.filePath) : undefined;
      if (cf) {
        const mapped = mapFindingsToChangedLines([f], cf, reviewMode);
        collectedFindings.push(...mapped.findings);
        tsMappedCount += mapped.findings.length;
        preExistingFindingsCount += mapped.excludedPreExisting.length;
      } else {
        collectedFindings.push(f);
        tsMappedCount += 1;
      }
    }
  }

  analyzerStatuses.push({
    analyzer: "typescript",
    status: tsDiagResult.status,
    findingCount: tsMappedCount,
    durationMs: tsDiagResult.durationMs,
    ...(tsDiagResult.reason ? { reason: tsDiagResult.reason } : {})
  });

  // 7-8. Retrieve AST context and build token-budgeted ContextPackage per changed file.
  const contextByPath = new Map<string, ContextPackage>();
  const allSecretHints = extractSecretFindingsForContext(collectedFindings);

  for (const changedFile of includedFiles) {
    const sourceCode = reviewedSourceByPath.get(changedFile.path);
    if (sourceCode === undefined) continue;

    let astContext: AstContextResult | undefined;
    if (enableAstContext && JS_TS_REGEX.test(changedFile.path)) {
      astContext = retrieveAstContext({
        targetFilePath: changedFile.path,
        files: safeFiles,
        changedLines: changedFile.addedLines,
        config: {
          ignorePatterns: cfg?.ignorePatterns
        }
      });
      for (const lim of astContext.limitations) {
        limitations.add(lim);
      }
    }

    const pkg = buildContextPackage({
      changedFile,
      sourceCode,
      astContext,
      options: {
        tokenBudget,
        secretFindings: allSecretHints
      }
    });

    contextByPath.set(changedFile.path, pkg);
    contextSummaries.push({
      filePath: changedFile.path,
      tokenBudget: pkg.tokenBudget,
      estimatedTokens: pkg.estimatedTokens,
      includedCount: pkg.included.length,
      excludedCount: pkg.excluded.length,
      redactedSecretsCount: pkg.redactedSecretsCount,
      callersCount: astContext?.callers.length ?? 0,
      calleesCount: astContext?.callees.length ?? 0,
      relatedTestsCount: astContext?.relatedTests.length ?? 0,
      unresolvedImportsCount: astContext?.unresolvedImports.length ?? 0
    });
  }

  // 9-11. Run AI detector/validator/verifier via injected callback if provided.
  let aiReviewStatus: "completed" | "skipped" | "unavailable" = "skipped";
  let aiReviewMessage =
    "AI review was not configured for this repository diff run.";
  const aiStartMs = Date.now();
  let aiFindingCount = 0;

  if (deps?.aiReviewer) {
    const aiTargetFiles = includedFiles.filter(
      (f) =>
        JS_TS_REGEX.test(f.path) &&
        reviewedSourceByPath.get(f.path) !== undefined &&
        contextByPath.has(f.path)
    );

    if (aiTargetFiles.length === 0) {
      aiReviewStatus = "skipped";
      aiReviewMessage = "No eligible JS/TS changed files for AI review.";
    } else {
      let anyCompleted = false;
      let anyUnavailable = false;
      const statusMessages: string[] = [];

      for (const cf of aiTargetFiles) {
        const code = reviewedSourceByPath.get(cf.path)!;
        const contextPackage = contextByPath.get(cf.path)!;

        try {
          const aiRes = await deps.aiReviewer({
            filename: cf.path,
            code,
            changedFile: cf,
            contextPackage
          });

          if (aiRes.status === "completed") {
            anyCompleted = true;
            const annotatedAi = aiRes.findings.map((f) => ({
              ...f,
              filePath: f.filePath ?? cf.path,
              analyzer: f.analyzer ?? "ai"
            }));
            const mappedAi = mapFindingsToChangedLines(
              annotatedAi,
              cf,
              reviewMode
            );
            collectedFindings.push(...mappedAi.findings);
            aiFindingCount += mappedAi.findings.length;
            preExistingFindingsCount += mappedAi.excludedPreExisting.length;
          } else if (aiRes.status === "unavailable") {
            anyUnavailable = true;
            statusMessages.push(redactSecretsFromError(aiRes.message));
          } else {
            statusMessages.push(aiRes.message);
          }
        } catch (error) {
          anyUnavailable = true;
          const safeMsg = redactSecretsFromError(
            error instanceof Error ? error.message : String(error)
          );
          statusMessages.push(safeMsg);
        }
      }

      if (anyCompleted) {
        aiReviewStatus = "completed";
        aiReviewMessage = anyUnavailable
          ? `AI review partially completed with ${aiFindingCount} finding(s); some files failed.`
          : `AI review completed. Evaluated ${aiTargetFiles.length} file(s) with ${aiFindingCount} changed-line verified finding(s).`;
      } else if (anyUnavailable) {
        aiReviewStatus = "unavailable";
        aiReviewMessage =
          "AI review could not complete; showing deterministic and available analyzer findings.";
      } else {
        aiReviewStatus = "skipped";
        aiReviewMessage =
          statusMessages[0] ?? "AI review skipped (not configured).";
      }
    }
  }

  analyzerStatuses.push({
    analyzer: "ai",
    status: aiReviewStatus,
    findingCount: aiFindingCount,
    durationMs: Date.now() - aiStartMs,
    reason: aiReviewMessage
  });

  // 12. Run optional external security analyzers (only when explicitly enabled or runner supplied).
  const extCfg = cfg?.analyzers;
  const externalRuns = await Promise.all([
    extCfg?.semgrep?.enabled || extCfg?.semgrep?.runner
      ? runExternalSafely("semgrep", () =>
          runSemgrepAnalyzer(filteredScanFiles, extCfg.semgrep)
        )
      : Promise.resolve({
          analyzer: "semgrep" as const,
          status: "skipped" as const,
          findings: [],
          reason: "Semgrep optional analyzer not enabled.",
          durationMs: 0
        }),
    extCfg?.gitleaks?.enabled || extCfg?.gitleaks?.runner
      ? runExternalSafely("gitleaks", () =>
          runGitleaksAnalyzer(filteredScanFiles, extCfg.gitleaks)
        )
      : Promise.resolve({
          analyzer: "gitleaks" as const,
          status: "skipped" as const,
          findings: [],
          reason: "Gitleaks optional analyzer not enabled.",
          durationMs: 0
        }),
    extCfg?.npmAudit?.enabled || extCfg?.npmAudit?.runner
      ? runExternalSafely("npm-audit", () =>
          runNpmAuditAnalyzer(filteredScanFiles, extCfg.npmAudit)
        )
      : Promise.resolve({
          analyzer: "npm-audit" as const,
          status: "skipped" as const,
          findings: [],
          reason: "npm audit optional analyzer not enabled.",
          durationMs: 0
        }),
    extCfg?.osvScanner?.enabled || extCfg?.osvScanner?.runner
      ? runExternalSafely("osv-scanner", () =>
          runOsvScannerAnalyzer(filteredScanFiles, extCfg.osvScanner)
        )
      : Promise.resolve({
          analyzer: "osv-scanner" as const,
          status: "skipped" as const,
          findings: [],
          reason: "OSV-Scanner optional analyzer not enabled.",
          durationMs: 0
        })
  ]);

  for (const run of externalRuns) {
    let addedForTool = 0;
    if (run.status === "completed") {
      for (const f of run.findings) {
        if (run.analyzer === "npm-audit" || run.analyzer === "osv-scanner") {
          collectedFindings.push(f);
          addedForTool += 1;
          continue;
        }
        const cf = f.filePath ? changedFileByPath.get(f.filePath) : undefined;
        if (cf) {
          const mapped = mapFindingsToChangedLines([f], cf, reviewMode);
          collectedFindings.push(...mapped.findings);
          addedForTool += mapped.findings.length;
          preExistingFindingsCount += mapped.excludedPreExisting.length;
        }
      }
    } else if (run.status === "unavailable" || run.status === "error") {
      limitations.add(
        `${run.analyzer} was ${run.status}: ${run.reason ?? "unavailable"}`
      );
    }

    analyzerStatuses.push({
      analyzer: run.analyzer,
      status: run.status,
      findingCount: addedForTool,
      durationMs: run.durationMs,
      ...(run.reason ? { reason: run.reason } : {})
    });
  }

  // 13-19. Merge, attach optional repo/PR IDs, deduplicate, confidence filter, risk, score, rank, and cap.
  const enrichedFindings: Finding[] = collectedFindings.map((f) => ({
    ...f,
    ...(input.repositoryId !== undefined
      ? { repositoryId: input.repositoryId }
      : {}),
    ...(input.pullRequestId !== undefined
      ? { pullRequestId: input.pullRequestId }
      : {})
  }));

  const deduped = deduplicateAllFindings(enrichedFindings);
  const confidenceFiltered = filterFindingsByConfidence(deduped.findings, {
    minConfidence: cfg?.minConfidence,
    unknownConfidencePolicy: cfg?.unknownConfidencePolicy
  });

  const accepted = confidenceFiltered.accepted;

  const riskAssessment = calculatePrRisk(accepted);
  const codeStrength = calculateCodeStrength(accepted, {
    metrics:
      tsDiagResult.status === "completed"
        ? {
            typeSafety: {
              fullTypeCheck: tsDiagResult.fullTypeCheck,
              errorCount: tsDiagResult.errorCount
            }
          }
        : undefined
  });

  const limitedConfidence = assessLimitedConfidence({
    findings: accepted,
    aiReviewStatus,
    aiReviewMessage,
    analyzerStatuses,
    typeCheckIncompleteReasons:
      tsDiagResult.status === "completed"
        ? tsDiagResult.incompleteReasons
        : tsDiagResult.status === "error"
          ? ["error"]
          : [],
    snapshotWarnings: input.snapshotWarnings,
    unmeasuredDimensions: codeStrength.unmeasuredDimensions
  });

  if (limitedConfidence.active) {
    limitations.add(limitedConfidence.summary);
  }

  const capped = applyCommentCap(accepted, {
    maxComments: cfg?.maxComments
  });

  // Update per-file finding counts from final accepted findings.
  const finalCountByFile = new Map<string, number>();
  for (const f of capped.allFindings) {
    if (f.filePath) {
      finalCountByFile.set(
        f.filePath,
        (finalCountByFile.get(f.filePath) ?? 0) + 1
      );
    }
  }
  for (const fsEntry of fileStatuses) {
    if (fsEntry.status === "reviewed") {
      fsEntry.findingCount = finalCountByFile.get(fsEntry.path) ?? 0;
    }
  }

  if (capped.truncated) {
    limitations.add(
      `Showing top ${capped.presentedFindings.length} of ${capped.totalCount} findings due to comment cap (${capped.maxComments}).`
    );
  }

  const highOrCritical = capped.allFindings.filter(
    (f) => f.severity === "Critical" || f.severity === "High"
  );
  const medium = capped.allFindings.filter((f) => f.severity === "Medium");

  const summary =
    capped.allFindings.length === 0
      ? `Reviewed ${includedFiles.length} changed file(s) in ${reviewMode} mode with 0 findings. Code Strength Score: ${codeStrength.score}/100.`
      : `Reviewed ${includedFiles.length} changed file(s) in ${reviewMode} mode: found ${capped.allFindings.length} issue(s) (${highOrCritical.length} high/critical, ${medium.length} medium). Code Strength Score: ${codeStrength.score}/100.`;

  return {
    ...(input.repositoryId !== undefined
      ? { repositoryId: input.repositoryId }
      : {}),
    ...(input.pullRequestId !== undefined
      ? { pullRequestId: input.pullRequestId }
      : {}),
    ...(input.baseSha !== undefined ? { baseSha: input.baseSha } : {}),
    ...(input.headSha !== undefined ? { headSha: input.headSha } : {}),
    reviewMode,
    diffStats: parsedDiff.stats,
    fileStatuses,
    skippedFiles,
    analyzerStatuses,
    contextSummaries,
    findings: capped.presentedFindings,
    allFindings: capped.allFindings,
    preExistingFindingsCount,
    summary,
    prRisk: riskAssessment.level,
    riskAssessment,
    codeStrength,
    limitedConfidence,
    findingStats: {
      totalCount: capped.totalCount,
      presentedCount: capped.presentedFindings.length,
      omittedCount: capped.omittedFindings.length,
      maxComments: capped.maxComments,
      truncated: capped.truncated,
      filteredByConfidenceCount: confidenceFiltered.filteredOut.length,
      duplicatesRemovedCount: deduped.duplicatesRemoved
    },
    aiReviewStatus,
    aiReviewMessage,
    limitations: [...limitations]
  };
}
