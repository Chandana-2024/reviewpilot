import { performance } from "node:perf_hooks";
import {
  collectDeterministicFindings,
  finalizeReview,
  type Finding,
  type ReviewOptions
} from "@review-bot/review-engine";
import {
  AI_REVIEW_PROMPT_VERSION,
  reviewWithAi
} from "../ai-review.js";
import { validateAiEvidence } from "../ai-evidence-validator.js";
import {
  AI_VERIFIER_PROMPT_VERSION,
  verifyAiFindings
} from "../ai-verifier.js";
import {
  calculateEstimatedCostUsd,
  loadLlmPricingFromEnv,
  type LlmTokenPricing
} from "../db/review-usage-repository.js";
import {
  loadLlmConfigFromEnv,
  resolveLlmProvider,
  type LlmProvider,
  type LlmUsageEvent
} from "../llm/index.js";
import {
  computeClassificationMetrics,
  computeLatencyStats,
  evaluateCaseFindings,
  groupMetricsBy,
  type CaseEvaluationOutcome,
  type ClassificationMetrics
} from "./metrics.js";
import {
  evaluateRegressionThresholds,
  type RegressionEvaluationResult
} from "./regression.js";
import {
  BenchmarkDatasetSchema,
  type BenchmarkDataset,
  type BenchmarkMode,
  type BenchmarkThresholds
} from "./schema.js";

export interface RunBenchmarkOptions {
  dataset: BenchmarkDataset;
  mode: BenchmarkMode;
  provider?: LlmProvider | undefined;
  detectorModel?: string | undefined;
  verifierModel?: string | undefined;
  pricing?: LlmTokenPricing | null | undefined;
  reviewOptions?: ReviewOptions | undefined;
  thresholds?: BenchmarkThresholds | undefined;
  baselineMetrics?: ClassificationMetrics | null | undefined;
  now?: (() => Date) | undefined;
}

export interface FalsePositiveExample {
  caseId: string;
  language: string;
  category: string;
  filename: string;
  line: number;
  ruleId: string;
  severity: string;
  title: string;
  source: string;
}

export interface FalseNegativeExample {
  caseId: string;
  language: string;
  category: string;
  filename: string;
  affectedLines: number[];
  expectedSeverity: string;
  deterministicSupported: boolean;
  expectedExplanation: string;
}

export interface BenchmarkReport {
  datasetVersion: string;
  datasetSize: number;
  mode: BenchmarkMode;
  isRealLlmEvaluation: boolean;
  modelName: string;
  promptVersion: string;
  evaluatedAt: string;
  overall: ClassificationMetrics;
  deterministicSubsetCount: number;
  deterministicSubsetMetrics: ClassificationMetrics;
  stages: {
    detector: {
      findingCount: number;
      metrics: ClassificationMetrics;
    };
    verifier: {
      verifiedCount: number;
      rejectedCount: number;
      uncertainCount: number;
      unavailableCount: number;
      removedFalsePositivesCount: number;
      removedValidFindingsCount: number;
      netImpact: "improved" | "regressed" | "neutral" | "not_applicable";
    };
    final: {
      findingCount: number;
      metrics: ClassificationMetrics;
    };
  };
  byLanguage: Record<string, ClassificationMetrics>;
  byCategory: Record<string, ClassificationMetrics>;
  falsePositiveExamples: FalsePositiveExample[];
  falseNegativeExamples: FalseNegativeExample[];
  runtime: {
    totalDurationMs: number;
    meanLatencyMs: number | null;
    medianLatencyMs: number | null;
    p95LatencyMs: number | null;
  };
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    estimatedCostUsd: number | null;
  };
  caseErrors: Array<{ caseId: string; stage: string; message: string }>;
  regression?: RegressionEvaluationResult | undefined;
}

