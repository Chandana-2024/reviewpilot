import type { Finding } from "../types.js";
import type { ChangedFile } from "../diff/types.js";
import type { AstContextResult } from "./types.js";

export type ContextSnippetKind =
  | "changed-code"
  | "function-definition"
  | "type-or-interface"
  | "caller-or-callee"
  | "related-test";

export interface TokenEstimator {
  readonly name: string;
  estimateTokens(text: string): number;
}

/**
 * Conservative heuristic token estimator (~3.5 chars per token + overhead).
 * Designed to be swapped with a provider-specific tokenizer later.
 */
export const conservativeTokenEstimator: TokenEstimator = {
  name: "conservative-char-estimator",
  estimateTokens(text: string): number {
    if (!text) return 0;
    return Math.ceil(text.length / 3.5);
  }
};

export interface ContextSnippet {
  id: string;
  kind: ContextSnippetKind;
  priority: number;
  filePath: string;
  startLine: number;
  endLine: number;
  label: string;
  content: string;
  tokens: number;
  truncated: boolean;
}

export interface ExcludedContextEntry {
  id: string;
  kind: ContextSnippetKind;
  priority: number;
  filePath: string;
  startLine: number;
  endLine: number;
  label: string;
  tokens: number;
  reason: "duplicate" | "token-budget" | "secret-excluded";
}

export interface ContextPackage {
  targetFilePath: string;
  tokenBudget: number;
  estimatedTokens: number;
  estimatorName: string;
  included: ContextSnippet[];
  excluded: ExcludedContextEntry[];
  redactedSecretsCount: number;
}

export interface SecretFindingHint {
  filePath?: string | undefined;
  line: number;
  startLine?: number | undefined;
  endLine?: number | undefined;
  evidence?: string | undefined;
  ruleId?: string | undefined;
  category?: string | undefined;
}

export interface ContextBuilderOptions {
  /** Maximum total token budget for this context package (default: 4000). */
  tokenBudget?: number | undefined;
  /** Custom pluggable token estimator (defaults to conservativeTokenEstimator). */
  estimator?: TokenEstimator | undefined;
  /** Secret findings discovered by deterministic or external secret scanners. */
  secretFindings?: readonly SecretFindingHint[] | undefined;
}

