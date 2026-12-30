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

  test("matches multiline evidence on CRLF source with exact startLine, endLine, and startColumn", () => {
    const crlfSource = [
      "function check(x: string) {",
      "  const val = x;",
      "  return eval(val);",
      "}"
    ].join("\r\n");

    const multilineEvidence = "const val = x;\n  return eval(val);";
    const f = makeFinding({
      line: 1,
      column: 1,
      evidence: multilineEvidence
    });

    const result = validateAiEvidence([f], crlfSource);

    expect(result.accepted).toHaveLength(1);
    expect(result.ambiguous).toHaveLength(0);
    expect(result.rejected).toHaveLength(0);
    expect(result.accepted[0]).toMatchObject({
      line: 2,
      column: 3,
      startLine: 2,
      endLine: 3,
      startColumn: 3
    });
  });

  test("matches multiline evidence on LF source with exact startLine, endLine, and startColumn", () => {
    const lfSource = [
      "export function run() {",
      "  const query = req.body.q;",
      "  db.execute(query);",
      "}"
    ].join("\n");

    const f = makeFinding({
      line: 2,
      column: 3,
      evidence: "const query = req.body.q;\n  db.execute(query);"
    });

    const result = validateAiEvidence([f], lfSource);

    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0]).toMatchObject({
      line: 2,
      column: 3,
      startLine: 2,
      endLine: 3,
      startColumn: 3
    });
  });

  test("disambiguates identical snippets on different lines when AI line is accurate", () => {
    const f = makeFinding({
      line: 8,
      column: 1,
      evidence: "console.log(a); // log a"
    });

    const result = validateAiEvidence([f], source);

    expect(result.accepted).toHaveLength(1);
    expect(result.ambiguous).toHaveLength(0);
    expect(result.accepted[0]).toMatchObject({
      line: 8,
      column: 3,
      startLine: 8,
      endLine: 8,
      startColumn: 3
    });
  });

  test("disambiguates two non-overlapping occurrences on the same line using column", () => {
    const sameLineSrc = "const x = eval(a); const y = eval(a);";
    const f = makeFinding({
      line: 1,
      column: 30,
      evidence: "eval(a)"
    });

    const result = validateAiEvidence([f], sameLineSrc);

    expect(result.accepted).toHaveLength(1);
    expect(result.ambiguous).toHaveLength(0);
    expect(result.accepted[0]).toMatchObject({
      line: 1,
      column: 30,
      startLine: 1,
      endLine: 1,
      startColumn: 30
    });
  });

  test("preserves ambiguity when repeated snippet has an incorrect AI line or wrong same-line column", () => {
    const wrongLine = makeFinding({
      line: 5,
      column: 3,
      evidence: "console.log(a); // log a"
    });

    const wrongLineRes = validateAiEvidence([wrongLine], source);
    expect(wrongLineRes.accepted).toHaveLength(0);
    expect(wrongLineRes.ambiguous).toHaveLength(1);

    const sameLineSrc = "const x = eval(a); const y = eval(a);";
    const wrongCol = makeFinding({
      line: 1,
      column: 5,
      evidence: "eval(a)"
    });

    const wrongColRes = validateAiEvidence([wrongCol], sameLineSrc);
    expect(wrongColRes.accepted).toHaveLength(0);
    expect(wrongColRes.ambiguous).toHaveLength(1);
  });
});
