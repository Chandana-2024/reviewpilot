import { describe, expect, it } from "vitest";
import {
  calculateCodeStrength,
  DIMENSION_DEFINITIONS,
  mapFindingToDimension
} from "../scoring.js";
import type { Finding } from "../types.js";

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "f-1",
    ruleId: "TEST-RULE",
    title: "Test finding",
    severity: "Medium",
    confidence: 0.9,
    line: 1,
    column: 1,
    evidence: "code()",
    explanation: "Test explanation",
    suggestion: "Test suggestion",
    source: "deterministic",
    ...overrides
  };
}

describe("calculateCodeStrength", () => {
  it("defines 7 dimensions whose weights sum to 100%", () => {
    const totalWeight = DIMENSION_DEFINITIONS.reduce(
      (sum, d) => sum + d.weight,
      0
    );
    expect(DIMENSION_DEFINITIONS).toHaveLength(7);
    expect(totalWeight).toBe(100);
  });

  it("marks unmeasured dimensions as unavailable instead of awarding perfect 100s", () => {
    const result = calculateCodeStrength([]);

    expect(result.dimensions.testing.status).toBe("unavailable");
    expect(result.dimensions.testing.score).toBeNull();
    expect(result.dimensions.performance.status).toBe("unavailable");
    expect(result.dimensions.performance.score).toBeNull();
    expect(result.dimensions.typeSafety.status).toBe("unavailable");
    expect(result.dimensions.typeSafety.score).toBeNull();

    expect(result.unmeasuredDimensions).toEqual([
      "testing",
      "performance",
      "typeSafety"
    ]);
    expect(result.measuredWeight).toBe(75);
    expect(result.unavailableWeight).toBe(25);
    expect(result.score).toBe(100);
  });

  it("deducts transparently from the mapped dimensions", () => {
    const findings: Finding[] = [
      makeFinding({
        id: "sec-1",
        ruleId: "SEC-DYNAMIC-EVAL",
        severity: "High",
        confidence: 1.0,
        category: "security"
      }),
      makeFinding({
        id: "corr-1",
        ruleId: "TS-SYNTAX",
        severity: "High",
        confidence: 1.0,
        category: "correctness"
      })
    ];

    const result = calculateCodeStrength(findings);

    expect(result.dimensions.security.score).toBe(75);
    expect(result.dimensions.correctness.score).toBe(75);
    expect(result.dimensions.reliability.score).toBe(100);
    expect(result.dimensions.maintainability.score).toBe(100);
    // Weighted average over 75 measured weight:
    // (25*75 + 25*75 + 15*100 + 10*100) / 75 = 6250 / 75 = 83.33 -> 83
    expect(result.score).toBe(83);
  });

  it("incorporates real testing, performance, and typeSafety metrics when provided", () => {
    const result = calculateCodeStrength([], {
      metrics: {
        testing: { coveragePercent: 60, testsPassed: true },
        performance: { measured: true, score: 80 },
        typeSafety: { fullTypeCheck: true, errorCount: 2 }
      }
    });

    expect(result.measuredWeight).toBe(100);
    expect(result.unavailableWeight).toBe(0);
    expect(result.unmeasuredDimensions).toEqual([]);
    expect(result.dimensions.testing.score).toBe(60);
    expect(result.dimensions.performance.score).toBe(80);
    expect(result.dimensions.typeSafety.score).toBe(70);
    // (25*100 + 25*100 + 15*100 + 15*60 + 10*100 + 5*80 + 5*70) / 100 = 91.5 -> 92
    expect(result.score).toBe(92);
  });

  it("penalizes failed tests and never fabricates performance scores for unmeasured findings", () => {
    const result = calculateCodeStrength(
      [
        makeFinding({
          ruleId: "AI-PERF",
          category: "performance",
          severity: "High",
          confidence: 0.9,
          source: "ai",
          verificationStatus: "verified"
        })
      ],
      {
        metrics: {
          testing: { coveragePercent: 90, testsPassed: false }
        }
      }
    );

    expect(result.dimensions.testing.score).toBeLessThanOrEqual(25);
    expect(result.dimensions.performance.status).toBe("unavailable");
    expect(result.dimensions.performance.score).toBeNull();
    expect(result.dimensions.performance.findingCount).toBe(1);
  });

  it("clamps scores between 0 and 100 and ignores rejected AI findings", () => {
    const manyCritical = Array.from({ length: 5 }, (_, i) =>
      makeFinding({
        id: `c-${i}`,
        ruleId: "SEC-DYNAMIC-EVAL",
        severity: "Critical",
        confidence: 1.0,
        category: "security"
      })
    );
    const rejected = makeFinding({
      id: "rej-1",
      ruleId: "ESLINT-no-debugger",
      severity: "Critical",
      confidence: 1.0,
      source: "ai",
      verificationStatus: "rejected"
    });

    const result = calculateCodeStrength([...manyCritical, rejected]);
    expect(result.dimensions.security.score).toBe(0);
    expect(result.dimensions.correctness.score).toBe(100);
    expect(result.score).toBeGreaterThanOrEqual(0);
    expect(result.score).toBeLessThanOrEqual(100);
  });

  it("maps rules deterministically to dimensions", () => {
    expect(
      mapFindingToDimension(makeFinding({ ruleId: "SEC-DOM-INNERHTML" }))
    ).toBe("security");
    expect(
      mapFindingToDimension(
        makeFinding({ ruleId: "ESLINT-react-hooks/rules-of-hooks" })
      )
    ).toBe("reliability");
    expect(
      mapFindingToDimension(
        makeFinding({ ruleId: "ESLINT-@typescript-eslint/no-unused-vars" })
      )
    ).toBe("maintainability");
  });
});