const KNOWN_SECRET_VALUE_PATTERNS: ReadonlyArray<RegExp> = [
  /gsk_[A-Za-z0-9_-]{8,}/g,
  /sk-[A-Za-z0-9_-]{12,}/g,
  /ghp_[A-Za-z0-9]{16,}/g,
  /github_pat_[A-Za-z0-9_]{16,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /(\b(?:api[_-]?key|secret|password|access[_-]?token)\b\s*[:=]\s*)(['"])[^'"]{8,}\2/gi
];

function sanitizeSnippetContent(
  content: string,
  filePath: string,
  startLine: number,
  endLine: number,
  secretFindings: readonly SecretFindingHint[]
): { sanitized: string; redactedCount: number } {
  let redactedCount = 0;
  const lines = content.split(/\r?\n/);

  // 1. Redact any line/evidence explicitly flagged by secret scanning.
  for (const finding of secretFindings) {
    if (finding.filePath && finding.filePath !== filePath) {
      continue;
    }
    const fStart = finding.startLine ?? finding.line;
    const fEnd = Math.max(fStart, finding.endLine ?? fStart);
    if (fEnd < startLine || fStart > endLine) {
      continue;
    }

    for (let ln = Math.max(startLine, fStart); ln <= Math.min(endLine, fEnd); ln++) {
      const idx = ln - startLine;
      if (lines[idx] !== undefined && !lines[idx]!.includes("[REDACTED_SECRET]")) {
        lines[idx] = "[REDACTED_SECRET_LINE]";
        redactedCount += 1;
      }
    }
  }

  let joined = lines.join("\n");

  // 2. Scrub any inline secret literals matching known credential patterns.
  for (const pattern of KNOWN_SECRET_VALUE_PATTERNS) {
    pattern.lastIndex = 0;
    joined = joined.replace(pattern, (...args) => {
      redactedCount += 1;
      // Preserve key assignment prefix if captured in group 1
      if (typeof args[1] === "string" && typeof args[2] === "string") {
        return `${args[1]}${args[2]}[REDACTED_SECRET]${args[2]}`;
      }
      return "[REDACTED_SECRET]";
    });
  }

  return { sanitized: joined, redactedCount };
}

function truncateAtLineBoundary(
  text: string,
  maxTokens: number,
  estimator: TokenEstimator
): { text: string; tokens: number; truncated: boolean } | null {
  if (maxTokens <= 10) return null;
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  const marker = "// ... [truncated to fit token budget]";

  for (const line of lines) {
    const candidate = [...kept, line, marker].join("\n");
    if (estimator.estimateTokens(candidate) > maxTokens) {
      break;
    }
    kept.push(line);
  }

  if (kept.length === 0) {
    return null;
  }

  const finalText = [...kept, marker].join("\n");
  return {
    text: finalText,
    tokens: estimator.estimateTokens(finalText),
    truncated: true
  };
}

function buildChangedCodeSnippet(
  changedFile: ChangedFile,
  sourceCode: string
): Array<{
  id: string;
  startLine: number;
  endLine: number;
  label: string;
  content: string;
}> {
  const fileLines = sourceCode.split(/\r?\n/);

  if (changedFile.hunks.length === 0) {
    const endLine = Math.min(fileLines.length, 120);
    return [
      {
        id: `changed:${changedFile.path}:1-${endLine}`,
        startLine: 1,
        endLine,
        label: `Changed file ${changedFile.path}`,
        content: fileLines.slice(0, endLine).join("\n")
      }
    ];
  }

  return changedFile.hunks.map((hunk, idx) => {
    const hunkStart = Math.max(1, hunk.newStart);
    const hunkEnd = Math.max(
      hunkStart,
      Math.min(fileLines.length, hunk.newStart + Math.max(1, hunk.newCount) - 1)
    );
    const snippetLines = fileLines.slice(hunkStart - 1, hunkEnd);
    const numbered = snippetLines
      .map((ln, offset) => `${hunkStart + offset}: ${ln}`)
      .join("\n");
    return {
      id: `changed:${changedFile.path}:${hunkStart}-${hunkEnd}#${idx}`,
      startLine: hunkStart,
      endLine: hunkEnd,
      label: `Changed hunk ${hunk.header}`,
      content: numbered
    };
  });
}

function isSecretLikeFinding(f: SecretFindingHint): boolean {
  const rule = (f.ruleId ?? "").toUpperCase();
  const cat = (f.category ?? "").toLowerCase();
  return (
    rule.includes("SECRET") ||
    rule.startsWith("GITLEAKS") ||
    cat === "secret" ||
    cat === "secrets"
  );
}

/**
 * Build a priority-ordered, deduplicated, secret-safe, token-budgeted context package
 * for AI review of a changed file.
 */
export function buildContextPackage(params: {
  changedFile: ChangedFile;
  sourceCode: string;
  astContext?: AstContextResult | undefined;
  options?: ContextBuilderOptions | undefined;
}): ContextPackage {
  const tokenBudget = Math.max(
    0,
    Math.floor(params.options?.tokenBudget ?? 4000)
  );
  const estimator = params.options?.estimator ?? conservativeTokenEstimator;
  const secretHints = (params.options?.secretFindings ?? []).filter(
    (f) => isSecretLikeFinding(f) || (f.ruleId === undefined && f.category === undefined)
  );

  interface Candidate {
    id: string;
    kind: ContextSnippetKind;
    priority: number;
    filePath: string;
    startLine: number;
    endLine: number;
    label: string;
    content: string;
  }

  const candidates: Candidate[] = [];

  // Priority 100: Changed code / hunks
  for (const hunkSnippet of buildChangedCodeSnippet(
    params.changedFile,
    params.sourceCode
  )) {
    candidates.push({
      id: hunkSnippet.id,
      kind: "changed-code",
      priority: 100,
      filePath: params.changedFile.path,
      startLine: hunkSnippet.startLine,
      endLine: hunkSnippet.endLine,
      label: hunkSnippet.label,
      content: hunkSnippet.content
    });
  }

  const ast = params.astContext;
  if (ast) {
    // Priority 80-85: Enclosing/changed function definitions & classes
    for (const fn of ast.functionDefinitions) {
      candidates.push({
        id: `fn:${fn.filePath}:${fn.startLine}-${fn.endLine}:${fn.name}`,
        kind: "function-definition",
        priority: fn.touchesChangedLines ? 85 : fn.isExported ? 75 : 65,
        filePath: fn.filePath,
        startLine: fn.startLine,
        endLine: fn.endLine,
        label: `${fn.kind} ${fn.name}`,
        content: fn.code
      });
    }

    // Priority 70: Interfaces & type aliases
    for (const typeItem of [...ast.interfaces, ...ast.typeAliases]) {
      candidates.push({
        id: `type:${typeItem.filePath}:${typeItem.startLine}-${typeItem.endLine}:${typeItem.name}`,
        kind: "type-or-interface",
        priority: typeItem.filePath === params.changedFile.path ? 72 : 68,
        filePath: typeItem.filePath,
        startLine: typeItem.startLine,
        endLine: typeItem.endLine,
        label: `${typeItem.kind} ${typeItem.name}`,
        content: typeItem.code
      });
    }

    // Priority 55-60: Callees & callers
    for (const callee of ast.callees) {
      candidates.push({
        id: `callee:${callee.calleeFilePath}:${callee.calleeStartLine}-${callee.calleeEndLine}:${callee.calleeName}`,
        kind: "caller-or-callee",
        priority: 60,
        filePath: callee.calleeFilePath,
        startLine: callee.calleeStartLine,
        endLine: callee.calleeEndLine,
        label: `Callee ${callee.calleeName} (called at L${callee.callSiteLine})`,
        content: callee.snippet
      });
    }

    for (const caller of ast.callers) {
      candidates.push({
        id: `caller:${caller.callerFilePath}:${caller.callSiteLine}:${caller.callerName}`,
        kind: "caller-or-callee",
        priority: 52,
        filePath: caller.callerFilePath,
        startLine: caller.callerStartLine,
        endLine: caller.callerEndLine,
        label: `Caller ${caller.callerName} -> ${caller.calleeName}`,
        content: caller.snippet
      });
    }

    // Priority 40: Related tests
    for (const testFile of ast.relatedTests) {
      candidates.push({
        id: `test:${testFile.filePath}`,
        kind: "related-test",
        priority: testFile.reason === "imports-target" ? 42 : 38,
        filePath: testFile.filePath,
        startLine: 1,
        endLine: testFile.lineCount,
        label: `Related test (${testFile.reason})`,
        content: testFile.excerpt
      });
    }
  }

  // Sort deterministically by priority descending, then filePath & startLine ascending.
  candidates.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if (a.filePath !== b.filePath) return a.filePath < b.filePath ? -1 : 1;
    if (a.startLine !== b.startLine) return a.startLine - b.startLine;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const included: ContextSnippet[] = [];
  const excluded: ExcludedContextEntry[] = [];
  const seenLocations = new Set<string>();
  const seenContentHashes = new Set<string>();

  let usedTokens = 0;
  let redactedSecretsCount = 0;

  for (const candidate of candidates) {
    const locationKey = `${candidate.filePath}:${candidate.startLine}-${candidate.endLine}`;
    const contentKey = `${candidate.filePath}:${candidate.content.trim()}`;

    if (seenLocations.has(locationKey) || seenContentHashes.has(contentKey)) {
      excluded.push({
        id: candidate.id,
        kind: candidate.kind,
        priority: candidate.priority,
        filePath: candidate.filePath,
        startLine: candidate.startLine,
        endLine: candidate.endLine,
        label: candidate.label,
        tokens: estimator.estimateTokens(candidate.content),
        reason: "duplicate"
      });
      continue;
    }

    const { sanitized, redactedCount } = sanitizeSnippetContent(
      candidate.content,
      candidate.filePath,
      candidate.startLine,
      candidate.endLine,
      secretHints
    );
    redactedSecretsCount += redactedCount;

    // Never include non-changed-code context whose entire payload was a secret.
    if (
      redactedCount > 0 &&
      candidate.kind !== "changed-code" &&
      sanitized.replace(/\[REDACTED_SECRET(?:_LINE)?\]/g, "").trim().length < 10
    ) {
      excluded.push({
        id: candidate.id,
        kind: candidate.kind,
        priority: candidate.priority,
        filePath: candidate.filePath,
        startLine: candidate.startLine,
        endLine: candidate.endLine,
        label: candidate.label,
        tokens: estimator.estimateTokens(candidate.content),
        reason: "secret-excluded"
      });
      continue;
    }

    const tokens = estimator.estimateTokens(sanitized);
    const remaining = tokenBudget - usedTokens;

    if (tokens <= remaining) {
      seenLocations.add(locationKey);
      seenContentHashes.add(contentKey);
      usedTokens += tokens;
      included.push({
        ...candidate,
        content: sanitized,
        tokens,
        truncated: false
      });
      continue;
    }

    // Try safe line-boundary truncation if remaining budget is meaningful (especially for changed-code).
    const truncated = truncateAtLineBoundary(sanitized, remaining, estimator);
    if (truncated && (candidate.kind === "changed-code" || remaining >= 60)) {
      seenLocations.add(locationKey);
      seenContentHashes.add(contentKey);
      usedTokens += truncated.tokens;
      included.push({
        ...candidate,
        content: truncated.text,
        tokens: truncated.tokens,
        truncated: true
      });
      continue;
    }

    excluded.push({
      id: candidate.id,
      kind: candidate.kind,
      priority: candidate.priority,
      filePath: candidate.filePath,
      startLine: candidate.startLine,
      endLine: candidate.endLine,
      label: candidate.label,
      tokens,
      reason: "token-budget"
    });
  }

  return {
    targetFilePath: params.changedFile.path,
    tokenBudget,
    estimatedTokens: usedTokens,
    estimatorName: estimator.name,
    included,
    excluded,
    redactedSecretsCount
  };
}

export function extractSecretFindingsForContext(
  findings: readonly Finding[]
): SecretFindingHint[] {
  return findings.filter((f) => isSecretLikeFinding(f));
}
