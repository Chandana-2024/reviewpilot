import type { Finding } from "@review-bot/review-engine";

/**
 * Conservative deduplication of AI findings against deterministic findings.
 *
 * Two findings are considered duplicates when they:
 *   • Occur on the same source line,
 *   • Have identical (trimmed) evidence snippets,
 *   • (Optionally) have overlapping columns – we ignore column differences to be safe.
 *
 * The function does **not** rely on ruleId equality because the two reviewers use
 * different rule identifiers for the same underlying issue. It also avoids merging
 * distinct issues that just share a line number by requiring the evidence to match
 * exactly.
 */
export function deduplicateFindings(
  deterministic: Finding[],
  aiFindings: Finding[]
): Finding[] {
  const detKeys = new Set(
    deterministic.map((f) => `${f.line}|${f.evidence.trim()}`)
  );
  return aiFindings.filter((ai) => {
    const key = `${ai.line}|${ai.evidence.trim()}`;
    return !detKeys.has(key);
  });
}
