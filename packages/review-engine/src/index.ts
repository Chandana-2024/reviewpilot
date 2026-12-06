import ts from "typescript";
import { Linter } from "eslint";
import tsParser from "@typescript-eslint/parser";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import reactPlugin from "@eslint-react/eslint-plugin";
import reactHooksPlugin from "eslint-plugin-react-hooks";
import {
  filterFindingsByConfidence,
  type UnknownConfidencePolicy
} from "./confidence.js";
import {
  deduplicateAllFindings,
  mergeAndDeduplicateFindings
} from "./dedup.js";
import { applyCommentCap } from "./limits.js";
import { calculatePrRisk } from "./risk.js";
import {
  calculateCodeStrength,
  type CodeStrengthMetrics
} from "./scoring.js";
import type {
  Finding,
  ReviewRequest,
  ReviewResult,
  Severity
} from "./types.js";

export * from "./types.js";
export * from "./risk.js";
export * from "./scoring.js";
export * from "./ranking.js";
export * from "./confidence.js";
export * from "./limits.js";
export * from "./dedup.js";
export * from "./diff/index.js";
export * from "./context/index.js";
export * from "./diagnostics/index.js";
export * from "./analyzers/index.js";
export * from "./pipeline/index.js";

export interface ReviewOptions {
  minConfidence?: number | string | null | undefined;
  applyConfidenceToDeterministic?: boolean | undefined;
  unknownConfidencePolicy?: UnknownConfidencePolicy | undefined;
  maxComments?: number | string | null | undefined;
  metrics?: CodeStrengthMetrics | undefined;
}

export interface FinalizeReviewInput {
  filename: string;
  linesReviewed: number;
  limitations: string[];
  deterministicFindings: readonly Finding[];
  aiFindings?: readonly Finding[] | undefined;
}

export interface FinalizedReviewResult extends ReviewResult {
  aiAddedCount: number;
}

const MAX_LINES = 2000;

// ESLint 9 flat configuration
const eslint = new Linter();

const eslintConfig: Linter.Config[] = [
  {
    files: ["**/*.{js,jsx,ts,tsx}"],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
        ecmaFeatures: {
          jsx: true
        }
      }
    },
    plugins: {
      "@typescript-eslint":
        tsPlugin as unknown as NonNullable<
          Linter.Config["plugins"]
        >[string]
    },
    rules: {
      "no-debugger": "error",
      "no-unreachable": "error",
      "no-constant-condition": "warn",
      "no-dupe-keys": "error",
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_"
        }
      ]
    }
  },
  {
    ...reactPlugin.configs["recommended-typescript"],
    files: ["**/*.{jsx,tsx}"]
  },
  {
    ...reactHooksPlugin.configs.flat.recommended,
    files: ["**/*.{jsx,tsx}"]
  }
];

function makeFinding(params: {
  filePath: string;
  ruleId: string;
  title: string;
  severity: Severity;
  confidence: number;
  line: number;
  column: number;
  endLine?: number | undefined;
  endColumn?: number | undefined;
  evidence: string;
  explanation: string;
  suggestion: string;
  category: string;
}): Finding {
  const startLine = params.line;
  const endLine =
    params.endLine !== undefined && params.endLine >= startLine
      ? params.endLine
      : startLine;
  const startColumn = params.column;
  const endColumn =
    params.endColumn !== undefined &&
    (endLine > startLine || params.endColumn >= startColumn)
      ? params.endColumn
      : undefined;

  return {
    id: `${params.ruleId}:${params.line}:${params.column}`,
    filePath: params.filePath,
    ruleId: params.ruleId,
    title: params.title,
    severity: params.severity,
    confidence: params.confidence,
    line: params.line,
    column: params.column,
    startLine,
    endLine,
    startColumn,
    ...(endColumn !== undefined ? { endColumn } : {}),
    evidence: params.evidence.trim().slice(0, 240),
    explanation: params.explanation,
    description: params.explanation,
    suggestion: params.suggestion,
    suggestedFix: params.suggestion,
    category: params.category,
    source: "deterministic"
  };
}

function classifyEslintCategory(ruleId: string): string {
  if (
    ruleId.startsWith("react-hooks/") ||
    ruleId.includes("rules-of-hooks")
  ) {
    return "reliability";
  }
  if (
    ruleId === "no-debugger" ||
    ruleId === "no-unreachable" ||
    ruleId === "no-constant-condition" ||
    ruleId === "no-dupe-keys"
  ) {
    return "correctness";
  }
  return "quality";
}

