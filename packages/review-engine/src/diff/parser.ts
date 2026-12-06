import {
  DiffParseError,
  type ChangedFile,
  type DiffHunk,
  type DiffLine,
  type FileChangeType,
  type PullRequestDiff
} from "./types.js";

const DIFF_GIT_HEADER = /^diff --git (.+)$/;
const HUNK_HEADER_REGEX =
  /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s?(.*))?$/;
const BINARY_FILES_REGEX = /^Binary files (.+) and (.+) differ$/;

function stripDiffPrefix(rawPath: string): string {
  let cleaned = rawPath.trim();

  // Remove optional surrounding quotes for paths with spaces/escapes.
  if (
    cleaned.length >= 2 &&
    cleaned.startsWith('"') &&
    cleaned.endsWith('"')
  ) {
    cleaned = cleaned
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }

  // Strip trailing tab timestamp if present in non-git unified diffs.
  const tabIdx = cleaned.indexOf("\t");
  if (tabIdx !== -1) {
    cleaned = cleaned.slice(0, tabIdx).trim();
  }

  if (cleaned === "/dev/null") {
    return "/dev/null";
  }

  if (cleaned.startsWith("a/") || cleaned.startsWith("b/")) {
    return cleaned.slice(2);
  }

  return cleaned;
}

