import ts from "typescript";
import { Linter } from "eslint";
import tsParser from "@typescript-eslint/parser";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import reactPlugin from "@eslint-react/eslint-plugin";
import reactHooksPlugin from "eslint-plugin-react-hooks";
import securityPlugin from "eslint-plugin-security";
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
        >[string],
      security:
        securityPlugin as unknown as NonNullable<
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
      ],
      "security/detect-eval-with-expression": "error",
      "security/detect-child-process": "warn",
      "security/detect-non-literal-regexp": "warn",
      "security/detect-non-literal-fs-filename": "warn",
      "security/detect-unsafe-regex": "warn",
      "security/detect-pseudoRandomBytes": "warn",
      "security/detect-disable-mustache-escape": "warn",
      "security/detect-no-csrf-before-method-override": "warn",
      "security/detect-new-buffer": "warn",
      "security/detect-possible-timing-attacks": "warn"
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
    ruleId.startsWith("security/") ||
    ruleId.includes("dangerously-set-innerhtml")
  ) {
    return "security";
  }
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

/**
 * Consistent severity mapping for ESLint rules based on security/runtime impact.
 */
function resolveEslintSeverity(
  ruleId: string,
  eslintSeverity: number
): Severity {
  if (ruleId === "security/detect-eval-with-expression") {
    return "Critical";
  }
  if (
    ruleId === "security/detect-child-process" ||
    ruleId === "security/detect-non-literal-fs-filename" ||
    ruleId.includes("dangerously-set-innerhtml") ||
    ruleId === "react-hooks/rules-of-hooks" ||
    ruleId === "@eslint-react/rules-of-hooks"
  ) {
    return "High";
  }
  if (ruleId.startsWith("security/")) {
    return eslintSeverity === 2 ? "High" : "Medium";
  }
  return eslintSeverity === 2 ? "Medium" : "Low";
}

const SYNC_FS_METHODS = new Set([
  "readFileSync",
  "writeFileSync",
  "appendFileSync",
  "readdirSync",
  "statSync",
  "lstatSync",
  "copyFileSync",
  "unlinkSync",
  "mkdirSync",
  "rmdirSync",
  "rmSync",
  "accessSync"
]);

const HANDLER_NAME_REGEX =
  /^(?:handle|on|serve|process)[A-Z_]|(?:Handler|Controller|Route|Middleware)$/i;

function isRequestOrAsyncFunction(node: ts.Node): boolean {
  if (
    !ts.isFunctionDeclaration(node) &&
    !ts.isFunctionExpression(node) &&
    !ts.isArrowFunction(node) &&
    !ts.isMethodDeclaration(node)
  ) {
    return false;
  }

  // Any async function risks blocking the event loop on synchronous fs I/O.
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  if (modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) {
    return true;
  }

  const fnName =
    (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) &&
    node.name &&
    ts.isIdentifier(node.name)
      ? node.name.text
      : "";
  if (fnName && HANDLER_NAME_REGEX.test(fnName)) {
    return true;
  }

  // Detect standard Node/Express/Fastify/Koa handler parameter pairs.
  const paramNames = node.parameters
    .map((p) => (ts.isIdentifier(p.name) ? p.name.text.replace(/^_+/, "").toLowerCase() : ""))
    .filter(Boolean);
  if (
    paramNames.length >= 2 &&
    ((paramNames[0] === "req" && paramNames[1] === "res") ||
      (paramNames[0] === "request" && paramNames[1] === "reply") ||
      (paramNames[0] === "ctx" && paramNames[1] === "next"))
  ) {
    return true;
  }

  return false;
}

function collectCommentOnlyLines(code: string, filename: string): Set<number> {
  const commentOnlyLines = new Set<number>();
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    /\.(jsx|tsx)$/.test(filename) ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard,
    code
  );
  const codeLines = new Set<number>();
  const commentLines = new Set<number>();

  const lineOf = (pos: number): number => {
    let line = 1;
    for (let i = 0; i < pos && i < code.length; i += 1) {
      if (code.charCodeAt(i) === 10) line += 1;
    }
    return line;
  };

  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    const start = scanner.getTokenPos();
    const end = scanner.getTextPos();
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const startLine = lineOf(start);
      const endLine = lineOf(Math.max(start, end - 1));
      for (let ln = startLine; ln <= endLine; ln += 1) {
        commentLines.add(ln);
      }
    } else if (
      token !== ts.SyntaxKind.WhitespaceTrivia &&
      token !== ts.SyntaxKind.NewLineTrivia
    ) {
      codeLines.add(lineOf(start));
    }
    token = scanner.scan();
  }

  for (const ln of commentLines) {
    if (!codeLines.has(ln)) {
      commentOnlyLines.add(ln);
    }
  }
  return commentOnlyLines;
}

