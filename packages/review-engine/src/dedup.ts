import type { Finding, Severity } from "./types.js";

export interface DeduplicationResult {
  findings: Finding[];
  duplicatesRemoved: number;
}

export interface MergeDeduplicationResult {
  findings: Finding[];
  aiAddedCount: number;
  duplicatesRemoved: number;
}

const SEVERITY_RANK: Record<Severity, number> = {
  Critical: 5,
  High: 4,
  Medium: 3,
  Low: 2,
  Info: 1
};

const ISSUE_CONCEPTS: ReadonlyArray<{ concept: string; pattern: RegExp }> = [
  {
    concept: "dynamic-eval",
    pattern:
      /\bsec-dynamic-eval\b|\beval\b|eval[_-]?(?:injection|execution|with[_-]?expression)/i
  },
  {
    concept: "dynamic-function",
    pattern:
      /\bsec-dynamic-function\b|\bnew\s+function\b|function[_-]?constructor/i
  },
  {
    concept: "dom-xss",
    pattern:
      /\bsec-dom-innerhtml\b|\binnerhtml\b|dom[_-]?xss|\bxss\b|cross[_-]?site[_-]?scripting/i
  },
  {
    concept: "hardcoded-secret",
    pattern:
      /\bsec-possible-hardcoded-secret\b|\bgitleaks[-:]|hard[_-]?coded[_-]?(?:secret|credential|password|key|token)|secret[_-]?leak|generic-api-key|aws-access-token|github-pat|private-key/i
  },
  {
    concept: "command-injection",
    pattern:
      /command[_-]?injection|os[_-]?command|shell[_-]?injection|detect-child-process|child[_-]?process/i
  },
  {
    concept: "unsafe-regex",
    pattern: /detect-unsafe-regex|redos|unsafe[_-]?regex|catastrophic[_-]?backtrack/i
  },
  {
    concept: "non-literal-fs",
    pattern: /detect-non-literal-fs-filename|path[_-]?traversal|directory[_-]?traversal/i
  },
  {
    concept: "sql-injection",
    pattern: /\bsqli\b|sql[_-]?injection/i
  },
  {
    concept: "ssrf",
    pattern: /\bssrf\b|server[_-]?side[_-]?request/i
  },
  {
    concept: "csrf",
    pattern: /\bcsrf\b|cross[_-]?site[_-]?request/i
  },
  {
    concept: "prototype-pollution",
    pattern: /prototype[_-]?pollution/i
  },
  {
    concept: "open-redirect",
    pattern: /open[_-]?redirect/i
  },
  {
    concept: "insecure-auth",
    pattern: /auth[_-]?bypass|broken[_-]?auth|weak[_-]?jwt|missing[_-]?auth/i
  },
  {
    concept: "debugger",
    pattern: /\beslint-no-debugger\b|\bno-debugger\b|\bdebugger\b/i
  },
  {
    concept: "unreachable",
    pattern: /\beslint-no-unreachable\b|\bno-unreachable\b|\bunreachable\b/i
  },
  {
    concept: "constant-condition",
    pattern:
      /\beslint-no-constant-condition\b|\bno-constant-condition\b|constant[_-]?condition/i
  },
  {
    concept: "dupe-keys",
    pattern:
      /\beslint-no-dupe-keys\b|\bno-dupe-keys\b|duplicate[_-]?(?:object[_-]?)?key/i
  },
  {
    concept: "unused-vars",
    pattern: /no-unused-vars|unused[_-]?(?:var|variable|import)/i
  },
  {
    concept: "rules-of-hooks",
    pattern: /rules-of-hooks|conditional[_-]?hook/i
  },
  {
    concept: "syntax",
    pattern: /\bts-syntax\b|syntax[_-]?error/i
  }
];

function normalizePath(filePath?: string): string {
  return (filePath ?? "")
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .trim();
}

function normalizeEvidence(evidence: string): string {
  return evidence.trim().replace(/\s+/g, " ");
}

