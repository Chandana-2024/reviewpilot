import { describe, expect, it } from "vitest";
import {
  areDuplicateFindings,
  deduplicateAllFindings,
  deduplicateFindings,
  mergeAndDeduplicateFindings
} from "../dedup.js";
import type { Finding } from "../types.js";

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "f-1",
    ruleId: "SEC-DYNAMIC-EVAL",
    title: "Dynamic code execution with eval",
    severity: "High",
    confidence: 0.91,
    line: 4,
    column: 3,
    evidence: "const x = eval(userInput);",
    explanation: "Using eval on untrusted input is dangerous.",
    suggestion: "Avoid eval.",
    source: "deterministic",
    category: "security",
    ...overrides
  };
}

describe("conservative deduplication", () => {
  it("merges duplicate deterministic and AI findings for the same issue and prefers deterministic", () => {
    const det = makeFinding({
      id: "SEC-DYNAMIC-EVAL:4:3",
      filePath: "src/app.ts",
      suggestedFix: undefined,
      description: undefined
    });
    const ai = makeFinding({
      id: "ai-eval-1",
      ruleId: "AI-EVAL-INJECTION",
      title: "Unsafe eval execution",
      line: 4,
      column: 13,
      evidence: "eval(userInput)",
      source: "ai",
      filePath: "src/app.ts",
      model: "openai/gpt-oss-120b",
      promptVersion: "phase1-v1",
      suggestedFix: "Use JSON.parse instead of eval.",
      verificationStatus: "verified"
    });

    const merged = mergeAndDeduplicateFindings([det], [ai]);

    expect(merged.findings).toHaveLength(1);
    expect(merged.aiAddedCount).toBe(0);
    expect(merged.duplicatesRemoved).toBe(1);

    const survivor = merged.findings[0]!;
    expect(survivor.source).toBe("deterministic");
    expect(survivor.ruleId).toBe("SEC-DYNAMIC-EVAL");
    expect(survivor.evidence).toBe("const x = eval(userInput);");
    // Useful metadata preserved from the duplicate
    expect(survivor.suggestedFix).toBe("Use JSON.parse instead of eval.");
    expect(survivor.model).toBe("openai/gpt-oss-120b");
    expect(survivor.promptVersion).toBe("phase1-v1");
  });

  it("recognizes duplicates across adjacent lines when rule concept and evidence match", () => {
    const det = makeFinding({
      ruleId: "ESLINT-@typescript-eslint/no-unused-vars",
      title: "ESLint: @typescript-eslint/no-unused-vars",
      severity: "Low",
      line: 2,
      evidence: "const unusedToken = 42;",
      category: "quality"
    });
    const ai = makeFinding({
      id: "ai-unused-1",
      ruleId: "AI-UNUSED-VARIABLE",
      title: "Unused variable unusedToken",
      severity: "Low",
      line: 3,
      evidence: "unusedToken",
      source: "ai",
      category: "maintainability"
    });

    expect(areDuplicateFindings(det, ai)).toBe(true);
  });

  it("does NOT merge genuinely different security problems on the same line", () => {
    const xss = makeFinding({
      id: "SEC-DOM-INNERHTML:5:1",
      ruleId: "SEC-DOM-INNERHTML",
      title: "Direct innerHTML assignment",
      line: 5,
      evidence: "el.innerHTML = eval(payload);",
      category: "security"
    });
    const evalFinding = makeFinding({
      id: "ai-eval-5",
      ruleId: "AI-EVAL-INJECTION",
      title: "Dynamic eval code execution",
      line: 5,
      evidence: "el.innerHTML = eval(payload);",
      source: "ai",
      category: "security"
    });
    const sqliFinding = makeFinding({
      id: "ai-sqli-5",
      ruleId: "AI-SQL-INJECTION",
      title: "SQL injection vulnerability",
      line: 5,
      evidence: "el.innerHTML = eval(payload);",
      source: "ai",
      category: "security"
    });

    expect(areDuplicateFindings(xss, evalFinding)).toBe(false);
    expect(areDuplicateFindings(xss, sqliFinding)).toBe(false);

    const merged = mergeAndDeduplicateFindings(
      [xss],
      [evalFinding, sqliFinding]
    );
    expect(merged.findings).toHaveLength(3);
  });

  it("does NOT merge findings from different files or incompatible categories", () => {
    const fileA = makeFinding({ filePath: "src/a.ts", line: 4 });
    const fileB = makeFinding({
      id: "ai-2",
      source: "ai",
      filePath: "src/b.ts",
      line: 4
    });
    expect(areDuplicateFindings(fileA, fileB)).toBe(false);

    const sec = makeFinding({
      ruleId: "AI-SEC-ISSUE",
      title: "Security issue",
      category: "security",
      line: 4,
      evidence: "compute(input)"
    });
    const perf = makeFinding({
      id: "ai-perf",
      ruleId: "AI-PERF-ISSUE",
      title: "Performance issue",
      source: "ai",
      category: "performance",
      line: 4,
      evidence: "compute(input)"
    });
    expect(areDuplicateFindings(sec, perf)).toBe(false);
  });

  it("preserves multiple distinct deterministic findings on the same line", () => {
    const unusedA = makeFinding({
      id: "ESLINT-@typescript-eslint/no-unused-vars:4:8",
      ruleId: "ESLINT-@typescript-eslint/no-unused-vars",
      line: 4,
      column: 8,
      evidence: "const [a, b] = pair;",
      category: "quality"
    });
    const unusedB = makeFinding({
      id: "ESLINT-@typescript-eslint/no-unused-vars:4:11",
      ruleId: "ESLINT-@typescript-eslint/no-unused-vars",
      line: 4,
      column: 11,
      evidence: "const [a, b] = pair;",
      category: "quality"
    });

    const result = deduplicateAllFindings([unusedA, unusedB]);
    expect(result.findings).toHaveLength(2);
  });

  it("keeps deduplicateFindings backward-compatible by returning only non-duplicate AI findings", () => {
    const det = [makeFinding({ line: 1, evidence: "eval(x);" })];
    const aiDup = makeFinding({
      id: "ai-dup",
      source: "ai",
      line: 1,
      evidence: "eval(x);"
    });
    const aiUnique = makeFinding({
      id: "ai-unique",
      ruleId: "AI-NULL-DEREF",
      title: "Possible null dereference",
      source: "ai",
      line: 8,
      evidence: "user.profile.name",
      category: "correctness"
    });

    const kept = deduplicateFindings(det, [aiDup, aiUnique]);
    expect(kept.map((f) => f.id)).toEqual(["ai-unique"]);
  });

  it("deduplicates cross-tool deterministic findings from external analyzers while normalizing paths", () => {
    const regexEval = makeFinding({
      id: "SEC-DYNAMIC-EVAL:4:10",
      filePath: "src/app.ts",
      ruleId: "SEC-DYNAMIC-EVAL",
      analyzer: "deterministic",
      line: 4,
      column: 10,
      evidence: "eval(userInput)",
      category: "security"
    });
    const semgrepEval = makeFinding({
      id: "semgrep:js-eval:4:10",
      filePath: "./src/app.ts",
      ruleId: "javascript.lang.security.audit.eval-detected",
      title: "Semgrep: eval-detected",
      analyzer: "semgrep",
      line: 4,
      column: 10,
      evidence: "eval(userInput)",
      category: "security",
      suggestedReplacement: "JSON.parse(userInput)"
    });
    const regexSecret = makeFinding({
      id: "SEC-POSSIBLE-HARDCODED-SECRET:10:1",
      filePath: "src/config.ts",
      ruleId: "SEC-POSSIBLE-HARDCODED-SECRET",
      title: "Possible hard-coded secret",
      analyzer: "deterministic",
      line: 10,
      column: 1,
      evidence: 'const apiKey = "abc12345678";',
      category: "security"
    });
    const gitleaksSecret = makeFinding({
      id: "gitleaks:generic-api-key:10:1",
      filePath: "src/config.ts",
      ruleId: "GITLEAKS-generic-api-key",
      title: "Secret detected (generic-api-key)",
      analyzer: "gitleaks",
      line: 10,
      column: 1,
      evidence: 'apiKey = "[REDACTED_SECRET]"',
      category: "security"
    });

    const result = deduplicateAllFindings([
      regexEval,
      semgrepEval,
      regexSecret,
      gitleaksSecret
    ]);
    expect(result.findings).toHaveLength(2);
    expect(result.duplicatesRemoved).toBe(2);

    const evalSurvivor = result.findings.find((f) => f.filePath?.includes("app.ts"));
    expect(evalSurvivor?.analyzer).toBe("semgrep");
    expect(evalSurvivor?.suggestedReplacement).toBe("JSON.parse(userInput)");

    const secretSurvivor = result.findings.find((f) => f.filePath?.includes("config.ts"));
    expect(secretSurvivor?.analyzer).toBe("gitleaks");
  });

  it("deduplicates cross-plugin ESLint aliases (rules-of-hooks) while keeping unrelated same-line ESLint rules separate", () => {
    const reactHooksCore = makeFinding({
      id: "ESLINT-react-hooks/rules-of-hooks:5:20",
      filePath: "src/Profile.tsx",
      ruleId: "ESLINT-react-hooks/rules-of-hooks",
      title: "ESLint: react-hooks/rules-of-hooks",
      severity: "High",
      confidence: 0.9,
      line: 5,
      column: 20,
      evidence: "const [name] = useState('Alice');",
      category: "reliability"
    });
    const reactHooksAlias = makeFinding({
      id: "ESLINT-@eslint-react/rules-of-hooks:5:20",
      filePath: "src/Profile.tsx",
      ruleId: "ESLINT-@eslint-react/rules-of-hooks",
      title: "ESLint: @eslint-react/rules-of-hooks",
      severity: "High",
      confidence: 0.9,
      line: 5,
      column: 20,
      evidence: "const [name] = useState('Alice');",
      category: "reliability"
    });
    const unrelatedUnused = makeFinding({
      id: "ESLINT-@typescript-eslint/no-unused-vars:5:12",
      filePath: "src/Profile.tsx",
      ruleId: "ESLINT-@typescript-eslint/no-unused-vars",
      title: "ESLint: @typescript-eslint/no-unused-vars",
      severity: "Low",
      confidence: 0.8,
      line: 5,
      column: 12,
      evidence: "const [name] = useState('Alice');",
      category: "quality"
    });

    const deduped = deduplicateAllFindings([
      reactHooksAlias,
      reactHooksCore,
      unrelatedUnused
    ]);
    expect(deduped.findings).toHaveLength(2);
    expect(deduped.duplicatesRemoved).toBe(1);
    expect(
      deduped.findings.some((f) => f.ruleId === "ESLINT-react-hooks/rules-of-hooks")
    ).toBe(true);
    expect(
      deduped.findings.some(
        (f) => f.ruleId === "ESLINT-@typescript-eslint/no-unused-vars"
      )
    ).toBe(true);
  });
});
