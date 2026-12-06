import { describe, expect, it } from "vitest";
import {
  DEFAULT_MIN_CONFIDENCE,
  filterFindingsByConfidence,
  parseConfidenceConfig,
  resolveConfidenceConfig
} from "../confidence.js";
import type { Finding } from "../types.js";

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "f-1",
    ruleId: "RULE-1",
    title: "Test",
    severity: "Medium",
    confidence: 0.8,
    line: 1,
    column: 1,
    evidence: "x",
    explanation: "explain",
    suggestion: "fix",
    source: "ai",
    ...overrides
  };
}

describe("confidence thresholds", () => {
  it("filters low-confidence AI findings while keeping findings at or above threshold", () => {
    const lowAi = makeFinding({ id: "low-ai", confidence: 0.49 });
    const exactAi = makeFinding({ id: "exact-ai", confidence: 0.6 });
    const highAi = makeFinding({ id: "high-ai", confidence: 0.92 });

    const result = filterFindingsByConfidence([lowAi, exactAi, highAi], {
      minConfidence: 0.6
    });

    expect(result.accepted.map((f) => f.id)).toEqual(["exact-ai", "high-ai"]);
    expect(result.filteredOut.map((f) => f.id)).toEqual(["low-ai"]);
  });

  it("never discards deterministic findings for low or missing AI confidence by default", () => {
    const detLow = makeFinding({
      id: "det-low",
      source: "deterministic",
      confidence: 0.2
    });
    const detMissing = makeFinding({
      id: "det-missing",
      source: "deterministic",
      confidence: undefined
    });

    const result = filterFindingsByConfidence([detLow, detMissing], {
      minConfidence: 0.9
    });

    expect(result.accepted.map((f) => f.id)).toEqual([
      "det-low",
      "det-missing"
    ]);
    expect(result.filteredOut).toHaveLength(0);
  });

  it("preserves unknown confidence findings under default preserve policy and filters under filter policy", () => {
    const unknownNull = makeFinding({ id: "u-null", confidence: null });
    const unknownUndef = makeFinding({ id: "u-undef", confidence: undefined });
    const unknownNaN = makeFinding({ id: "u-nan", confidence: Number.NaN });

    const preserved = filterFindingsByConfidence(
      [unknownNull, unknownUndef, unknownNaN],
      { minConfidence: 0.8 }
    );
    expect(preserved.accepted).toHaveLength(3);

    const filtered = filterFindingsByConfidence(
      [unknownNull, unknownUndef, unknownNaN],
      { minConfidence: 0.8, unknownConfidencePolicy: "filter" }
    );
    expect(filtered.accepted).toHaveLength(0);
    expect(filtered.filteredOut).toHaveLength(3);
  });

  it("validates configuration strictly and handles invalid runtime values safely", () => {
    expect(() => parseConfidenceConfig({ minConfidence: -0.1 })).toThrow();
    expect(() => parseConfidenceConfig({ minConfidence: 1.2 })).toThrow();
    expect(parseConfidenceConfig({ minConfidence: 0.7 }).minConfidence).toBe(
      0.7
    );

    const invalid = resolveConfidenceConfig({ minConfidence: "not-a-number" });
    expect(invalid.valid).toBe(false);
    expect(invalid.minConfidence).toBe(DEFAULT_MIN_CONFIDENCE);
    expect(invalid.warning).toBeDefined();

    const outOfRange = resolveConfidenceConfig({ minConfidence: 1.5 });
    expect(outOfRange.valid).toBe(false);
    expect(outOfRange.minConfidence).toBe(DEFAULT_MIN_CONFIDENCE);
  });
});
