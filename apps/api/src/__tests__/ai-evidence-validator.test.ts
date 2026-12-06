// Test suite for the AI evidence validator
import { describe, expect, test } from "vitest";
import type { Finding } from "@review-bot/review-engine";
import { validateAiEvidence } from "../ai-evidence-validator.js";

// Helper to create a minimal Finding object
const makeFinding = (overrides: Partial<Finding> = {}): Finding => ({
  id: "test-1",
  source: "ai",
  ruleId: "RULE001",
  title: "Test rule",
  severity: "Low",
  confidence: 0.9,
  line: 1,
  column: 1,
  evidence: "placeholder",
  explanation: "explain",
  suggestion: "suggest",
  ...overrides,
});

describe("AI evidence validator", () => {
  const source = [
    "function foo() {",
    "  const a = 1;",
    "  console.log(a); // log a",
    "}",
    "",
    "function bar() {",
    "  // duplicate evidence",
    "  console.log(a); // log a",
    "}",
  ].join("\n");

  test("accepts finding with unique evidence and corrects location", () => {
    const f = makeFinding({ evidence: "const a = 1;" });
    const result = validateAiEvidence([f], source);

    expect(result.accepted).toHaveLength(1);

    const corrected = result.accepted[0]!;
    expect(corrected.line).toBe(2);
    expect(corrected.column).toBe(3);

    expect(result.ambiguous).toHaveLength(0);
    expect(result.rejected).toHaveLength(0);
  });

  test("rejects finding when evidence is not present", () => {
    const f = makeFinding({
      evidence: "nonexistent();",
      line: 99,
      column: 5,
    });

    const result = validateAiEvidence([f], source);

    expect(result.accepted).toHaveLength(0);
    expect(result.ambiguous).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]!.reason).toMatch(/not found/);
  });

  test("marks ambiguous when evidence appears multiple times", () => {
    const f = makeFinding({
      evidence: "console.log(a); // log a",
    });

    const result = validateAiEvidence([f], source);

    expect(result.accepted).toHaveLength(0);
    expect(result.ambiguous).toHaveLength(1);
    expect(result.ambiguous[0]!.reason).toMatch(/multiple locations/);
    expect(result.rejected).toHaveLength(0);
  });

  test("rejects empty or whitespace-only evidence", () => {
    const empty = makeFinding({ evidence: "" });
    const ws = makeFinding({ evidence: "   " });

    const result = validateAiEvidence([empty, ws], source);

    expect(result.accepted).toHaveLength(0);
    expect(result.ambiguous).toHaveLength(0);
    expect(result.rejected).toHaveLength(2);

    result.rejected.forEach((r) => {
      expect(r.reason).toMatch(/empty or whitespace/);
    });
  });

  test("ignores non-AI findings", () => {
    const f = makeFinding({
      source: "deterministic",
      evidence: "foo",
    });

    const result = validateAiEvidence([f], source);

    expect(result.accepted).toHaveLength(0);
    expect(result.ambiguous).toHaveLength(0);
    expect(result.rejected).toHaveLength(0);
  });

  test("handles overlapping occurrences correctly", () => {
    const overlappingSrc = "aaaa";
    const f = makeFinding({ evidence: "aaa" });

    const result = validateAiEvidence([f], overlappingSrc);

    // Two overlapping matches → ambiguous
    expect(result.accepted).toHaveLength(0);
    expect(result.ambiguous).toHaveLength(1);
    expect(result.rejected).toHaveLength(0);
  });

  test("corrects out-of-range reported line numbers", () => {
    const f = makeFinding({
      evidence: "function foo() {",
      line: 999,
      column: 999,
    });

    const result = validateAiEvidence([f], source);

    expect(result.accepted).toHaveLength(1);

    const corrected = result.accepted[0]!;
    expect(corrected.line).toBe(1);
    expect(corrected.column).toBe(1);
  });

  test("column indexing respects UTF-16 code units (emoji)", () => {
    const src = "const a = 1;\n🚀 console.log(a);\n";
    const f = makeFinding({ evidence: "console.log(a);" });

    const result = validateAiEvidence([f], src);

    expect(result.accepted).toHaveLength(1);

    const corrected = result.accepted[0]!;

    // Emoji occupies 2 UTF-16 code units, plus one space.
    // Therefore, console starts at column 4.
    expect(corrected.line).toBe(2);
    expect(corrected.column).toBe(4);
  });
});
