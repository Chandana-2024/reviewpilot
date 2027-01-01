import type { ClassificationMetrics } from "./metrics.js";
import type { BenchmarkThresholds } from "./schema.js";

export interface RegressionViolation {
  check: string;
  actual: number | null;
  limit: number;
  baseline?: number | null | undefined;
  message: string;
}

export interface RegressionEvaluationResult {
  passed: boolean;
  violations: RegressionViolation[];
  skippedChecks: string[];
}

export function evaluateRegressionThresholds(params: {
  current: ClassificationMetrics;
  thresholds: BenchmarkThresholds;
  baseline?: ClassificationMetrics | null | undefined;
}): RegressionEvaluationResult {
  const { current, thresholds, baseline } = params;
  const violations: RegressionViolation[] = [];
  const skippedChecks: string[] = [];

  const checkMin = (
    name: string,
    actual: number | null,
    limit: number | undefined
  ) => {
    if (limit === undefined) return;
    if (actual === null) {
      skippedChecks.push(`${name}: skipped (metric is undefined / null)`);
      return;
    }
    if (actual < limit) {
      violations.push({
        check: name,
        actual,
        limit,
        message: `${name} (${actual}) fell below minimum threshold (${limit}).`
      });
    }
  };

  const checkMax = (
    name: string,
    actual: number | null,
    limit: number | undefined
  ) => {
    if (limit === undefined) return;
    if (actual === null) {
      skippedChecks.push(`${name}: skipped (metric is undefined / null)`);
      return;
    }
    if (actual > limit) {
      violations.push({
        check: name,
        actual,
        limit,
        message: `${name} (${actual}) exceeded maximum threshold (${limit}).`
      });
    }
  };

  checkMin("minPrecision", current.precision, thresholds.minPrecision);
  checkMin("minRecall", current.recall, thresholds.minRecall);
  checkMin("minF1", current.f1, thresholds.minF1);
  checkMax(
    "maxFalsePositiveRate",
    current.falsePositiveRate,
    thresholds.maxFalsePositiveRate
  );
  checkMax(
    "maxCriticalMissed",
    current.criticalMissedCount,
    thresholds.maxCriticalMissed
  );
  checkMin(
    "minSeverityAccuracy",
    current.severityAccuracy,
    thresholds.minSeverityAccuracy
  );

  if (baseline) {
    const checkMaxDrop = (
      name: string,
      currVal: number | null,
      baseVal: number | null,
      maxDrop: number | undefined
    ) => {
      if (maxDrop === undefined) return;
      if (currVal === null || baseVal === null) {
        skippedChecks.push(`${name}: skipped (current or baseline metric is null)`);
        return;
      }
      const drop = Number((baseVal - currVal).toFixed(4));
      if (drop > maxDrop) {
        violations.push({
          check: name,
          actual: currVal,
          limit: maxDrop,
          baseline: baseVal,
          message: `${name}: dropped by ${drop} (${baseVal} -> ${currVal}), exceeding max allowed drop (${maxDrop}).`
        });
      }
    };

    checkMaxDrop(
      "maxPrecisionDrop",
      current.precision,
      baseline.precision,
      thresholds.maxPrecisionDrop
    );
    checkMaxDrop(
      "maxRecallDrop",
      current.recall,
      baseline.recall,
      thresholds.maxRecallDrop
    );
    checkMaxDrop(
      "maxSeverityAccuracyDrop",
      current.severityAccuracy,
      baseline.severityAccuracy,
      thresholds.maxSeverityAccuracyDrop
    );

    if (thresholds.maxFalsePositiveRateIncrease !== undefined) {
      if (
        current.falsePositiveRate === null ||
        baseline.falsePositiveRate === null
      ) {
        skippedChecks.push(
          "maxFalsePositiveRateIncrease: skipped (current or baseline metric is null)"
        );
      } else {
        const increase = Number(
          (current.falsePositiveRate - baseline.falsePositiveRate).toFixed(4)
        );
        if (increase > thresholds.maxFalsePositiveRateIncrease) {
          violations.push({
            check: "maxFalsePositiveRateIncrease",
            actual: current.falsePositiveRate,
            limit: thresholds.maxFalsePositiveRateIncrease,
            baseline: baseline.falsePositiveRate,
            message: `maxFalsePositiveRateIncrease: increased by ${increase} (${baseline.falsePositiveRate} -> ${current.falsePositiveRate}), exceeding max allowed increase (${thresholds.maxFalsePositiveRateIncrease}).`
          });
        }
      }
    }
  }

  return {
    passed: violations.length === 0,
    violations,
    skippedChecks
  };
}