function normalizeRuleId(ruleId: string): string {
  return ruleId
    .trim()
    .toLowerCase()
    .replace(/^(?:eslint-|ai-|sec-|semgrep:|semgrep-|gitleaks:|gitleaks-|osv-|npm-audit-)/, "");
}

function getEffectiveAnalyzer(finding: Finding): string {
  if (finding.analyzer && finding.analyzer.trim().length > 0) {
    return finding.analyzer.trim().toLowerCase();
  }
  const lowerRule = finding.ruleId.toLowerCase();
  if (lowerRule.startsWith("eslint-")) return "eslint";
  if (lowerRule.startsWith("ts-")) return "typescript";
  if (lowerRule.startsWith("gitleaks-")) return "gitleaks";
  if (lowerRule.startsWith("npm-audit-")) return "npm-audit";
  if (lowerRule.startsWith("osv-")) return "osv-scanner";
  if (finding.source === "ai") return "ai";
  return "deterministic";
}

function normalizeCategory(category?: string): string | null {
  if (!category) return null;
  const norm = category.trim().toLowerCase();
  if (!norm) return null;
  if (norm === "quality" || norm === "maintainability" || norm === "style") {
    return "maintainability";
  }
  if (norm === "bug" || norm === "correctness") {
    return "correctness";
  }
  if (norm === "perf" || norm === "performance") {
    return "performance";
  }
  if (norm === "test" || norm === "testing") {
    return "testing";
  }
  return norm;
}

function extractConcepts(finding: Finding): string[] {
  const text = `${finding.ruleId} ${finding.title}`;
  const matched: string[] = [];
  for (const entry of ISSUE_CONCEPTS) {
    if (entry.pattern.test(text)) {
      matched.push(entry.concept);
    }
  }
  return matched;
}

function getLineRange(finding: Finding): { start: number; end: number } {
  const start = finding.startLine ?? finding.line;
  const end = Math.max(start, finding.endLine ?? start);
  return { start, end };
}

function rangesOverlap(
  a: { start: number; end: number },
  b: { start: number; end: number },
  tolerance = 0
): boolean {
  return a.start <= b.end + tolerance && b.start <= a.end + tolerance;
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "from",
  "into",
  "are",
  "was",
  "were",
  "been",
  "have",
  "has",
  "had",
  "not",
  "but",
  "can",
  "may",
  "use",
  "using",
  "code",
  "line",
  "issue",
  "finding",
  "review",
  "possible",
  "potential"
]);

function tokenize(text: string, removeStopWords = false): Set<string> {
  const matches = text.toLowerCase().match(/[a-z0-9_$]{2,}/g) ?? [];
  if (!removeStopWords) {
    return new Set(matches);
  }
  return new Set(matches.filter((token) => !STOP_WORDS.has(token)));
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) {
      intersection += 1;
    }
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function hasContainment(normA: string, normB: string): boolean {
  if (normA.length === 0 || normB.length === 0) return false;
  const shorter = normA.length <= normB.length ? normA : normB;
  const longer = normA.length <= normB.length ? normB : normA;
  return shorter.length >= 4 && longer.includes(shorter);
}

function extractAdvisoryIds(finding: Finding): Set<string> {
  const text = `${finding.ruleId} ${finding.explanation} ${finding.description ?? ""}`;
  const matches =
    text.match(/(?:GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|CVE-\d{4}-\d{4,})/gi) ??
    [];
  return new Set(matches.map((m) => m.toUpperCase()));
}

function isDependencyAnalyzer(analyzer?: string): boolean {
  return analyzer === "npm-audit" || analyzer === "osv-scanner";
}

/**
 * Determine conservatively whether two findings describe the same underlying issue.
 */