// Run ESLint against the submitted source code in memory.
function runEslint(code: string, filename: string): Finding[] {
  const messages = eslint.verify(code, eslintConfig, {
    filename
  });

  // TypeScript transpilation below handles syntax diagnostics.
  // Skip ESLint parser errors here to avoid duplicate findings.
  return messages
    .filter((message) => message.ruleId !== null)
    .map((message) => {
      const line = message.line ?? 1;
      const column = message.column ?? 1;
      const ruleId = message.ruleId ?? "ESLINT-UNKNOWN";

      const severity: Severity =
        message.severity === 2 ? "Medium" : "Low";

      const sourceLine = code.split(/\r?\n/)[line - 1] ?? "";
      const suggestion =
        message.suggestions?.[0]?.desc ??
        "Review this lint finding and update the code according to the rule.";

      return makeFinding({
        filePath: filename,
        ruleId: `ESLINT-${ruleId}`,
        title: `ESLint: ${ruleId}`,
        severity,
        confidence: message.severity === 2 ? 0.9 : 0.8,
        line,
        column,
        endLine: message.endLine,
        endColumn: message.endColumn,
        evidence: sourceLine,
        explanation: message.message,
        suggestion,
        category: classifyEslintCategory(ruleId)
      });
    });
}

/**
 * Collect deterministic findings without calculating final PR risk or applying presentation caps.
 */
