import type { Finding, Severity } from "@review-bot/review-engine";
import type {
  BenchmarkCase,
  BenchmarkCategory,
  BenchmarkLanguage,
  ExpectedFinding
} from "./schema.js";

export interface ClassificationMetrics {
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  trueNegatives: number;
  /** TP / (TP + FP), or null if no findings were reported. */
  precision: number | null;
  /** TP / (TP + FN), or null if no findings were expected. */
  recall: number | null;
  /** 2*P*R / (P+R), or null if undefined. */
  f1: number | null;
  /** TP_ch / (TP_ch + FP_ch) for Critical/High findings, or null if none reported. */
  criticalHighPrecision: number | null;
  /** FP / (FP + TN), or null if no negative cases exist. */
  falsePositiveRate: number | null;
  /** FN / (FN + TP), or null if no positive expectations exist. */
  falseNegativeRate: number | null;
  /** Exact severity match ratio across matched true positives, or null if TP == 0. */
  severityAccuracy: number | null;
  /** Exact affected-line hit ratio across matched true positives, or null if TP == 0. */
  lineLocalizationAccuracy: number | null;
  criticalMissedCount: number;
  criticalExpectedCount: number;
  highExpectedCount: number;
  severityMismatches: Array<{
    caseId: string;
    expectedId: string;
    ruleId: string;
    expectedSeverity: Severity;
    actualSeverity: Severity;
  }>;
}

export interface MatchedPair {
  expected: ExpectedFinding;
  actual: Finding;
  exactLineMatch: boolean;
  exactSeverityMatch: boolean;
}

export interface CaseEvaluationOutcome {
  caseId: string;
  language: BenchmarkLanguage;
  category: BenchmarkCategory;
  filename: string;
  deterministicSupported: boolean;
  matched: MatchedPair[];
  falsePositives: Finding[];
  falseNegatives: ExpectedFinding[];
  isNegativeCase: boolean;
  trueNegative: boolean;
}

export function safeRatio(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return null;
  }
  return Number((numerator / denominator).toFixed(4));
}