function parseGitHeaderPaths(rest: string): {
  oldPath: string;
  newPath: string;
} {
  const trimmed = rest.trim();

  // Handle quoted paths: "a/foo bar" "b/foo bar"
  if (trimmed.startsWith('"')) {
    const match = /^"((?:[^"\\]|\\.)+)"\s+"((?:[^"\\]|\\.)+)"$/.exec(trimmed);
    if (match) {
      return {
        oldPath: stripDiffPrefix(`"${match[1]!}"`),
        newPath: stripDiffPrefix(`"${match[2]!}"`)
      };
    }
  }

  const bMarker = trimmed.indexOf(" b/");
  if (trimmed.startsWith("a/") && bMarker !== -1) {
    return {
      oldPath: stripDiffPrefix(trimmed.slice(0, bMarker)),
      newPath: stripDiffPrefix(trimmed.slice(bMarker + 1))
    };
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length >= 2) {
    return {
      oldPath: stripDiffPrefix(parts[0]!),
      newPath: stripDiffPrefix(parts.slice(1).join(" "))
    };
  }

  throw new DiffParseError(`Malformed diff --git header: ${rest}`);
}

interface MutableFileState {
  oldPath: string | null;
  newPath: string | null;
  changeType: FileChangeType;
  explicitNewFile: boolean;
  explicitDeletedFile: boolean;
  explicitRename: boolean;
  isBinary: boolean;
  hunks: DiffHunk[];
  rawHeader: string[];
}

function createFileState(
  oldPath: string | null = null,
  newPath: string | null = null
): MutableFileState {
  return {
    oldPath,
    newPath,
    changeType: "modified",
    explicitNewFile: false,
    explicitDeletedFile: false,
    explicitRename: false,
    isBinary: false,
    hunks: [],
    rawHeader: []
  };
}

function finalizeFileState(state: MutableFileState): ChangedFile {
  let changeType: FileChangeType = state.changeType;

  if (state.explicitNewFile || state.oldPath === "/dev/null") {
    changeType = "added";
  } else if (state.explicitDeletedFile || state.newPath === "/dev/null") {
    changeType = "deleted";
  } else if (
    state.explicitRename ||
    (state.oldPath !== null &&
      state.newPath !== null &&
      state.oldPath !== state.newPath)
  ) {
    changeType = "renamed";
  } else {
    changeType = "modified";
  }

  const normalizedOldPath =
    state.oldPath === "/dev/null" ? null : state.oldPath;
  const normalizedNewPath =
    state.newPath === "/dev/null" ? null : state.newPath;

  const primaryPath = normalizedNewPath ?? normalizedOldPath ?? "";
  if (!primaryPath) {
    throw new DiffParseError("Diff file entry is missing a valid file path");
  }

  const addedLines: number[] = [];
  const deletedLines: number[] = [];

  for (const hunk of state.hunks) {
    for (const line of hunk.lines) {
      if (line.type === "add" && line.newLineNumber !== null) {
        addedLines.push(line.newLineNumber);
      } else if (line.type === "delete" && line.oldLineNumber !== null) {
        deletedLines.push(line.oldLineNumber);
      }
    }
  }

  const isEmpty = !state.isBinary && state.hunks.length === 0;

  return {
    oldPath: normalizedOldPath,
    newPath: normalizedNewPath,
    path: primaryPath,
    changeType,
    isBinary: state.isBinary,
    isEmpty,
    hunks: state.hunks,
    addedLines,
    deletedLines,
    rawHeader: state.rawHeader
  };
}

/**
 * Parse a unified Git diff into structured file, hunk, and line records.
 * Throws `DiffParseError` for malformed diff inputs.
 */
export function parseUnifiedDiff(rawDiff: string): PullRequestDiff {
  if (typeof rawDiff !== "string") {
    throw new DiffParseError("Diff input must be a string");
  }

  if (rawDiff.trim().length === 0) {
    return {
      files: [],
      rawDiff,
      stats: {
        filesChanged: 0,
        additions: 0,
        deletions: 0
      }
    };
  }

  const rawLines = rawDiff.replace(/\r\n/g, "\n").split("\n");
  // Drop single trailing empty split if the input ended with a newline.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const files: ChangedFile[] = [];
  let currentFile: MutableFileState | null = null;
  let currentHunk: {
    hunk: DiffHunk;
    oldLineCursor: number;
    newLineCursor: number;
    oldSeen: number;
    newSeen: number;
  } | null = null;

  let insideGitBinaryPatch = false;

  const closeCurrentHunk = (lineNumber: number) => {
    if (!currentHunk || !currentFile) {
      return;
    }

    if (
      currentHunk.oldSeen !== currentHunk.hunk.oldCount ||
      currentHunk.newSeen !== currentHunk.hunk.newCount
    ) {
      throw new DiffParseError(
        `Hunk line count mismatch: expected -${currentHunk.hunk.oldCount} +${currentHunk.hunk.newCount}, got -${currentHunk.oldSeen} +${currentHunk.newSeen}`,
        lineNumber
      );
    }

    currentFile.hunks.push(currentHunk.hunk);
    currentHunk = null;
  };

  const closeCurrentFile = (lineNumber: number) => {
    closeCurrentHunk(lineNumber);
    if (currentFile) {
      files.push(finalizeFileState(currentFile));
      currentFile = null;
    }
    insideGitBinaryPatch = false;
  };

  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx]!;
    const lineNumber = idx + 1;

    // 1. New `diff --git` section always starts a new file (unless inside a hunk that isn't finished, which closeCurrentFile checks).
    const gitHeaderMatch = DIFF_GIT_HEADER.exec(line);
    if (gitHeaderMatch) {
      closeCurrentFile(lineNumber);
      const { oldPath, newPath } = parseGitHeaderPaths(gitHeaderMatch[1]!);
      currentFile = createFileState(oldPath, newPath);
      currentFile.rawHeader.push(line);
      continue;
    }

    // 2. If currently inside a hunk and more lines are expected:
    if (currentHunk) {
      const stillNeedsLines =
        currentHunk.oldSeen < currentHunk.hunk.oldCount ||
        currentHunk.newSeen < currentHunk.hunk.newCount;

      if (line.startsWith("\\ No newline at end of file")) {
        continue;
      }

      if (stillNeedsLines) {
        if (line.startsWith("+")) {
          const diffLine: DiffLine = {
            type: "add",
            content: line.slice(1),
            oldLineNumber: null,
            newLineNumber: currentHunk.newLineCursor
          };
          currentHunk.newLineCursor += 1;
          currentHunk.newSeen += 1;
          currentHunk.hunk.lines.push(diffLine);
          continue;
        }

        if (line.startsWith("-")) {
          const diffLine: DiffLine = {
            type: "delete",
            content: line.slice(1),
            oldLineNumber: currentHunk.oldLineCursor,
            newLineNumber: null
          };
          currentHunk.oldLineCursor += 1;
          currentHunk.oldSeen += 1;
          currentHunk.hunk.lines.push(diffLine);
          continue;
        }

        if (line.startsWith(" ") || line === "") {
          // Treat bare empty line inside an incomplete hunk as an empty context line
          // (some editors/tools strip trailing whitespace on blank context lines).
          const diffLine: DiffLine = {
            type: "context",
            content: line === "" ? "" : line.slice(1),
            oldLineNumber: currentHunk.oldLineCursor,
            newLineNumber: currentHunk.newLineCursor
          };
          currentHunk.oldLineCursor += 1;
          currentHunk.newLineCursor += 1;
          currentHunk.oldSeen += 1;
          currentHunk.newSeen += 1;
          currentHunk.hunk.lines.push(diffLine);
          continue;
        }

        throw new DiffParseError(
          `Unexpected line inside diff hunk: "${line.slice(0, 60)}"`,
          lineNumber
        );
      }

      // Hunk already reached declared oldCount/newCount.
      closeCurrentHunk(lineNumber);
    }

    // 3. Plain unified diff starting with `--- ` without `diff --git`
    if (line.startsWith("--- ")) {
      const parsedOld = stripDiffPrefix(line.slice(4));
      if (!currentFile || currentFile.hunks.length > 0) {
        closeCurrentFile(lineNumber);
        currentFile = createFileState(parsedOld, null);
      } else {
        currentFile.oldPath = parsedOld;
      }
      currentFile.rawHeader.push(line);
      continue;
    }

    if (line.startsWith("+++ ")) {
      if (!currentFile) {
        throw new DiffParseError(
          "Encountered '+++ ' header without preceding '--- ' or 'diff --git'",
          lineNumber
        );
      }
      currentFile.newPath = stripDiffPrefix(line.slice(4));
      currentFile.rawHeader.push(line);
      continue;
    }

    // 4. Hunk header `@@ ... @@`
    if (line.startsWith("@@")) {
      if (!currentFile) {
        throw new DiffParseError(
          "Encountered diff hunk header outside of a file section",
          lineNumber
        );
      }

      const match = HUNK_HEADER_REGEX.exec(line);
      if (!match) {
        throw new DiffParseError(
          `Malformed diff hunk header: "${line}"`,
          lineNumber
        );
      }

      const oldStart = Number(match[1]);
      const oldCount = match[2] !== undefined ? Number(match[2]) : 1;
      const newStart = Number(match[3]);
      const newCount = match[4] !== undefined ? Number(match[4]) : 1;
      const sectionHeading = match[5]?.trim() || undefined;

      currentHunk = {
        hunk: {
          oldStart,
          oldCount,
          newStart,
          newCount,
          header: line,
          ...(sectionHeading ? { sectionHeading } : {}),
          lines: []
        },
        oldLineCursor: oldStart,
        newLineCursor: newStart,
        oldSeen: 0,
        newSeen: 0
      };
      continue;
    }

    // 5. Git extended file headers
    if (currentFile) {
      if (line.startsWith("new file mode ")) {
        currentFile.explicitNewFile = true;
        currentFile.rawHeader.push(line);
        continue;
      }
      if (line.startsWith("deleted file mode ")) {
        currentFile.explicitDeletedFile = true;
        currentFile.rawHeader.push(line);
        continue;
      }
      if (line.startsWith("rename from ")) {
        currentFile.explicitRename = true;
        currentFile.oldPath = stripDiffPrefix(line.slice("rename from ".length));
        currentFile.rawHeader.push(line);
        continue;
      }
      if (line.startsWith("rename to ")) {
        currentFile.explicitRename = true;
        currentFile.newPath = stripDiffPrefix(line.slice("rename to ".length));
        currentFile.rawHeader.push(line);
        continue;
      }
      if (
        line.startsWith("old mode ") ||
        line.startsWith("new mode ") ||
        line.startsWith("copy from ") ||
        line.startsWith("copy to ") ||
        line.startsWith("similarity index ") ||
        line.startsWith("dissimilarity index ") ||
        line.startsWith("index ")
      ) {
        currentFile.rawHeader.push(line);
        continue;
      }
      if (BINARY_FILES_REGEX.test(line)) {
        currentFile.isBinary = true;
        currentFile.rawHeader.push(line);
        continue;
      }
      if (line === "GIT binary patch") {
        currentFile.isBinary = true;
        insideGitBinaryPatch = true;
        currentFile.rawHeader.push(line);
        continue;
      }
      if (insideGitBinaryPatch) {
        continue;
      }
    }

    // Allow blank separator lines between file sections when outside hunks.
    if (line.trim() === "") {
      continue;
    }

    throw new DiffParseError(
      `Unexpected content in unified diff: "${line.slice(0, 60)}"`,
      lineNumber
    );
  }

  closeCurrentFile(rawLines.length);

  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.addedLines.length;
    deletions += file.deletedLines.length;
  }

  return {
    files,
    rawDiff,
    stats: {
      filesChanged: files.length,
      additions,
      deletions
    }
  };
}

/**
 * Return a Set of 1-based new-file line numbers added in the changed file.
 */
export function getChangedNewLineSet(file: ChangedFile): Set<number> {
  return new Set(file.addedLines);
}

/**
 * Return 1-based inclusive new-file line ranges covered by each hunk (including context lines).
 */
export function getHunkNewLineRanges(
  file: ChangedFile
): Array<{ start: number; end: number }> {
  return file.hunks
    .filter((h) => h.newCount > 0)
    .map((h) => ({
      start: h.newStart,
      end: h.newStart + h.newCount - 1
    }));
}
