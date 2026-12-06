import { describe, expect, it } from "vitest";
import {
  applyCommentCap,
  DEFAULT_MAX_COMMENTS,
  parseCommentCapConfig,
  resolveCommentCap
} from "../limits.js";
import type { Finding } from "../types.js";

function makeFinding(
  id: string,
  severity: Finding["severity"],
  line: number
): Finding {
  return {
    id,
    ruleId: `RULE-${id}`,
    title: `Title ${id}`,
    severity,
    confidence: 0.85,
    line,
    column: 1,
    evidence: `line_${line}()`,
    explanation: "Explanation",
    suggestion: "Suggestion",
    source: "deterministic"
  };
}

describe("configurable comment cap", () => {
  it("ranks findings before capping so the highest priority findings are preserved", () => {
    const findings = [
      makeFinding("low-1", "Low", 1),
      makeFinding("med-1", "Medium", 2),
      makeFinding("crit-1", "Critical", 3),
      makeFinding("high-1", "High", 4),
      makeFinding("info-1", "Info", 5)
    ];

    const result = applyCommentCap(findings, { maxComments: 2 });

    expect(result.presentedFindings.map((f) => f.id)).toEqual([
      "crit-1",
      "high-1"
    ]);
    expect(result.allFindings.map((f) => f.id)).toEqual([
      "crit-1",
      "high-1",
      "med-1",
      "low-1",
      "info-1"
    ]);
    expect(result.omittedFindings.map((f) => f.id)).toEqual([
      "med-1",
      "low-1",
      "info-1"
    ]);
    expect(result.truncated).toBe(true);
    expect(result.totalCount).toBe(5);
  });

  it("handles zero maxComments by suppressing presentation while retaining internal findings", () => {
    const findings = [
      makeFinding("high-1", "High", 1),
      makeFinding("low-1", "Low", 2)
    ];

    const result = applyCommentCap(findings, { maxComments: 0 });

    expect(result.maxComments).toBe(0);
    expect(result.presentedFindings).toEqual([]);
    expect(result.allFindings).toHaveLength(2);
    expect(result.omittedFindings).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(result.configValid).toBe(true);
  });

  it("handles missing and invalid maxComments values safely", () => {
    expect(resolveCommentCap(undefined)).toEqual({
      maxComments: DEFAULT_MAX_COMMENTS,
      source: "default",
      valid: true
    });
    expect(resolveCommentCap(null).maxComments).toBe(DEFAULT_MAX_COMMENTS);
    expect(resolveCommentCap("").maxComments).toBe(DEFAULT_MAX_COMMENTS);

    for (const invalid of [-5, 1.5, Number.NaN, Infinity, "abc", 9999]) {
      const resolved = resolveCommentCap(invalid);
      expect(resolved.valid).toBe(false);
      expect(resolved.source).toBe("fallback");
      expect(resolved.maxComments).toBe(DEFAULT_MAX_COMMENTS);
      expect(resolved.warning).toBeDefined();
    }
  });

  it("validates comment cap config strictly with Zod", () => {
    expect(() => parseCommentCapConfig({ maxComments: -1 })).toThrow();
    expect(() => parseCommentCapConfig({ maxComments: 2.5 })).toThrow();
    expect(parseCommentCapConfig({ maxComments: 10 }).maxComments).toBe(10);
  });
});