export function areDuplicateFindings(a: Finding, b: Finding): boolean {
  // 1. Different files cannot be duplicates.
  const pathA = normalizePath(a.filePath);
  const pathB = normalizePath(b.filePath);
  if (pathA.length > 0 && pathB.length > 0 && pathA !== pathB) {
    return false;
  }

  // Cross-tool dependency vulnerability deduplication (e.g. npm-audit vs osv-scanner).
  if (
    isDependencyAnalyzer(a.analyzer) &&
    isDependencyAnalyzer(b.analyzer) &&
    a.analyzer !== b.analyzer
  ) {
    const pkgA = a.evidence.split("@")[0]?.trim().toLowerCase() ?? "";
    const pkgB = b.evidence.split("@")[0]?.trim().toLowerCase() ?? "";
    if (pkgA.length > 0 && pkgA === pkgB) {
      const advA = extractAdvisoryIds(a);
      const advB = extractAdvisoryIds(b);
      for (const id of advA) {
        if (advB.has(id)) {
          return true;
        }
      }
    }
  }

  // Deterministic findings from the SAME analyzer come from explicit static rules at
  // exact locations; two different ESLint rules or columns on one line are distinct.
  // Cross-tool deterministic findings (e.g. Semgrep vs built-in regex, Gitleaks vs regex,
  // ESLint security vs Semgrep) fall through to conservative concept/range/evidence dedup.
  const analyzerA = getEffectiveAnalyzer(a);
  const analyzerB = getEffectiveAnalyzer(b);
  if (
    a.source === "deterministic" &&
    b.source === "deterministic" &&
    analyzerA === analyzerB
  ) {
    if (a.ruleId === b.ruleId && a.line === b.line && a.column === b.column) {
      return true;
    }
    // Allow cross-plugin ESLint aliases (e.g. react-hooks/rules-of-hooks vs
    // @eslint-react/rules-of-hooks) to fall through to concept + range dedup,
    // while keeping unrelated rules on the same line distinct.
    const nsA = analyzerA === "eslint" ? getEslintPluginNamespace(a.ruleId) : null;
    const nsB = analyzerB === "eslint" ? getEslintPluginNamespace(b.ruleId) : null;
    if (!nsA || !nsB || nsA === nsB) {
      return false;
    }
    const crossConceptsA = extractConcepts(a);
    const crossConceptsB = extractConcepts(b);
    const sharesCrossPluginConcept = crossConceptsA.some((c) =>
      crossConceptsB.includes(c)
    );
    if (!sharesCrossPluginConcept) {
      return false;
    }
    return rangesOverlap(getLineRange(a), getLineRange(b), 0);
  }

  // 2. Guard against merging distinct identifiable issue/security concepts.
  const conceptsA = extractConcepts(a);
  const conceptsB = extractConcepts(b);
  const sharedConcept = conceptsA.some((c) => conceptsB.includes(c));

  if (conceptsA.length > 0 && conceptsB.length > 0 && !sharedConcept) {
    return false;
  }

  // 3. Guard against merging incompatible explicit categories unless concepts match.
  const catA = normalizeCategory(a.category);
  const catB = normalizeCategory(b.category);
  if (catA && catB && catA !== catB && !sharedConcept) {
    return false;
  }

  const rangeA = getLineRange(a);
  const rangeB = getLineRange(b);

  const evA = normalizeEvidence(a.evidence);
  const evB = normalizeEvidence(b.evidence);
  const exactEvidence = evA.length > 0 && evA === evB;
  const containedEvidence = hasContainment(evA, evB);
  const evTokensA = tokenize(evA);
  const evTokensB = tokenize(evB);
  const evidenceJaccard = jaccardSimilarity(evTokensA, evTokensB);

  const sameExactRule =
    a.ruleId.trim().toLowerCase() === b.ruleId.trim().toLowerCase() ||
    normalizeRuleId(a.ruleId) === normalizeRuleId(b.ruleId);

  // Rule A: Same rule or canonical issue concept on overlapping (or adjacent 1-line) range.
  if (sameExactRule || sharedConcept) {
    if (rangesOverlap(rangeA, rangeB, 0)) {
      return true;
    }
    if (
      rangesOverlap(rangeA, rangeB, 1) &&
      (exactEvidence || containedEvidence || evidenceJaccard >= 0.5)
    ) {
      return true;
    }
    return false;
  }

  // Rule B: Overlapping lines with exact or contained evidence AND meaningful issue alignment.
  if (!rangesOverlap(rangeA, rangeB, 0)) {
    return false;
  }

  const descSim = jaccardSimilarity(
    tokenize(`${a.title} ${a.description ?? a.explanation}`, true),
    tokenize(`${b.title} ${b.description ?? b.explanation}`, true)
  );

  if (exactEvidence && descSim >= 0.15) {
    return true;
  }

  if (
    containedEvidence &&
    (evidenceJaccard >= 0.4 || exactEvidence) &&
    descSim >= 0.15
  ) {
    return true;
  }

  // Rule C: Strong evidence token overlap + strong description overlap in overlapping lines.
  if (evidenceJaccard >= 0.75 && descSim >= 0.4) {
    return true;
  }

  return false;
}

