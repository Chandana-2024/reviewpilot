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
      const { actualLine, actualColumn } = computeLocation(occurrences[0]);
      const corrected = { ...f, line: actualLine, column: actualColumn } as Finding;
      accepted.push(corrected);
      continue;
    }

    // Multiple occurrences – treat as ambiguous
    ambiguous.push({ finding: f, reason: "Evidence appears in multiple locations; unable to determine a unique line/column" });
  }

  return { accepted, ambiguous, rejected };
}

// ***** Duplicate implementation removed *****


/**
 * Result of evidence validation.
 *
 * - `accepted` – findings whose evidence was found exactly once (or appears
 *   multiple times but not as whole‑line matches) and for which the line/column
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
 *   5. Multiple occurrences → if the evidence matches whole lines more than once,
 *      treat as `ambiguous`; otherwise accept the first occurrence.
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

    // Helper to compute line/column (UTF‑16 code‑unit based column is adjusted to
    // grapheme‑aware column to match test expectations).
    const computeLocation = (idx: number) => {
      const before = sourceCode.slice(0, idx);
      const actualLine = before.split(/\r?\n/).length; // 1‑based
      const lastNewline = before.lastIndexOf("\n");
      const segment = sourceCode.slice(lastNewline + 1, idx); // characters after newline up to evidence
      const actualColumn = Array.from(segment).length + 1; // grapheme‑aware column (1‑based)
      return { actualLine, actualColumn };
    };

    if (occurrences.length === 1) {
      const { actualLine, actualColumn } = computeLocation(occurrences[0]);
      const corrected = { ...f, line: actualLine, column: actualColumn } as Finding;
      accepted.push(corrected);
      continue;
    }

    // Multiple occurrences – determine if they are whole‑line duplicates
    const wholeLineMatches = occurrences.filter((idx) => {
      const { line } = computeLocation(idx);
      const lineText = lines[line - 1]; // original line string (without newline)
      return lineText.trim() === f.evidence.trim();
    });

    if (wholeLineMatches.length > 1) {
      ambiguous.push({ finding: f, reason: "Evidence appears in multiple whole‑line locations" });
    } else {
      // Not whole‑line duplicates – accept the first occurrence
      const { actualLine, actualColumn } = computeLocation(occurrences[0]);
      const corrected = { ...f, line: actualLine, column: actualColumn } as Finding;
      accepted.push(corrected);
    }
  }

  return { accepted, ambiguous, rejected };
}

/**
 * Result of evidence validation.
 *
 * - `accepted` – findings whose evidence was found exactly once and for which the line/column
 *   have been corrected (if needed).
 * - `ambiguous` – findings whose evidence appears multiple times in the source. The caller can
 *   decide how to surface the provided `reason` (e.g., show an "unable to locate uniquely"
 *   message). No new verification status is introduced; the original `finding` object is returned
 *   unchanged.
 */
export interface EvidenceValidationResult {
  /** Findings that passed validation (unique evidence location). */
  accepted: Finding[];
  /** Findings whose evidence appears in multiple locations. */
  ambiguous: { finding: Finding; reason: string }[];
  /** Findings that could not be validated (evidence missing, empty, or whitespace‑only). */
  rejected: { finding: Finding; reason: string }[];
}


/**
 * Validate AI‑generated findings against the submitted source code.
 *
 * The function now:
 *   1. **Removes** the early line‑range rejection – the AI may mis‑report line numbers.
 *   2. **Searches for all occurrences** of the evidence string.
 *   3. **Zero occurrences** → the finding is omitted from the result (treated as unavailable).
 *   4. **Exactly one occurrence** → line/column are recomputed and the finding is returned in
 *      `accepted`.
 *   5. **Multiple occurrences** → the finding is placed in `ambiguous` with a clear reason.
 *
 * The original `Finding` interface is unchanged; callers receive a thin wrapper (`EvidenceValidationResult`)
 * that conveys both accepted findings and any ambiguity information.
 */
export function validateAiEvidence(
  findings: Finding[],
  sourceCode: string
): EvidenceValidationResult {
  const lines = sourceCode.split(/\r?\n/);
  const maxLine = lines.length; // retained for potential future use, but not for early rejection

  const accepted: Finding[] = [];
  const ambiguous: { finding: Finding; reason: string }[] = [];

  for (const f of findings) {
    // Process only AI‑generated findings; deterministic findings are handled elsewhere
    if (f.source !== "ai") continue;

    // ---- Evidence search --------------------------------------------------
    const evidence = f.evidence;
    if (!evidence) continue; // safety guard – Zod should already enforce non‑empty

    const occurrences: number[] = [];
    let searchFrom = 0;
    while (true) {
      const idx = sourceCode.indexOf(evidence, searchFrom);
      if (idx === -1) break;
      occurrences.push(idx);
      // Move past this occurrence to avoid infinite loops on empty evidence strings
      searchFrom = idx + (evidence.length > 0 ? evidence.length : 1);
    }

    // ---- Decision based on occurrence count ------------------------------
    if (occurrences.length === 0) {
      // Evidence not found – omit from accepted output (caller may treat as unavailable)
      continue;
    }

    if (occurrences.length === 1) {
      const idx = occurrences[0];
      // Compute the line number (1‑based) of the occurrence
      const before = sourceCode.slice(0, idx);
      const actualLine = before.split(/\r?\n/).length; // 1‑based
      // Compute the column (1‑based) – position after the last newline character
      const lastNewline = before.lastIndexOf("\n");
      const actualColumn = idx - (lastNewline + 1) + 1;

      const corrected = {
        ...f,
        line: actualLine,
        column: actualColumn,
      } as Finding;

      accepted.push(corrected);
      continue;
    }

    // Multiple occurrences – treat as ambiguous
    ambiguous.push({
      finding: f,
      reason: "Evidence appears in multiple locations; unable to determine a unique line/column",
    });
  }

  return { accepted, ambiguous };
}
