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

interface EvidenceMatch {
  index: number;
  actualLine: number;
  actualColumn: number;
}

function hasOverlappingMatches(
  matches: readonly EvidenceMatch[],
  evidenceLength: number
): boolean {
  for (let i = 1; i < matches.length; i++) {
    if (matches[i]!.index < matches[i - 1]!.index + evidenceLength) {
      return true;
    }
  }
  return false;
}

function buildValidatedFinding(
  finding: Finding,
  match: EvidenceMatch,
  normalizedEvidence: string
): Finding {
  const evidenceLines = normalizedEvidence.split("\n");
  const endLine = match.actualLine + Math.max(0, evidenceLines.length - 1);
  return {
    ...finding,
    line: match.actualLine,
    column: match.actualColumn,
    startLine: match.actualLine,
    endLine,
    startColumn: match.actualColumn
  };
}

/**
 * Validate AI-generated findings against the submitted source code.
 *
 * - Normalizes CRLF/LF line endings so multiline evidence matches across platforms.
 * - Zero occurrences -> `rejected`.
 * - Unique occurrence -> `accepted` with exact line/column/startLine/endLine/startColumn.
 * - Multiple occurrences -> disambiguated only when AI-reported line (and column for
 *   non-overlapping same-line matches) uniquely identifies one occurrence; otherwise `ambiguous`.
 */
export function validateAiEvidence(
  findings: Finding[],
  sourceCode: string
): EvidenceValidationResult {
  const normalizedSource = sourceCode.replace(/\r\n/g, "\n");

  const accepted: Finding[] = [];
  const ambiguous: { finding: Finding; reason: string }[] = [];
  const rejected: { finding: Finding; reason: string }[] = [];

  const computeLocation = (idx: number): EvidenceMatch => {
    const before = normalizedSource.slice(0, idx);
    const actualLine = before.split("\n").length; // 1-based
    const lastNewline = before.lastIndexOf("\n");
    const actualColumn = idx - (lastNewline + 1) + 1; // 1-based UTF-16 code-unit column
    return { index: idx, actualLine, actualColumn };
  };

  for (const f of findings) {
    // Process only AI-generated findings; deterministic findings are handled elsewhere
    if (f.source !== "ai") continue;

    // Guard against empty / whitespace-only evidence
    if (!f.evidence || f.evidence.trim().length === 0) {
      rejected.push({ finding: f, reason: "Evidence is empty or whitespace‑only" });
      continue;
    }

    const normalizedEvidence = f.evidence.replace(/\r\n/g, "\n");

    // Find all (including overlapping) occurrences of the normalized evidence
    const occurrences: EvidenceMatch[] = [];
    let searchFrom = 0;
    while (true) {
      const idx = normalizedSource.indexOf(normalizedEvidence, searchFrom);
      if (idx === -1) break;
      occurrences.push(computeLocation(idx));
      searchFrom = idx + 1;
    }

    if (occurrences.length === 0) {
      rejected.push({ finding: f, reason: "Evidence not found in source code" });
      continue;
    }

    if (occurrences.length === 1) {
      accepted.push(
        buildValidatedFinding(f, occurrences[0]!, normalizedEvidence)
      );
      continue;
    }

    // Repeated evidence: disambiguate using AI-reported line (and column on same line)
    const lineMatches = occurrences.filter((m) => m.actualLine === f.line);
    if (lineMatches.length === 1) {
      accepted.push(
        buildValidatedFinding(f, lineMatches[0]!, normalizedEvidence)
      );
      continue;
    }

    if (
      lineMatches.length > 1 &&
      !hasOverlappingMatches(lineMatches, normalizedEvidence.length)
    ) {
      const colMatches = lineMatches.filter(
        (m) => m.actualColumn === f.column
      );
      if (colMatches.length === 1) {
        accepted.push(
          buildValidatedFinding(f, colMatches[0]!, normalizedEvidence)
        );
        continue;
      }
    }

    ambiguous.push({
      finding: f,
      reason:
        "Evidence appears in multiple locations; unable to determine a unique line/column"
    });
  }

  return { accepted, ambiguous, rejected };
}