function getEslintPluginNamespace(ruleId: string): string | null {
  const lower = ruleId.trim().toLowerCase();
  if (!lower.startsWith("eslint-")) return null;
  const rest = lower.slice("eslint-".length);
  const slashIdx = rest.indexOf("/");
  return slashIdx === -1 ? "core" : rest.slice(0, slashIdx);
}

const CANONICAL_ESLINT_RULE_PRIORITY: Record<string, number> = {
  "eslint-react-hooks/rules-of-hooks": 2,
  "eslint-@eslint-react/rules-of-hooks": 1
};

function getDeterministicToolPriority(finding: Finding): number {
  const analyzer = getEffectiveAnalyzer(finding);
  if (analyzer === "gitleaks") return 4;
  if (analyzer === "semgrep") return 3;
  if (finding.ruleId.toUpperCase().startsWith("SEC-")) return 2;
  if (analyzer === "typescript" || analyzer === "osv-scanner" || analyzer === "npm-audit") {
    return 2;
  }
  if (analyzer === "eslint") return 1;
  return 0;
}

function choosePrimary(a: Finding, b: Finding): {
  primary: Finding;
  secondary: Finding;
} {
  if (a.source !== b.source) {
    return a.source === "deterministic"
      ? { primary: a, secondary: b }
      : { primary: b, secondary: a };
  }

  if (a.source === "deterministic" && b.source === "deterministic") {
    const toolDiff =
      getDeterministicToolPriority(a) - getDeterministicToolPriority(b);
    if (toolDiff !== 0) {
      return toolDiff > 0
        ? { primary: a, secondary: b }
        : { primary: b, secondary: a };
    }
  }

  const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
  if (sevDiff !== 0) {
    return sevDiff > 0
      ? { primary: a, secondary: b }
      : { primary: b, secondary: a };
  }

  const confA =
    typeof a.confidence === "number" && Number.isFinite(a.confidence)
      ? a.confidence
      : -1;
  const confB =
    typeof b.confidence === "number" && Number.isFinite(b.confidence)
      ? b.confidence
      : -1;
  if (confA !== confB) {
    return confA > confB
      ? { primary: a, secondary: b }
      : { primary: b, secondary: a };
  }

  const rulePriA =
    CANONICAL_ESLINT_RULE_PRIORITY[a.ruleId.trim().toLowerCase()] ?? 0;
  const rulePriB =
    CANONICAL_ESLINT_RULE_PRIORITY[b.ruleId.trim().toLowerCase()] ?? 0;
  if (rulePriA !== rulePriB) {
    return rulePriA > rulePriB
      ? { primary: a, secondary: b }
      : { primary: b, secondary: a };
  }

  return { primary: a, secondary: b };
}

/**
 * Merge a duplicate finding into the winning finding while preserving useful metadata
 * without mutating either input.
 */
