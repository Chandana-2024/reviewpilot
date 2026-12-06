export type FileChangeType = "added" | "deleted" | "modified" | "renamed";

export type DiffLineType = "add" | "delete" | "context";

export interface DiffLine {
  type: DiffLineType;
  /** Line content without the leading '+', '-', or ' ' diff marker. */
  content: string;
  /** 1-based line number in the old file, or null for added lines. */
  oldLineNumber: number | null;
  /** 1-based line number in the new file, or null for deleted lines. */
  newLineNumber: number | null;
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** Full @@ ... @@ hunk header line. */
  header: string;
  /** Optional section heading context trailing the @@ header. */
  sectionHeading?: string | undefined;
  lines: DiffLine[];
}

export interface ChangedFile {
  oldPath: string | null;
  newPath: string | null;
  /** Primary canonical file path (newPath when present, otherwise oldPath). */
  path: string;
  changeType: FileChangeType;
  isBinary: boolean;
  isEmpty: boolean;
  hunks: DiffHunk[];
  /** Sorted unique 1-based new-file line numbers for added lines. */
  addedLines: number[];
  /** Sorted unique 1-based old-file line numbers for deleted lines. */
  deletedLines: number[];
  rawHeader: string[];
}

export interface PullRequestDiffStats {
  filesChanged: number;
  additions: number;
  deletions: number;
}

export interface PullRequestDiff {
  files: ChangedFile[];
  rawDiff: string;
  stats: PullRequestDiffStats;
}

export class DiffParseError extends Error {
  readonly lineNumber: number | undefined;

  constructor(message: string, lineNumber?: number) {
    super(lineNumber !== undefined ? `${message} (line ${lineNumber})` : message);
    this.name = "DiffParseError";
    this.lineNumber = lineNumber;
  }
}
