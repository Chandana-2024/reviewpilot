// Import the existing Finding type
import type { Finding } from "@review-bot/review-engine";

/**
 * Result of evidence validation.
 *
 * - `accepted` – findings whose evidence was found exactly once (or appears
 *   multiple times but not as whole‑line duplicates) and for which the line/column
 *   have been corrected (if needed).
 * - `ambiguous` – findings whose evidence appears **as whole lines** in more than
 *   one location. The caller can surface the provided `reason`.
 * - `rejected` – findings that could not be validated (evidence missing, empty,
 *   whitespace‑only, or not found at all).
 */
export interface EvidenceValidationResult {
  /** Findings that passed validation (unique evidence location). */
  accepted: Finding[];
  /** Findings whose evidence appears as whole‑line duplicates. */
  ambiguous: { finding: Finding; reason: string }[];
  /** Findings that could not be validated (evidence missing, empty, or not found). */
  rejected: { finding: Finding; reason: string }[];
}

/**
 * Validate AI‑generated findings against the submitted source code.
 *
 * The function now:
 *   1. Removes the early line‑range rejection – the AI may mis‑report line numbers.
 *   2. Searches for **all** occurrences (including overlapping) of the evidence.
 *   3. Zero occurrences → `rejected`.
 *   4. Exactly one occurrence → `accepted` (line/column corrected).
 *   5. Multiple occurrences → `ambiguous`.
 */
export function validateAiEvidence(
  findings: Finding[],
  sourceCode: string
): EvidenceValidationResult {
  const lines = sourceCode.split(/\r?\n/);
  const maxLine = lines.length; // retained for potential future use

  const accepted: Finding[] = [];
  const ambiguous: { finding: Finding; reason: string }[] = [];
  const rejected: { finding: Finding; reason: string }[] = [];

  for (const f of findings) {
    // Process only AI‑generated findings; deterministic findings are handled elsewhere
    if (f.source !== "ai") continue;

    // Guard against empty / whitespace‑only evidence
    if (!f.evidence || f.evidence.trim().length === 0) {
      rejected.push({ finding: f, reason: "Evidence is empty or whitespace‑only" });
      continue;
    }

    // Find **all** (including overlapping) occurrences of the evidence
    const occurrences: number[] = [];
    let searchFrom = 0;
    while (true) {
      const idx = sourceCode.indexOf(f.evidence, searchFrom);
      if (idx === -1) break;
      occurrences.push(idx);
      // Advance by 1 to allow overlapping matches
      searchFrom = idx + 1;
    }

    if (occurrences.length === 0) {
      rejected.push({ finding: f, reason: "Evidence not found in source code" });
      continue;
    }

    // Compute line/column using UTF‑16 code‑unit indexing (original behaviour)
    const computeLocation = (idx: number) => {
      const before = sourceCode.slice(0, idx);
      const actualLine = before.split(/\r?\n/).length; // 1‑based
      const lastNewline = before.lastIndexOf("\n");
      const actualColumn = idx - (lastNewline + 1) + 1; // 1‑based column based on UTF‑16 code units
      return { actualLine, actualColumn };
    };

    if (occurrences.length === 1) {
      const { actualLine, actualColumn } = computeLocation(occurrences[0]!);
      const evidenceLines = f.evidence.split(/\r?\n/);
      const endLine = actualLine + Math.max(0, evidenceLines.length - 1);
      const corrected: Finding = {
        ...f,
        line: actualLine,
        column: actualColumn,
        startLine: actualLine,
        endLine,
        startColumn: actualColumn
      };
      accepted.push(corrected);
      continue;
    }

    // Multiple occurrences – treat as ambiguous
    ambiguous.push({ finding: f, reason: "Evidence appears in multiple locations; unable to determine a unique line/column" });
  }

  return { accepted, ambiguous, rejected };
}
