import type { Finding } from "../types.js";
import type { ChangedFile } from "./types.js";

export type ReviewMode = "changed-lines" | "full-file" | "hybrid";

export interface ChangedLineMappingResult {
  /** Findings eligible for the active reviewMode (annotated with diffScope/preExisting/inlineCommentLine). */
  findings: Finding[];
  /** Findings outside the active reviewMode (e.g., pre-existing unchanged-line issues in changed-lines mode). */
  excludedPreExisting: Finding[];
  /** Count of findings placed on added lines. */
  addedLineFindingCount: number;
  /** Count of findings on unchanged/context lines. */
  unchangedLineFindingCount: number;
}

function getHunkNewLinesSet(changedFile: ChangedFile): Set<number> {
  const set = new Set<number>();
  for (const hunk of changedFile.hunks) {
    for (const line of hunk.lines) {
      if (line.newLineNumber !== null) {
        set.add(line.newLineNumber);
      }
    }
  }
  return set;
}

/**
 * Map findings on a changed file to new-file line numbers and apply the configured review mode.
 *
 * - Never places inline comments on deleted lines (deleted lines have no new-file line number).
 * - Multi-line vulnerabilities spanning unchanged supporting context and at least one added line
 *   are preserved and anchored to an added line via `inlineCommentLine`.
 * - Unchanged-line issues are marked `preExisting: true` so the review never claims an old issue
 *   was introduced by the current PR.
 */
export function mapFindingsToChangedLines(
  findings: readonly Finding[],
  changedFile: ChangedFile,
  reviewMode: ReviewMode = "changed-lines"
): ChangedLineMappingResult {
  if (changedFile.changeType === "deleted") {
    return {
      findings: [],
      excludedPreExisting: [],
      addedLineFindingCount: 0,
      unchangedLineFindingCount: 0
    };
  }

  const addedSet = new Set(changedFile.addedLines);
  const hunkNewSet = getHunkNewLinesSet(changedFile);

  const included: Finding[] = [];
  const excludedPreExisting: Finding[] = [];
  let addedLineFindingCount = 0;
  let unchangedLineFindingCount = 0;

  for (const finding of findings) {
    const startLine = Math.max(1, finding.startLine ?? finding.line);
    const endLine = Math.max(startLine, finding.endLine ?? startLine);

    const addedInSpan: number[] = [];
    let intersectsHunk = false;

    for (let ln = startLine; ln <= endLine; ln++) {
      if (addedSet.has(ln)) {
        addedInSpan.push(ln);
      }
      if (hunkNewSet.has(ln)) {
        intersectsHunk = true;
      }
    }

    const hasAddedLine = addedInSpan.length > 0;

    if (hasAddedLine) {
      addedLineFindingCount += 1;
      const primaryAdded = addedSet.has(finding.line)
        ? finding.line
        : addedInSpan[0]!;
      const allLinesAdded = addedInSpan.length === endLine - startLine + 1;

      const annotated: Finding = {
        ...finding,
        filePath: finding.filePath ?? changedFile.path,
        diffScope: allLinesAdded || addedSet.has(finding.line) ? "added" : "context",
        preExisting: false,
        inlineCommentLine: primaryAdded
      };

      included.push(annotated);
      continue;
    }

    unchangedLineFindingCount += 1;
    const preExistingFinding: Finding = {
      ...finding,
      filePath: finding.filePath ?? changedFile.path,
      diffScope: intersectsHunk ? "context" : "unchanged",
      preExisting: true
    };

    if (reviewMode === "full-file") {
      included.push(preExistingFinding);
    } else if (reviewMode === "hybrid" && intersectsHunk) {
      included.push(preExistingFinding);
    } else {
      excludedPreExisting.push(preExistingFinding);
    }
  }

  return {
    findings: included,
    excludedPreExisting,
    addedLineFindingCount,
    unchangedLineFindingCount
  };
}