export async function runBenchmark(
  options: RunBenchmarkOptions
): Promise<BenchmarkReport> {
  const dataset = BenchmarkDatasetSchema.parse(options.dataset);
  const now = options.now ?? (() => new Date());
  const llmConfig = loadLlmConfigFromEnv();
  const mode = options.mode;

  let provider: LlmProvider | undefined = options.provider;
  if (mode === "live" && !provider) {
    if (!process.env.GROQ_API_KEY?.trim() && llmConfig.provider === "groq") {
      throw new Error(
        "Live benchmark mode requires GROQ_API_KEY or an explicit LlmProvider."
      );
    }
    provider = resolveLlmProvider(llmConfig.provider);
  }
  if (mode === "fixture" && !provider) {
    throw new Error("Fixture benchmark mode requires an injected LlmProvider.");
  }

  const detectorModel =
    mode === "deterministic"
      ? "none"
      : (options.detectorModel?.trim() || llmConfig.detectorModel);
  const verifierModel =
    mode === "deterministic"
      ? "none"
      : (options.verifierModel?.trim() || llmConfig.verifierModel);
  const pricing =
    options.pricing !== undefined ? options.pricing : loadLlmPricingFromEnv();

  const reviewOptions: ReviewOptions = {
    minConfidence: 0.5,
    maxComments: 50,
    ...options.reviewOptions
  };

  const finalOutcomes: CaseEvaluationOutcome[] = [];
  const detectorOutcomes: CaseEvaluationOutcome[] = [];
  const durationsMs: number[] = [];
  const caseErrors: BenchmarkReport["caseErrors"] = [];

  let detectorFindingCount = 0;
  let finalFindingCount = 0;
  let verifiedCount = 0;
  let rejectedCount = 0;
  let uncertainCount = 0;
  let unavailableCount = 0;
  let removedFalsePositivesCount = 0;
  let removedValidFindingsCount = 0;

  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let totalTokens: number | null = null;

  const recordUsage = (event: LlmUsageEvent) => {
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
  };

  for (const benchmarkCase of dataset.cases) {
    const startMs = performance.now();
    const deterministic = collectDeterministicFindings({
      filename: benchmarkCase.filename,
      code: benchmarkCase.code
    });

    let detectorAccepted: Finding[] = [];
    let verifiedAiFindings: Finding[] = [];

    if (mode !== "deterministic" && provider) {
      try {
        const rawAi = await reviewWithAi(
          benchmarkCase.filename,
          benchmarkCase.code,
          {
            provider,
            model: detectorModel,
            promptVersion: AI_REVIEW_PROMPT_VERSION,
            onUsage: recordUsage
          }
        );
        const validated = validateAiEvidence(rawAi, benchmarkCase.code);
        detectorAccepted = validated.accepted;
      } catch (err) {
        unavailableCount += 1;
        caseErrors.push({
          caseId: benchmarkCase.id,
          stage: "detector",
          message: err instanceof Error ? err.message : String(err)
        });
      }

      if (detectorAccepted.length > 0) {
        // Measure detector stage quality against ground truth BEFORE verification
        const detEval = evaluateCaseFindings(benchmarkCase, detectorAccepted);
        const detMatchedIds = new Set(detEval.matched.map((m) => m.actual.id));

        const verified = await verifyAiFindings(
          detectorAccepted,
          benchmarkCase.code,
          {
            provider,
            model: verifierModel,
            promptVersion: AI_VERIFIER_PROMPT_VERSION,
            onUsage: recordUsage
          }
        );

        for (const vf of verified) {
          const wasValidTp = detMatchedIds.has(vf.id);
          if (vf.verificationStatus === "verified") {
            verifiedCount += 1;
            verifiedAiFindings.push(vf);
          } else if (vf.verificationStatus === "rejected") {
            rejectedCount += 1;
            if (wasValidTp) removedValidFindingsCount += 1;
            else removedFalsePositivesCount += 1;
          } else if (vf.verificationStatus === "uncertain") {
            uncertainCount += 1;
            if (wasValidTp) removedValidFindingsCount += 1;
            else removedFalsePositivesCount += 1;
          } else {
            unavailableCount += 1;
          }
        }
      }
    }

    const detectorCombined =
      mode === "deterministic"
        ? finalizeReview(
            {
              filename: benchmarkCase.filename,
              linesReviewed: deterministic.linesReviewed,
              limitations: deterministic.limitations,
              deterministicFindings: deterministic.findings,
              aiFindings: []
            },
            reviewOptions
          ).findings
        : detectorAccepted;

    const finalized = finalizeReview(
      {
        filename: benchmarkCase.filename,
        linesReviewed: deterministic.linesReviewed,
        limitations: deterministic.limitations,
        deterministicFindings: deterministic.findings,
        aiFindings: verifiedAiFindings
      },
      reviewOptions
    );

    const elapsedMs = performance.now() - startMs;
    durationsMs.push(elapsedMs);

    detectorFindingCount += detectorCombined.length;
    finalFindingCount += finalized.findings.length;

    detectorOutcomes.push(evaluateCaseFindings(benchmarkCase, detectorCombined));
    finalOutcomes.push(evaluateCaseFindings(benchmarkCase, finalized.findings));
  }

  const overall = computeClassificationMetrics(finalOutcomes);
  const detSubsetOutcomes = finalOutcomes.filter((o) => o.deterministicSupported);
  const deterministicSubsetMetrics =
    computeClassificationMetrics(detSubsetOutcomes);
  const detectorMetrics = computeClassificationMetrics(detectorOutcomes);

  const netImpact: BenchmarkReport["stages"]["verifier"]["netImpact"] =
    mode === "deterministic"
      ? "not_applicable"
      : removedFalsePositivesCount > removedValidFindingsCount
        ? "improved"
        : removedValidFindingsCount > removedFalsePositivesCount
          ? "regressed"
          : "neutral";

  const falsePositiveExamples: FalsePositiveExample[] = [];
  const falseNegativeExamples: FalseNegativeExample[] = [];

  for (const outcome of finalOutcomes) {
    for (const fp of outcome.falsePositives) {
      falsePositiveExamples.push({
        caseId: outcome.caseId,
        language: outcome.language,
        category: outcome.category,
        filename: outcome.filename,
        line: fp.line,
        ruleId: fp.ruleId,
        severity: fp.severity,
        title: fp.title,
        source: fp.source
      });
    }
    for (const fn of outcome.falseNegatives) {
      falseNegativeExamples.push({
        caseId: outcome.caseId,
        language: outcome.language,
        category: outcome.category,
        filename: outcome.filename,
        affectedLines: fn.affectedLines,
        expectedSeverity: fn.expectedSeverity,
        deterministicSupported: outcome.deterministicSupported,
        expectedExplanation: fn.expectedExplanation
      });
    }
  }

  const regression = options.thresholds
    ? evaluateRegressionThresholds({
        current:
          mode === "deterministic" ? deterministicSubsetMetrics : overall,
        thresholds: options.thresholds,
        baseline: options.baselineMetrics
      })
    : undefined;

  return {
    datasetVersion: dataset.datasetVersion,
    datasetSize: dataset.cases.length,
    mode,
    isRealLlmEvaluation: mode === "live",
    modelName:
      mode === "deterministic"
        ? "deterministic-only"
        : detectorModel === verifierModel
          ? detectorModel
          : `detector:${detectorModel} / verifier:${verifierModel}`,
    promptVersion:
      mode === "deterministic"
        ? "deterministic-only"
        : `${AI_REVIEW_PROMPT_VERSION} + ${AI_VERIFIER_PROMPT_VERSION}`,
    evaluatedAt: now().toISOString(),
    overall,
    deterministicSubsetCount: detSubsetOutcomes.length,
    deterministicSubsetMetrics,
    stages: {
      detector: {
        findingCount: detectorFindingCount,
        metrics: detectorMetrics
      },
      verifier: {
        verifiedCount,
        rejectedCount,
        uncertainCount,
        unavailableCount,
        removedFalsePositivesCount,
        removedValidFindingsCount,
        netImpact
      },
      final: {
        findingCount: finalFindingCount,
        metrics: overall
      }
    },
    byLanguage: groupMetricsBy(finalOutcomes, (o) => o.language),
    byCategory: groupMetricsBy(finalOutcomes, (o) => o.category),
    falsePositiveExamples,
    falseNegativeExamples,
    runtime: computeLatencyStats(durationsMs),
    usage: {
      inputTokens,
      outputTokens,
      totalTokens,
      estimatedCostUsd: calculateEstimatedCostUsd(
        inputTokens,
        outputTokens,
        pricing
      )
    },
    caseErrors,
    ...(regression ? { regression } : {})
  };
}