function lineDistance(actualLine: number, affectedLines: readonly number[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (const target of affectedLines) {
    const dist = Math.abs(actualLine - target);
    if (dist < best) best = dist;
  }
  return best;
}

function ruleMatchesHints(finding: Finding, hints: readonly string[]): boolean {
  if (hints.length === 0) return true;
  const hay = [
    finding.ruleId,
    finding.title,
    finding.category ?? "",
    finding.explanation
  ]
    .join(" ")
    .toLowerCase();
  return hints.some((hint) => hay.includes(hint.toLowerCase()));
}

/**
 * Greedy 1-to-1 matching of actual findings against reportable expected findings.
 * Prefers exact line matches and rule-hint matches so one finding cannot satisfy
 * two expectations, and duplicate extra findings count honestly as false positives.
 */
export function matchFindingsToExpectations(
  expectedFindings: readonly ExpectedFinding[],
  actualFindings: readonly Finding[]
): {
  matched: MatchedPair[];
  falsePositives: Finding[];
  falseNegatives: ExpectedFinding[];
} {
  const reportable = expectedFindings.filter((ef) => ef.shouldReport);
  const candidates: Array<{
    expIdx: number;
    actIdx: number;
    score: number;
    exactLineMatch: boolean;
    exactSeverityMatch: boolean;
  }> = [];

  for (let expIdx = 0; expIdx < reportable.length; expIdx += 1) {
    const ef = reportable[expIdx]!;
    for (let actIdx = 0; actIdx < actualFindings.length; actIdx += 1) {
      const af = actualFindings[actIdx]!;
      const dist = lineDistance(af.line, ef.affectedLines);
      if (dist > ef.lineTolerance) continue;

      const hintHit = ruleMatchesHints(af, ef.ruleHints);
      // Require hint match when hints are specified AND line is not exact.
      if (ef.ruleHints.length > 0 && !hintHit && dist > 0) continue;
      // Even on exact line, avoid matching completely unrelated rule types when hints exist.
      if (ef.ruleHints.length > 0 && !hintHit) continue;

      const exactLineMatch = ef.affectedLines.includes(af.line);
      const exactSeverityMatch = af.severity === ef.expectedSeverity;
      const score =
        (hintHit ? 100 : 0) +
        (exactLineMatch ? 20 : Math.max(0, 10 - dist * 2)) +
        (exactSeverityMatch ? 5 : 0);

      candidates.push({
        expIdx,
        actIdx,
        score,
        exactLineMatch,
        exactSeverityMatch
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  const usedExp = new Set<number>();
  const usedAct = new Set<number>();
  const matched: MatchedPair[] = [];

  for (const cand of candidates) {
    if (usedExp.has(cand.expIdx) || usedAct.has(cand.actIdx)) continue;
    usedExp.add(cand.expIdx);
    usedAct.add(cand.actIdx);
    matched.push({
      expected: reportable[cand.expIdx]!,
      actual: actualFindings[cand.actIdx]!,
      exactLineMatch: cand.exactLineMatch,
      exactSeverityMatch: cand.exactSeverityMatch
    });
  }

  const falsePositives = actualFindings.filter((_, idx) => !usedAct.has(idx));
  const falseNegatives = reportable.filter((_, idx) => !usedExp.has(idx));
  return { matched, falsePositives, falseNegatives };
}

export function evaluateCaseFindings(
  benchmarkCase: BenchmarkCase,
  actualFindings: readonly Finding[]
): CaseEvaluationOutcome {
  const reportableCount = benchmarkCase.expectedFindings.filter(
    (ef) => ef.shouldReport
  ).length;
  const isNegativeCase = reportableCount === 0;
  const { matched, falsePositives, falseNegatives } = matchFindingsToExpectations(
    benchmarkCase.expectedFindings,
    actualFindings
  );
  return {
    caseId: benchmarkCase.id,
    language: benchmarkCase.language,
    category: benchmarkCase.category,
    filename: benchmarkCase.filename,
    deterministicSupported: benchmarkCase.deterministicSupported,
    matched,
    falsePositives,
    falseNegatives,
    isNegativeCase,
    trueNegative: isNegativeCase && falsePositives.length === 0
  };
}

export function computeClassificationMetrics(
  outcomes: readonly CaseEvaluationOutcome[]
): ClassificationMetrics {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let tpCritHigh = 0;
  let fpCritHigh = 0;
  let exactSeverityHits = 0;
  let exactLineHits = 0;
  let criticalMissedCount = 0;
  let criticalExpectedCount = 0;
  let highExpectedCount = 0;
  const severityMismatches: ClassificationMetrics["severityMismatches"] = [];

  for (const outcome of outcomes) {
    tp += outcome.matched.length;
    fp += outcome.falsePositives.length;
    fn += outcome.falseNegatives.length;
    if (outcome.trueNegative) tn += 1;

    for (const pair of outcome.matched) {
      if (pair.expected.expectedSeverity === "Critical") criticalExpectedCount += 1;
      if (pair.expected.expectedSeverity === "High") highExpectedCount += 1;
      if (
        pair.actual.severity === "Critical" ||
        pair.actual.severity === "High"
      ) {
        tpCritHigh += 1;
      }
      if (pair.exactLineMatch) exactLineHits += 1;
      if (pair.exactSeverityMatch) {
        exactSeverityHits += 1;
      } else {
        severityMismatches.push({
          caseId: outcome.caseId,
          expectedId: pair.expected.id,
          ruleId: pair.actual.ruleId,
          expectedSeverity: pair.expected.expectedSeverity,
          actualSeverity: pair.actual.severity
        });
      }
    }

    for (const missed of outcome.falseNegatives) {
      if (missed.expectedSeverity === "Critical") {
        criticalExpectedCount += 1;
        criticalMissedCount += 1;
      } else if (missed.expectedSeverity === "High") {
        highExpectedCount += 1;
      }
    }

    for (const extra of outcome.falsePositives) {
      if (extra.severity === "Critical" || extra.severity === "High") {
        fpCritHigh += 1;
      }
    }
  }

  const precision = safeRatio(tp, tp + fp);
  const recall = safeRatio(tp, tp + fn);
  const f1 =
    precision !== null && recall !== null && precision + recall > 0
      ? Number(((2 * precision * recall) / (precision + recall)).toFixed(4))
      : null;

  return {
    truePositives: tp,
    falsePositives: fp,
    falseNegatives: fn,
    trueNegatives: tn,
    precision,
    recall,
    f1,
    criticalHighPrecision: safeRatio(tpCritHigh, tpCritHigh + fpCritHigh),
    falsePositiveRate: safeRatio(fp, fp + tn),
    falseNegativeRate: safeRatio(fn, fn + tp),
    severityAccuracy: safeRatio(exactSeverityHits, tp),
    lineLocalizationAccuracy: safeRatio(exactLineHits, tp),
    criticalMissedCount,
    criticalExpectedCount,
    highExpectedCount,
    severityMismatches
  };
}

export function groupMetricsBy<K extends string>(
  outcomes: readonly CaseEvaluationOutcome[],
  keyFn: (outcome: CaseEvaluationOutcome) => K
): Record<string, ClassificationMetrics> {
  const buckets = new Map<string, CaseEvaluationOutcome[]>();
  for (const outcome of outcomes) {
    const key = keyFn(outcome);
    const list = buckets.get(key) ?? [];
    list.push(outcome);
    buckets.set(key, list);
  }
  const result: Record<string, ClassificationMetrics> = {};
  for (const [key, list] of [...buckets.entries()].sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    result[key] = computeClassificationMetrics(list);
  }
  return result;
}

export function computeLatencyStats(durationsMs: readonly number[]): {
  totalDurationMs: number;
  meanLatencyMs: number | null;
  medianLatencyMs: number | null;
  p95LatencyMs: number | null;
} {
  if (durationsMs.length === 0) {
    return {
      totalDurationMs: 0,
      meanLatencyMs: null,
      medianLatencyMs: null,
      p95LatencyMs: null
    };
  }
  const sorted = [...durationsMs].sort((a, b) => a - b);
  const total = sorted.reduce((acc, v) => acc + v, 0);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1
      ? sorted[mid]!
      : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const p95Idx = Math.min(
    sorted.length - 1,
    Math.ceil(sorted.length * 0.95) - 1
  );
  return {
    totalDurationMs: Number(total.toFixed(2)),
    meanLatencyMs: Number((total / sorted.length).toFixed(2)),
    medianLatencyMs: Number(median.toFixed(2)),
    p95LatencyMs: Number(sorted[p95Idx]!.toFixed(2))
  };
}
