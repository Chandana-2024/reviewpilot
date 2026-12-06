import { describe, expect, it } from "vitest";
import { reviewCode } from "../index.js";
import {
  FindingSchema,
  safeValidateFinding,
  validateFinding
} from "../types.js";

describe("FindingSchema and record completeness", () => {
  it("validates a complete GitHub PR finding record", () => {
    const parsed = validateFinding({
      id: "SEC-DYNAMIC-EVAL:10:5",
      repositoryId: "repo-123",
      pullRequestId: 42,
      filePath: "src/api/handler.ts",
      ruleId: "SEC-DYNAMIC-EVAL",
      title: "Dynamic eval usage",
      severity: "High",
      confidence: 0.91,
      line: 10,
      column: 5,
      startLine: 10,
      endLine: 12,
      startColumn: 5,
      endColumn: 2,
      evidence: "eval(input)",
      explanation: "Allows arbitrary code execution.",
      description: "Allows arbitrary code execution.",
      suggestion: "Avoid eval.",
      suggestedFix: "Replace eval with a safe parser.",
      source: "ai",
      category: "security",
      blastRadius: "critical",
      verificationStatus: "verified",
      model: "openai/gpt-oss-120b",
      promptVersion: "phase1-v1",
      feedbackState: "pending"
    });

    expect(parsed.repositoryId).toBe("repo-123");
    expect(parsed.pullRequestId).toBe(42);
    expect(parsed.feedbackState).toBe("pending");
  });

  it("preserves backward compatibility for minimal legacy finding objects", () => {
    const parsed = FindingSchema.parse({
      id: "test-1",
      ruleId: "RULE-1",
      title: "Legacy finding",
      severity: "Medium",
      confidence: 0.75,
      line: 1,
      column: 1,
      evidence: "foo()",
      explanation: "Explain",
      suggestion: "Suggest",
      source: "deterministic"
    });

    expect(parsed.repositoryId).toBeUndefined();
    expect(parsed.pullRequestId).toBeUndefined();
  });

  it("rejects invalid line ranges, invalid column ranges on the same line, and invalid confidence", () => {
    const badLines = safeValidateFinding({
      id: "bad-1",
      ruleId: "R1",
      title: "Bad lines",
      severity: "Low",
      confidence: 0.5,
      line: 10,
      column: 1,
      startLine: 10,
      endLine: 8,
      evidence: "x",
      explanation: "e",
      suggestion: "s",
      source: "deterministic"
    });
    expect(badLines.success).toBe(false);

    const badCols = safeValidateFinding({
      id: "bad-2",
      ruleId: "R1",
      title: "Bad columns",
      severity: "Low",
      confidence: 0.5,
      line: 5,
      column: 10,
      startLine: 5,
      endLine: 5,
      startColumn: 10,
      endColumn: 4,
      evidence: "x",
      explanation: "e",
      suggestion: "s",
      source: "deterministic"
    });
    expect(badCols.success).toBe(false);

    const badConf = safeValidateFinding({
      id: "bad-3",
      ruleId: "R1",
      title: "Bad confidence",
      severity: "Low",
      confidence: 1.5,
      line: 1,
      column: 1,
      evidence: "x",
      explanation: "e",
      suggestion: "s",
      source: "ai"
    });
    expect(badConf.success).toBe(false);
  });

  it("does not invent repositoryId or pullRequestId in the single-file workflow", () => {
    const result = reviewCode({
      filename: "src/example.ts",
      code: "const result = eval(userInput);"
    });

    expect(result.findings.length).toBeGreaterThan(0);
    for (const finding of result.findings) {
      expect(finding.repositoryId).toBeUndefined();
      expect(finding.pullRequestId).toBeUndefined();
      expect(finding.filePath).toBe("src/example.ts");
      expect(finding.startLine).toBe(1);
      expect(FindingSchema.safeParse(finding).success).toBe(true);
    }
    expect(result.codeStrength).toBeDefined();
    expect(result.riskAssessment).toBeDefined();
    expect(result.findingStats).toBeDefined();
  });
});