function collectAstSecurityAndPerfFindings(
  sourceFile: ts.SourceFile,
  filename: string,
  lines: readonly string[]
): Finding[] {
  const findings: Finding[] = [];
  const importedSyncFsNames = new Set<string>();
  const importedFsNamespaces = new Set<string>();

  for (const stmt of sourceFile.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      (stmt.moduleSpecifier.text === "fs" ||
        stmt.moduleSpecifier.text === "node:fs")
    ) {
      const clause = stmt.importClause;
      if (!clause) continue;
      if (clause.name) {
        importedFsNamespaces.add(clause.name.text);
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          importedFsNamespaces.add(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            const imported = (el.propertyName ?? el.name).text;
            if (SYNC_FS_METHODS.has(imported)) {
              importedSyncFsNames.add(el.name.text);
            }
          }
        }
      }
    }
  }

  const visit = (node: ts.Node, inHandlerOrAsync: boolean): void => {
    const nextInHandler = inHandlerOrAsync || isRequestOrAsyncFunction(node);

    // 1. Dynamic eval(...) calls (AST ignores comments and string literals)
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "eval"
    ) {
      const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      const endPos = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
      const line = pos.line + 1;
      findings.push(
        makeFinding({
          filePath: filename,
          ruleId: "SEC-DYNAMIC-EVAL",
          title: "Dynamic code execution with eval",
          severity: "Critical",
          confidence: 0.91,
          line,
          column: pos.character + 1,
          endLine: endPos.line + 1,
          endColumn: endPos.character + 1,
          evidence: lines[line - 1] ?? node.getText(sourceFile),
          explanation:
            "Evaluating a string as code can turn untrusted input into executable code and makes behavior difficult to audit.",
          suggestion:
            "Avoid eval. Use explicit parsing, a lookup table, or a safe expression parser for the specific requirement.",
          category: "security"
        })
      );
    }

    // 2. Dynamic new Function(...) calls (AST ignores comments and string literals)
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "Function"
    ) {
      const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      const endPos = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
      const line = pos.line + 1;
      findings.push(
        makeFinding({
          filePath: filename,
          ruleId: "SEC-DYNAMIC-FUNCTION",
          title: "Dynamic code execution with Function constructor",
          severity: "Critical",
          confidence: 0.9,
          line,
          column: pos.character + 1,
          endLine: endPos.line + 1,
          endColumn: endPos.character + 1,
          evidence: lines[line - 1] ?? node.getText(sourceFile),
          explanation:
            "The Function constructor compiles a string into executable JavaScript and can create injection risk if any part is untrusted.",
          suggestion:
            "Replace dynamically constructed code with ordinary functions and explicit data handling.",
          category: "security"
        })
      );
    }

    // 3. Direct .innerHTML = ... assignments (AST ignores comments and string literals)
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      node.left.name.text === "innerHTML"
    ) {
      const pos = sourceFile.getLineAndCharacterOfPosition(node.left.getStart(sourceFile));
      const endPos = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
      const line = pos.line + 1;
      findings.push(
        makeFinding({
          filePath: filename,
          ruleId: "SEC-DOM-INNERHTML",
          title: "Direct innerHTML assignment",
          severity: "High",
          confidence: 0.78,
          line,
          column: pos.character + 1,
          endLine: endPos.line + 1,
          endColumn: endPos.character + 1,
          evidence: lines[line - 1] ?? node.getText(sourceFile),
          explanation:
            "Assigning HTML strings can introduce DOM-based cross-site scripting when the value includes untrusted content.",
          suggestion:
            "Prefer textContent or framework-safe rendering. If HTML is required, sanitize it with a well-maintained sanitizer and define a strict trust boundary.",
          category: "security"
        })
      );
    }

    // 4. Synchronous fs I/O inside request handlers or async functions
    if (nextInHandler && ts.isCallExpression(node)) {
      let matchedMethod: string | null = null;
      if (
        ts.isIdentifier(node.expression) &&
        importedSyncFsNames.has(node.expression.text)
      ) {
        matchedMethod = node.expression.text;
      } else if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        importedFsNamespaces.has(node.expression.expression.text) &&
        SYNC_FS_METHODS.has(node.expression.name.text)
      ) {
        matchedMethod = node.expression.name.text;
      }

      if (matchedMethod) {
        const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        const endPos = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
        const line = pos.line + 1;
        findings.push(
          makeFinding({
            filePath: filename,
            ruleId: "PERF-SYNC-FS-IN-HANDLER",
            title: `Synchronous filesystem call (${matchedMethod}) in handler/async function`,
            severity: "Medium",
            confidence: 0.78,
            line,
            column: pos.character + 1,
            endLine: endPos.line + 1,
            endColumn: endPos.character + 1,
            evidence: lines[line - 1] ?? node.getText(sourceFile),
            explanation: `Calling ${matchedMethod} inside a request handler or async function blocks the Node.js event loop for all concurrent requests.`,
            suggestion:
              "Use the asynchronous fs/promises equivalent (e.g., readFile) or load static files once at module startup.",
            category: "performance"
          })
        );
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextInHandler));
  };

  visit(sourceFile, false);
  return findings;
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

      const severity = resolveEslintSeverity(ruleId, message.severity);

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

    findings.push(
      ...collectAstSecurityAndPerfFindings(
        sourceFile,
        input.filename,
        lines
      )
    );
  }

  // 3. Heuristic secret check on non-comment lines (secrets intentionally live in string literals).
  const commentOnlyLines = isJsLike
    ? collectCommentOnlyLines(input.code, input.filename)
    : new Set<number>();
  const secretRegex =
    /\b(?:api[_-]?key|secret|password|access[_-]?token)\b\s*[:=]\s*['"][^'"]{8,}['"]/i;
  lines.forEach((lineText, index) => {
    const line = index + 1;
    if (commentOnlyLines.has(line)) return;

    const match = secretRegex.exec(lineText);
    if (match?.index !== undefined) {
      findings.push(
        makeFinding({
          filePath: input.filename,
          ruleId: "SEC-POSSIBLE-HARDCODED-SECRET",
          title: "Possible hard-coded secret",
          severity: "High",
          confidence: 0.62,
          line,
          column: match.index + 1,
          endLine: line,
          endColumn: match.index + 1 + match[0].length,
          evidence: lineText,
          explanation:
            "This assignment resembles a hard-coded credential. The pattern is heuristic and can flag test fixtures or placeholders.",
          suggestion:
            "If this is a real credential, revoke and rotate it. Load secrets from a managed secret store or environment configuration; do not commit the secret.",
          category: "security"
        })
      );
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