export function collectDeterministicFindings(input: ReviewRequest): {
  findings: Finding[];
  linesReviewed: number;
  limitations: string[];
} {
  const lines = input.code.split(/\r?\n/);

  if (lines.length > MAX_LINES) {
    throw new Error(
      `File has ${lines.length} lines; maximum is ${MAX_LINES}.`
    );
  }

  const findings: Finding[] = [];
  const isTs = /\.tsx?$/.test(input.filename);
  const isJsLike = /\.(jsx?|tsx?)$/.test(input.filename);

  // 1. Run ESLint for JavaScript and TypeScript files.
  if (isJsLike) {
    findings.push(...runEslint(input.code, input.filename));
  }

  // 2. Existing TypeScript syntax diagnostics.
  if (isJsLike) {
    const sourceFile = ts.createSourceFile(
      input.filename,
      input.code,
      ts.ScriptTarget.Latest,
      true
    );

    const transpile = ts.transpileModule(input.code, {
      fileName: input.filename,
      reportDiagnostics: true,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        allowJs: true
      }
    });

    for (const diagnostic of transpile.diagnostics ?? []) {
      if (diagnostic.category !== ts.DiagnosticCategory.Error) {
        continue;
      }

      const start = diagnostic.start ?? 0;
      const pos = ts.getLineAndCharacterOfPosition(sourceFile, start);

      findings.push(
        makeFinding({
          filePath: input.filename,
          ruleId: "TS-SYNTAX",
          title: "Possible syntax error",
          severity: "High",
          confidence: 0.95,
          line: pos.line + 1,
          column: pos.character + 1,
          evidence: ts.flattenDiagnosticMessageText(
            diagnostic.messageText,
            " "
          ),
          explanation:
            "The TypeScript parser reported a syntax diagnostic. This check does not perform full project type checking.",
          suggestion:
            "Fix the syntax issue, then run your project's compiler and test suite.",
          category: "correctness"
        })
      );
    }
  }

  // 3. Existing deterministic security checks.
  lines.forEach((lineText, index) => {
    const line = index + 1;

    const checks: Array<{
      regex: RegExp;
      ruleId: string;
      title: string;
      severity: Severity;
      confidence: number;
      explanation: string;
      suggestion: string;
    }> = [
      {
        regex: /\beval\s*\(/,
        ruleId: "SEC-DYNAMIC-EVAL",
        title: "Dynamic code execution with eval",
        severity: "High",
        confidence: 0.91,
        explanation:
          "Evaluating a string as code can turn untrusted input into executable code and makes behavior difficult to audit.",
        suggestion:
          "Avoid eval. Use explicit parsing, a lookup table, or a safe expression parser for the specific requirement."
      },
      {
        regex: /\bnew\s+Function\s*\(/,
        ruleId: "SEC-DYNAMIC-FUNCTION",
        title: "Dynamic code execution with Function constructor",
        severity: "High",
        confidence: 0.9,
        explanation:
          "The Function constructor compiles a string into executable JavaScript and can create injection risk if any part is untrusted.",
        suggestion:
          "Replace dynamically constructed code with ordinary functions and explicit data handling."
      },
      {
        regex: /\.innerHTML\s*=/,
        ruleId: "SEC-DOM-INNERHTML",
        title: "Direct innerHTML assignment",
        severity: "Medium",
        confidence: 0.78,
        explanation:
          "Assigning HTML strings can introduce DOM-based cross-site scripting when the value includes untrusted content.",
        suggestion:
          "Prefer textContent or framework-safe rendering. If HTML is required, sanitize it with a well-maintained sanitizer and define a strict trust boundary."
      },
      {
        regex:
          /\b(?:api[_-]?key|secret|password|access[_-]?token)\b\s*[:=]\s*['"][^'"]{8,}['"]/i,
        ruleId: "SEC-POSSIBLE-HARDCODED-SECRET",
        title: "Possible hard-coded secret",
        severity: "High",
        confidence: 0.62,
        explanation:
          "This assignment resembles a hard-coded credential. The pattern is heuristic and can flag test fixtures or placeholders.",
        suggestion:
          "If this is a real credential, revoke and rotate it. Load secrets from a managed secret store or environment configuration; do not commit the secret."
      }
    ];

    for (const check of checks) {
      const match = check.regex.exec(lineText);

      if (match?.index !== undefined) {
        findings.push(
          makeFinding({
            filePath: input.filename,
            ruleId: check.ruleId,
            title: check.title,
            severity: check.severity,
            confidence: check.confidence,
            line,
            column: match.index + 1,
            endLine: line,
            endColumn: match.index + 1 + match[0].length,
            evidence: lineText,
            explanation: check.explanation,
            suggestion: check.suggestion,
            category: "security"
          })
        );
      }
    }
  });

  const deduped = deduplicateAllFindings(findings).findings;

  return {
    findings: deduped,
    linesReviewed: lines.length,
    limitations: [
      "Only a small set of deterministic rules is enabled in Phase 1.",
      ...(isTs
        ? [
            "Syntax transpilation is not full TypeScript type checking; project tsconfig, imports, and types are not resolved."
          ]
        : []),
      "ESLint runs without full project type information.",
      "No submitted code is executed.",
      "A clean result is not a guarantee of security or correctness."
    ]
  };
}

/**
 * Finalize a review after deterministic and verified AI findings are available:
 * 1. Merge & deduplicate all findings.
 * 2. Filter low-confidence AI findings (preserving deterministic & unknown confidence per policy).
 * 3. Calculate final PR risk and Code Strength Score on the complete finding list.
 * 4. Rank findings and apply the configurable presentation cap while retaining `allFindings`.
 */
export function finalizeReview(
  input: FinalizeReviewInput,
  options?: ReviewOptions
): FinalizedReviewResult {
  const aiList = input.aiFindings ?? [];
  const merged = mergeAndDeduplicateFindings(
    input.deterministicFindings,
    aiList
  );

  const confidenceFiltered = filterFindingsByConfidence(merged.findings, {
    minConfidence: options?.minConfidence,
    applyToDeterministic: options?.applyConfidenceToDeterministic,
    unknownConfidencePolicy: options?.unknownConfidencePolicy
  });

  const acceptedFindings = confidenceFiltered.accepted;
  const aiAddedCount = acceptedFindings.filter((f) => f.source === "ai").length;

  const riskAssessment = calculatePrRisk(acceptedFindings, {
    filename: input.filename
  });

  const codeStrength = calculateCodeStrength(acceptedFindings, {
    metrics: options?.metrics
  });

  const capped = applyCommentCap(acceptedFindings, {
    maxComments: options?.maxComments,
    filename: input.filename
  });

  const highOrCritical = capped.allFindings.filter(
    (f) => f.severity === "Critical" || f.severity === "High"
  );
  const medium = capped.allFindings.filter((f) => f.severity === "Medium");

  const summary =
    capped.allFindings.length === 0
      ? `No findings from the current Phase 1 rules. Code Strength Score: ${codeStrength.score}/100 (measured dimensions only). This does not prove the code is bug-free.`
      : `Found ${capped.allFindings.length} potential issue(s): ${highOrCritical.length} high/critical and ${medium.length} medium. Code Strength Score: ${codeStrength.score}/100. Review the evidence and validate findings before merging.`;

  const limitations = [...input.limitations];
  if (capped.truncated) {
    limitations.push(
      `Showing top ${capped.presentedFindings.length} of ${capped.totalCount} finding(s) due to comment cap (${capped.maxComments}).`
    );
  }

  return {
    filename: input.filename,
    findings: capped.presentedFindings,
    allFindings: capped.allFindings,
    summary,
    prRisk: riskAssessment.level,
    riskAssessment,
    codeStrength,
    findingStats: {
      totalCount: capped.totalCount,
      presentedCount: capped.presentedFindings.length,
      omittedCount: capped.omittedFindings.length,
      maxComments: capped.maxComments,
      truncated: capped.truncated,
      filteredByConfidenceCount: confidenceFiltered.filteredOut.length,
      duplicatesRemovedCount: merged.duplicatesRemoved
    },
    linesReviewed: input.linesReviewed,
    limitations,
    aiAddedCount
  };
}

export function reviewCode(
  input: ReviewRequest,
  options?: ReviewOptions
): ReviewResult {
  const deterministic = collectDeterministicFindings(input);

  const finalized = finalizeReview(
    {
      filename: input.filename,
      linesReviewed: deterministic.linesReviewed,
      limitations: deterministic.limitations,
      deterministicFindings: deterministic.findings,
      aiFindings: []
    },
    options
  );

  const { aiAddedCount: _ignored, ...reviewResult } = finalized;
  return reviewResult;
}
