import { describe, expect, it } from "vitest";
import { mapFindingsToChangedLines, parseUnifiedDiff } from "../diff/index.js";
import type { Finding } from "../types.js";

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "f-1",
    ruleId: "SEC-DYNAMIC-EVAL",
    title: "Dynamic eval",
    severity: "High",
    confidence: 0.91,
    line: 5,
    column: 3,
    evidence: "eval(input);",
    explanation: "Unsafe eval.",
    suggestion: "Avoid eval.",
    source: "deterministic",
    ...overrides
  };
}

describe("changed-line review mapping", () => {
  const diff = [
    "diff --git a/src/handler.ts b/src/handler.ts",
    "--- a/src/handler.ts",
    "+++ b/src/handler.ts",
    "@@ -4,3 +4,4 @@ export function handle(input: string) {",
    "   const sanitized = input.trim();",
    "-  return sanitized;",
    "+  const expr = sanitized;",
    "+  return eval(expr);",
    " }"
  ].join("\n");

  const changedFile = parseUnifiedDiff(diff).files[0]!;

  it("keeps added-line findings with inlineCommentLine in default changed-lines mode", () => {
    const onAdded = makeFinding({
      id: "added-1",
      line: 6,
      startLine: 6,
      endLine: 6
    });
    const preExisting = makeFinding({
      id: "old-1",
      line: 1,
      startLine: 1,
      endLine: 1
    });

    const mapped = mapFindingsToChangedLines(
      [onAdded, preExisting],
      changedFile,
      "changed-lines"
    );

    expect(mapped.findings).toHaveLength(1);
    expect(mapped.findings[0]!.id).toBe("added-1");
    expect(mapped.findings[0]!.diffScope).toBe("added");
    expect(mapped.findings[0]!.preExisting).toBe(false);
    expect(mapped.findings[0]!.inlineCommentLine).toBe(6);

    expect(mapped.excludedPreExisting).toHaveLength(1);
    expect(mapped.excludedPreExisting[0]!.preExisting).toBe(true);
  });

  it("preserves multi-line findings spanning unchanged context + added lines and anchors comment to added line", () => {
    // Vulnerability starts on unchanged line 4 (context) and uses added line 5
    const multiLine = makeFinding({
      id: "multi-1",
      line: 4,
      startLine: 4,
      endLine: 5
    });

    const mapped = mapFindingsToChangedLines(
      [multiLine],
      changedFile,
      "changed-lines"
    );

    expect(mapped.findings).toHaveLength(1);
    expect(mapped.findings[0]!.diffScope).toBe("context");
    expect(mapped.findings[0]!.preExisting).toBe(false);
    expect(mapped.findings[0]!.inlineCommentLine).toBe(5);
  });

  it("distinguishes pre-existing context vs unchanged findings in hybrid and full-file modes", () => {
    const onHunkContext = makeFinding({
      id: "hunk-ctx",
      line: 4,
      startLine: 4,
      endLine: 4
    });
    const farUnchanged = makeFinding({
      id: "far-old",
      line: 40,
      startLine: 40,
      endLine: 40
    });

    const hybrid = mapFindingsToChangedLines(
      [onHunkContext, farUnchanged],
      changedFile,
      "hybrid"
    );
    expect(hybrid.findings.map((f) => f.id)).toEqual(["hunk-ctx"]);
    expect(hybrid.findings[0]!.preExisting).toBe(true);
    expect(hybrid.findings[0]!.diffScope).toBe("context");
    expect(hybrid.findings[0]!.inlineCommentLine).toBeUndefined();

    const full = mapFindingsToChangedLines(
      [onHunkContext, farUnchanged],
      changedFile,
      "full-file"
    );
    expect(full.findings.map((f) => f.id)).toEqual(["hunk-ctx", "far-old"]);
    expect(full.findings[1]!.diffScope).toBe("unchanged");
    expect(full.findings[1]!.preExisting).toBe(true);
  });

  it("never emits inline findings for deleted files", () => {
    const deletedDiff = [
      "diff --git a/src/removed.ts b/src/removed.ts",
      "deleted file mode 100644",
      "--- a/src/removed.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-eval(x);"
    ].join("\n");
    const deletedFile = parseUnifiedDiff(deletedDiff).files[0]!;

    const mapped = mapFindingsToChangedLines(
      [makeFinding({ line: 1 })],
      deletedFile,
      "full-file"
    );
    expect(mapped.findings).toEqual([]);
  });
});
