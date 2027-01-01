import type { Finding, Severity } from "./types.js";

export type CodeStrengthDimensionId =
  | "correctness"
  | "security"
  | "reliability"
  | "testing"
  | "maintainability"
  | "performance"
  | "typeSafety";

export interface TestingMetricsInput {
  coveragePercent?: number | undefined;
  testsPassed?: boolean | undefined;
  testCount?: number | undefined;
}

export interface PerformanceMetricsInput {
  measured: boolean;
  score?: number | undefined;
}

export interface TypeSafetyMetricsInput {
  fullTypeCheck: boolean;
  errorCount?: number | undefined;
}

export interface ReliabilityMetricsInput {
  measured: boolean;
  score?: number | undefined;
}

export interface CodeStrengthMetrics {
  testing?: TestingMetricsInput | undefined;
  performance?: PerformanceMetricsInput | undefined;
  typeSafety?: TypeSafetyMetricsInput | undefined;
  reliability?: ReliabilityMetricsInput | undefined;
}

export interface CodeStrengthOptions {
  metrics?: CodeStrengthMetrics | undefined;
}

export interface CodeStrengthDimension {
  id: CodeStrengthDimensionId;
  label: string;
  /** Weight as a percentage out of 100 (all 7 sum to 100). */
  weight: number;
  /** Score in [0, 100] when measured, or null when unavailable. */
  score: number | null;
  status: "measured" | "unavailable";
  penalty: number;
  findingCount: number;
  reason: string;
}

export interface CodeStrengthScore {
  /** Weighted score in [0, 100] normalized over measured dimensions only. */
  score: number;
  /** Sum of weights (out of 100) for dimensions that were actually measured. */
  measuredWeight: number;
  /** Sum of weights (out of 100) for unavailable/unmeasured dimensions. */
  unavailableWeight: number;
  unmeasuredDimensions: CodeStrengthDimensionId[];
  dimensions: Record<CodeStrengthDimensionId, CodeStrengthDimension>;
  methodology: string;
}

export const DIMENSION_DEFINITIONS: ReadonlyArray<{
  id: CodeStrengthDimensionId;
  label: string;
  weight: number;
}> = [
  { id: "correctness", label: "Correctness", weight: 25 },
  { id: "security", label: "Security", weight: 25 },
  { id: "reliability", label: "Reliability", weight: 15 },
  { id: "testing", label: "Testing", weight: 15 },
  { id: "maintainability", label: "Maintainability", weight: 10 },
  { id: "performance", label: "Performance", weight: 5 },
  { id: "typeSafety", label: "Type Safety", weight: 5 }
];

const SEVERITY_PENALTY: Record<Severity, number> = {
  Critical: 40,
  High: 25,
  Medium: 12,
  Low: 5,
  Info: 1
};

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function isValidMetricScore(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100
  );
}

/**
 * Map a finding deterministically to its primary Code Strength dimension.
 */
export function mapFindingToDimension(
  finding: Finding
): CodeStrengthDimensionId {
  const rule = finding.ruleId.toUpperCase();
  const category = finding.category?.trim().toLowerCase() ?? "";

  if (rule.startsWith("SEC-") || category === "security") {
    return "security";
  }

  if (
    rule.startsWith("ESLINT-REACT-HOOKS/") ||
    rule.includes("RULES-OF-HOOKS") ||
    category === "reliability"
  ) {
    return "reliability";
  }

  if (category === "testing" || category === "test") {
    return "testing";
  }

  if (category === "performance" || category === "perf") {
    return "performance";
  }

  if (
    category === "type-safety" ||
    category === "types" ||
    rule.startsWith("TS-TYPE")
  ) {
    return "typeSafety";
  }

  if (
    rule === "TS-SYNTAX" ||
    rule === "ESLINT-NO-UNREACHABLE" ||
    rule === "ESLINT-NO-CONSTANT-CONDITION" ||
    rule === "ESLINT-NO-DUPE-KEYS" ||
    rule === "ESLINT-NO-DEBUGGER" ||
    category === "correctness" ||
    category === "bug"
  ) {
    return "correctness";
  }

  if (
    rule.includes("NO-UNUSED-VARS") ||
    category === "quality" ||
    category === "maintainability" ||
    category === "style" ||
    rule.startsWith("ESLINT-")
  ) {
    return "maintainability";
  }

  if (finding.severity === "Critical" || finding.severity === "High") {
    return "correctness";
  }

  return "maintainability";
}

