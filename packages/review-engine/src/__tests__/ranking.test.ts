import { describe, expect, it } from "vitest";
import { rankFindings, rankFindingsDetailed } from "../ranking.js";
import type { Finding } from "../types.js";

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "f-1",
    ruleId: "RULE-1",
    title: "Test finding",
    severity: "Medium",
    confidence: 0.8,
    line: 1,
    column: 1,
    evidence: "x",
    explanation: "explain",
    suggestion: "fix",
    source: "deterministic",
    ...overrides
  };
}

describe("rankFindings", () => {
  it("orders higher severity findings before lower severity findings", () => {
    const low = makeFinding({ id: "low", severity: "Low", confidence: 0.99 });
    const info = makeFinding({ id: "info", severity: "Info", confidence: 0.99 });
    const medium = makeFinding({ id: "med", severity: "Medium", confidence: 0.8 });
    const high = makeFinding({ id: "high", severity: "High", confidence: 0.7 });
    const critical = makeFinding({
      id: "crit",
      severity: "Critical",
      confidence: 0.6
    });

    const ranked = rankFindings([low, info, medium, high, critical]);
    expect(ranked.map((f) => f.id)).toEqual([
      "crit",
      "high",
      "med",
      "low",
      "info"
    ]);
  });

  it("prioritizes high-confidence security findings over non-security findings of the same severity", () => {
    const bug = makeFinding({
      id: "bug",
      ruleId: "TS-SYNTAX",
      severity: "High",
      confidence: 0.95,
      category: "correctness"
    });
    const sec = makeFinding({
      id: "sec",
      ruleId: "SEC-DYNAMIC-EVAL",
      severity: "High",
      confidence: 0.91,
      category: "security"
    });

    const ranked = rankFindings([bug, sec]);
    expect(ranked.map((f) => f.id)).toEqual(["sec", "bug"]);
  });

  it("prioritizes business-critical paths over standard paths at equal severity", () => {
    const normalPath = makeFinding({
      id: "normal",
      filePath: "src/utils/format.ts",
      ruleId: "SEC-DYNAMIC-EVAL",
      severity: "High",
      confidence: 0.9,
      category: "security"
    });
    const paymentPath = makeFinding({
      id: "payment",
      filePath: "src/api/payments/checkout.ts",
      ruleId: "SEC-DYNAMIC-EVAL",
      severity: "High",
      confidence: 0.9,
      category: "security"
    });

    const ranked = rankFindings([normalPath, paymentPath]);
    expect(ranked.map((f) => f.id)).toEqual(["payment", "normal"]);
  });

  it("breaks ties deterministically without mutating original findings", () => {
    const f1 = makeFinding({
      id: "b",
      filePath: "src/a.ts",
      line: 10,
      column: 2,
      ruleId: "RULE-Z"
    });
    const f2 = makeFinding({
      id: "a",
      filePath: "src/a.ts",
      line: 5,
      column: 1,
      ruleId: "RULE-A"
    });
    const f3 = makeFinding({
      id: "c",
      filePath: "src/a.ts",
      line: 5,
      column: 1,
      ruleId: "RULE-A",
      source: "ai",
      verificationStatus: "verified"
    });

    const snapshot = JSON.stringify([f1, f2, f3]);
    const detailed = rankFindingsDetailed([f1, f2, f3]);

    expect(detailed.map((e) => e.finding.id)).toEqual(["a", "c", "b"]);
    expect(JSON.stringify([f1, f2, f3])).toBe(snapshot);
    expect(detailed[0]!.breakdown.total).toBeGreaterThanOrEqual(
      detailed[1]!.breakdown.total
    );
  });
});