function mergeFindingPair(a: Finding, b: Finding): Finding {
  const { primary, secondary } = choosePrimary(a, b);
  const merged: Finding = { ...primary };

  if (!merged.filePath && secondary.filePath) merged.filePath = secondary.filePath;
  if (!merged.repositoryId && secondary.repositoryId)
    merged.repositoryId = secondary.repositoryId;
  if (merged.pullRequestId === undefined && secondary.pullRequestId !== undefined)
    merged.pullRequestId = secondary.pullRequestId;
  if (merged.startLine === undefined && secondary.startLine !== undefined)
    merged.startLine = secondary.startLine;
  if (merged.endLine === undefined && secondary.endLine !== undefined)
    merged.endLine = secondary.endLine;
  if (merged.startColumn === undefined && secondary.startColumn !== undefined)
    merged.startColumn = secondary.startColumn;
  if (merged.endColumn === undefined && secondary.endColumn !== undefined)
    merged.endColumn = secondary.endColumn;
  if (!merged.category && secondary.category) merged.category = secondary.category;
  if (!merged.blastRadius && secondary.blastRadius)
    merged.blastRadius = secondary.blastRadius;
  if (!merged.description && secondary.description)
    merged.description = secondary.description;
  if (!merged.suggestedFix && secondary.suggestedFix)
    merged.suggestedFix = secondary.suggestedFix;
  if (!merged.suggestedReplacement && secondary.suggestedReplacement)
    merged.suggestedReplacement = secondary.suggestedReplacement;
  if (!merged.analyzer && secondary.analyzer)
    merged.analyzer = secondary.analyzer;
  if (!merged.model && secondary.model) merged.model = secondary.model;
  if (!merged.promptVersion && secondary.promptVersion)
    merged.promptVersion = secondary.promptVersion;
  if (!merged.feedbackState && secondary.feedbackState)
    merged.feedbackState = secondary.feedbackState;
  if (!merged.verificationStatus && secondary.verificationStatus)
    merged.verificationStatus = secondary.verificationStatus;
  if (!merged.metadata && secondary.metadata) merged.metadata = secondary.metadata;

  return merged;
}

/**
 * Conservatively deduplicate a list of findings, preferring deterministic evidence
 * and preserving useful metadata from merged findings.
 */
export function deduplicateAllFindings(
  findings: readonly Finding[]
): DeduplicationResult {
  const result: Finding[] = [];
  let duplicatesRemoved = 0;

  for (const candidate of findings) {
    const existingIndex = result.findIndex((existing) =>
      areDuplicateFindings(existing, candidate)
    );

    if (existingIndex === -1) {
      result.push({ ...candidate });
    } else {
      result[existingIndex] = mergeFindingPair(result[existingIndex]!, candidate);
      duplicatesRemoved += 1;
    }
  }

  return {
    findings: result,
    duplicatesRemoved
  };
}

/**
 * Merge deterministic and AI findings with conservative deduplication.
 * Deterministic findings take precedence while preserving non-conflicting metadata.
 */
export function mergeAndDeduplicateFindings(
  deterministic: readonly Finding[],
  aiFindings: readonly Finding[]
): MergeDeduplicationResult {
  const detDeduped = deduplicateAllFindings(deterministic);
  const combined = [...detDeduped.findings];
  let aiAddedCount = 0;
  let aiDuplicates = 0;

  for (const ai of aiFindings) {
    const existingIndex = combined.findIndex((existing) =>
      areDuplicateFindings(existing, ai)
    );

    if (existingIndex === -1) {
      combined.push({ ...ai });
      aiAddedCount += 1;
    } else {
      combined[existingIndex] = mergeFindingPair(combined[existingIndex]!, ai);
      aiDuplicates += 1;
    }
  }

  return {
    findings: combined,
    aiAddedCount,
    duplicatesRemoved: detDeduped.duplicatesRemoved + aiDuplicates
  };
}

/**
 * Backward-compatible helper returning only AI findings that do not duplicate
 * deterministic findings.
 */
export function deduplicateFindings(
  deterministic: readonly Finding[],
  aiFindings: readonly Finding[]
): Finding[] {
  const kept: Finding[] = [];
  for (const ai of aiFindings) {
    const dupDet = deterministic.some((det) => areDuplicateFindings(det, ai));
    const dupKept = kept.some((existing) => areDuplicateFindings(existing, ai));
    if (!dupDet && !dupKept) {
      kept.push(ai);
    }
  }
  return kept;
}