function computeFindingPenalty(finding: Finding): number {
  if (finding.source === "ai" && finding.verificationStatus === "rejected") {
    return 0;
  }

  const base = SEVERITY_PENALTY[finding.severity];
  const rawConf = (finding as { confidence?: unknown }).confidence;
  const confMultiplier =
    typeof rawConf === "number" && Number.isFinite(rawConf)
      ? 0.4 + 0.6 * Math.max(0, Math.min(1, rawConf))
      : 0.75;

  const verificationMultiplier =
    finding.source === "deterministic" ||
    finding.verificationStatus === "verified"
      ? 1.0
      : 0.5;

  return Math.round(base * confMultiplier * verificationMultiplier * 100) / 100;
}

/**
 * Calculate the 7-dimension Code Strength Score (0-100).
 *
 * Dimensions without real measurements (Reliability, Testing, Performance, and full
 * Type Safety unless explicitly supplied with valid data in `options.metrics`) are marked
 * `"unavailable"` with `score: null` and excluded from the weighted denominator so
 * unmeasured dimensions never receive fabricated perfect scores.
 */
export function calculateCodeStrength(
  findings: Finding[],
  options?: CodeStrengthOptions
): CodeStrengthScore {
  const penalties: Record<CodeStrengthDimensionId, number> = {
    correctness: 0,
    security: 0,
    reliability: 0,
    testing: 0,
    maintainability: 0,
    performance: 0,
    typeSafety: 0
  };

  const counts: Record<CodeStrengthDimensionId, number> = {
    correctness: 0,
    security: 0,
    reliability: 0,
    testing: 0,
    maintainability: 0,
    performance: 0,
    typeSafety: 0
  };

  for (const finding of findings) {
    if (finding.source === "ai" && finding.verificationStatus === "rejected") {
      continue;
    }
    const dim = mapFindingToDimension(finding);
    counts[dim] += 1;
    penalties[dim] += computeFindingPenalty(finding);
  }

  const metrics = options?.metrics;
  const dimensions = {} as Record<CodeStrengthDimensionId, CodeStrengthDimension>;

  for (const def of DIMENSION_DEFINITIONS) {
    const id = def.id;
    const penalty = Math.round(penalties[id]);
    const findingCount = counts[id];

    if (id === "testing") {
      const t = metrics?.testing;
      const hasTestingSignal =
        t !== undefined &&
        (t.coveragePercent !== undefined ||
          t.testsPassed !== undefined ||
          t.testCount !== undefined);

      if (!hasTestingSignal) {
        dimensions.testing = {
          id,
          label: def.label,
          weight: def.weight,
          score: null,
          status: "unavailable",
          penalty,
          findingCount,
          reason:
            "Test execution and coverage metrics are unavailable in single-file static review."
        };
      } else {
        let base =
          t.coveragePercent !== undefined
            ? clampScore(t.coveragePercent)
            : t.testCount !== undefined && t.testCount > 0
              ? 80
              : 20;

        if (t.testsPassed === false) {
          base = Math.min(base, 40);
          base = Math.max(0, base - 15);
        }

        const finalDimScore = clampScore(base - penalty);
        dimensions.testing = {
          id,
          label: def.label,
          weight: def.weight,
          score: finalDimScore,
          status: "measured",
          penalty,
          findingCount,
          reason: `Measured from provided test metrics (penalty ${penalty}).`
        };
      }
      continue;
    }

    if (id === "performance") {
      const p = metrics?.performance;
      if (!p?.measured || !isValidMetricScore(p.score)) {
        const invalidClaim = p?.measured === true;
        dimensions.performance = {
          id,
          label: def.label,
          weight: def.weight,
          score: null,
          status: "unavailable",
          penalty,
          findingCount,
          reason: invalidClaim
            ? "Performance was marked measured without a valid score (0-100); marked unavailable."
            : findingCount > 0
              ? `No performance measurement ran; ${findingCount} performance-tagged finding(s) recorded without fabricating a benchmark score.`
              : "Performance profiling and complexity measurements are unavailable."
        };
      } else {
        const base = clampScore(p.score);
        dimensions.performance = {
          id,
          label: def.label,
          weight: def.weight,
          score: clampScore(base - penalty),
          status: "measured",
          penalty,
          findingCount,
          reason: `Measured from performance metrics minus ${penalty} penalty point(s).`
        };
      }
      continue;
    }

    if (id === "typeSafety") {
      const tsMetrics = metrics?.typeSafety;
      if (!tsMetrics?.fullTypeCheck) {
        dimensions.typeSafety = {
          id,
          label: def.label,
          weight: def.weight,
          score: null,
          status: "unavailable",
          penalty,
          findingCount,
          reason:
            "Full project TypeScript type checking is not enabled; syntax transpilation alone does not measure type safety."
        };
      } else {
        const errorPenalty = Math.max(0, tsMetrics.errorCount ?? 0) * 15;
        const totalPenalty = penalty + errorPenalty;
        dimensions.typeSafety = {
          id,
          label: def.label,
          weight: def.weight,
          score: clampScore(100 - totalPenalty),
          status: "measured",
          penalty: totalPenalty,
          findingCount,
          reason: `Measured from full type check (${tsMetrics.errorCount ?? 0} compiler error(s)) and ${findingCount} finding(s).`
        };
      }
      continue;
    }

    if (id === "reliability") {
      const rel = metrics?.reliability;
      if (!rel?.measured || !isValidMetricScore(rel.score)) {
        const invalidClaim = rel?.measured === true;
        dimensions.reliability = {
          id,
          label: def.label,
          weight: def.weight,
          score: null,
          status: "unavailable",
          penalty,
          findingCount,
          reason: invalidClaim
            ? "Reliability was marked measured without a valid score (0-100); marked unavailable."
            : findingCount > 0
              ? `No reliability measurement ran; ${findingCount} reliability-tagged finding(s) recorded without fabricating a baseline score.`
              : "Reliability metrics are unavailable."
        };
      } else {
        const base = clampScore(rel.score);
        dimensions.reliability = {
          id,
          label: def.label,
          weight: def.weight,
          score: clampScore(base - penalty),
          status: "measured",
          penalty,
          findingCount,
          reason:
            findingCount === 0
              ? "Measured from provided reliability metrics."
              : `Measured from reliability metrics minus ${penalty} penalty point(s).`
        };
      }
      continue;
    }

    // correctness, security, maintainability
    dimensions[id] = {
      id,
      label: def.label,
      weight: def.weight,
      score: clampScore(100 - penalty),
      status: "measured",
      penalty,
      findingCount,
      reason:
        findingCount === 0
          ? `No ${def.label.toLowerCase()} findings detected by enabled rules.`
          : `${findingCount} finding(s) reduced ${def.label.toLowerCase()} by ${penalty} point(s).`
    };
  }

  let measuredWeight = 0;
  let weightedSum = 0;
  const unmeasuredDimensions: CodeStrengthDimensionId[] = [];

  for (const def of DIMENSION_DEFINITIONS) {
    const dim = dimensions[def.id];
    if (dim.status === "measured" && dim.score !== null) {
      measuredWeight += dim.weight;
      weightedSum += dim.weight * dim.score;
    } else {
      unmeasuredDimensions.push(def.id);
    }
  }

  const unavailableWeight = 100 - measuredWeight;
  const score =
    measuredWeight > 0 ? clampScore(weightedSum / measuredWeight) : 0;

  return {
    score,
    measuredWeight,
    unavailableWeight,
    unmeasuredDimensions,
    dimensions,
    methodology:
      "Weighted average normalized across measured dimensions only (Correctness 25%, Security 25%, Reliability 15%, Testing 15%, Maintainability 10%, Performance 5%, Type Safety 5%). Unmeasured dimensions are explicitly marked unavailable and excluded rather than awarded 100."
  };
}
