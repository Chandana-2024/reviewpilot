import type { ChangedFile, FileChangeType } from "./types.js";

export interface FileFilterConfig {
  /** Additional glob/path patterns to ignore. */
  ignorePatterns?: readonly string[] | undefined;
  /** Safe explicit inclusion patterns that override non-security ignore rules. */
  includePatterns?: readonly string[] | undefined;
  /** Set false to replace default ignore rules instead of extending them. */
  useDefaultIgnores?: boolean | undefined;
  /** Skip TypeScript declaration files (*.d.ts, *.d.mts, *.d.cts). Default true. */
  skipGeneratedDeclarations?: boolean | undefined;
  /** Skip binary files. Default true. */
  skipBinaryFiles?: boolean | undefined;
  /** Skip deleted files (no new-file code to review). Default true. */
  skipDeletedFiles?: boolean | undefined;
}

export interface SkippedFile {
  path: string;
  normalizedPath: string;
  changeType: FileChangeType;
  reason: string;
  matchedRule: string;
}

export interface FileFilterResult {
  included: ChangedFile[];
  skipped: SkippedFile[];
}

export const DEFAULT_IGNORED_DIRECTORIES: ReadonlyArray<string> = [
  "node_modules/",
  "dist/",
  "build/",
  "coverage/",
  ".next/",
  "generated/",
  "vendor/"
];

export const DEFAULT_IGNORED_LOCKFILES: ReadonlyArray<string> = [
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml"
];

export const DEFAULT_IGNORED_FILE_GLOBS: ReadonlyArray<string> = [
  "*.min.js",
  "*.min.mjs",
  "*.min.cjs"
];

export const DEFAULT_DECLARATION_GLOBS: ReadonlyArray<string> = [
  "*.d.ts",
  "*.d.mts",
  "*.d.cts"
];

/**
 * Normalize Windows/Unix path separators and strip leading './'.
 */
export function normalizeRepoPath(rawPath: string): string {
  let normalized = rawPath.replace(/\\/g, "/").trim();
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/\/{2,}/g, "/");
  return normalized;
}

/**
 * Validate that a normalized repository-relative path cannot escape the workspace.
 */
export function isUnsafeRepoPath(rawPath: string): {
  unsafe: boolean;
  reason?: string | undefined;
} {
  if (!rawPath || rawPath.trim().length === 0) {
    return { unsafe: true, reason: "Empty file path is not allowed." };
  }
  if (rawPath.includes("\0")) {
    return { unsafe: true, reason: "Null byte in file path is not allowed." };
  }
  const slashNormalized = rawPath.replace(/\\/g, "/").trim();
  if (slashNormalized.startsWith("/")) {
    return {
      unsafe: true,
      reason: "Absolute file paths are not allowed (path traversal protection)."
    };
  }
  if (/^[a-zA-Z]:/.test(slashNormalized)) {
    return {
      unsafe: true,
      reason: "Drive-letter paths are not allowed (path traversal protection)."
    };
  }
  const segments = slashNormalized.split("/");
  if (segments.some((seg) => seg === "..")) {
    return {
      unsafe: true,
      reason: "Path traversal ('..') is not allowed."
    };
  }
  return { unsafe: false };
}

function escapeRegexChar(ch: string): string {
  return /[\\^$.|+()[\]{}]/.test(ch) ? `\\${ch}` : ch;
}

function expandBraces(pattern: string): string[] {
  const match = /\{([^{}]+)\}/.exec(pattern);
  if (!match) return [pattern];
  const prefix = pattern.slice(0, match.index);
  const suffix = pattern.slice(match.index + match[0].length);
  const options = match[1]!.split(",");
  const expanded: string[] = [];
  for (const option of options) {
    expanded.push(...expandBraces(`${prefix}${option}${suffix}`));
  }
  return expanded;
}

function compileSingleGlob(pattern: string): RegExp {
  let clean = normalizeRepoPath(pattern);
  if (clean.startsWith("/")) {
    clean = clean.slice(1);
  }

  // Directory pattern ending with '/' matches that directory anywhere or at root.
  if (clean.endsWith("/")) {
    const dirBody = clean.slice(0, -1);
    const bodyRegex = globBodyToRegex(dirBody);
    return new RegExp(`^(?:.*/)?${bodyRegex}(?:/.*)?$`);
  }

  // Pattern without slash matches basename anywhere in the tree.
  const hasSlash = clean.includes("/");
  const bodyRegex = globBodyToRegex(clean);
  if (!hasSlash) {
    return new RegExp(`^(?:.*/)?${bodyRegex}$`);
  }

  return new RegExp(`^${bodyRegex}$`);
}

function globBodyToRegex(glob: string): string {
  let out = "";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
          continue;
        }
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    out += escapeRegexChar(ch);
    i += 1;
  }
  return out;
}

/**
 * Match a repository path against a glob or directory pattern.
 */
export function matchesGlobPattern(
  filePath: string,
  pattern: string
): boolean {
  const normalized = normalizeRepoPath(filePath);
  if (!pattern.trim()) return false;
  const variants = expandBraces(pattern.trim());
  return variants.some((variant) => compileSingleGlob(variant).test(normalized));
}

function describeSkipReason(pattern: string): string {
  if (DEFAULT_IGNORED_DIRECTORIES.includes(pattern)) {
    return `Skipped generated/vendor directory matching "${pattern}".`;
  }
  if (DEFAULT_IGNORED_LOCKFILES.includes(pattern)) {
    return `Skipped lockfile "${pattern}".`;
  }
  if (DEFAULT_IGNORED_FILE_GLOBS.includes(pattern)) {
    return `Skipped minified JavaScript file matching "${pattern}".`;
  }
  if (DEFAULT_DECLARATION_GLOBS.includes(pattern)) {
    return `Skipped generated TypeScript declaration file matching "${pattern}".`;
  }
  return `Skipped by configured ignore pattern "${pattern}".`;
}

/**
 * Filter a single repository path against ignore/include and path-safety rules.
 * Never silently ignores unfamiliar extensions.
 */
export function evaluatePathFilter(
  rawPath: string,
  config?: FileFilterConfig
): {
  included: boolean;
  normalizedPath: string;
  reason?: string | undefined;
  matchedRule?: string | undefined;
} {
  const safety = isUnsafeRepoPath(rawPath);
  const normalizedPath = normalizeRepoPath(rawPath);

  if (safety.unsafe) {
    return {
      included: false,
      normalizedPath,
      reason: safety.reason ?? "Unsafe file path.",
      matchedRule: "security:path-traversal"
    };
  }

  const includePatterns = config?.includePatterns ?? [];
  const explicitlyIncluded = includePatterns.find((pattern) =>
    matchesGlobPattern(normalizedPath, pattern)
  );

  // User-configured ignore rules always apply unless explicitly overridden by includePatterns.
  const userIgnores = config?.ignorePatterns ?? [];
  const matchedUserIgnore = userIgnores.find((pattern) =>
    matchesGlobPattern(normalizedPath, pattern)
  );

  if (matchedUserIgnore && !explicitlyIncluded) {
    return {
      included: false,
      normalizedPath,
      reason: describeSkipReason(matchedUserIgnore),
      matchedRule: matchedUserIgnore
    };
  }

  const useDefaults = config?.useDefaultIgnores ?? true;
  if (useDefaults && !explicitlyIncluded) {
    const defaultPatterns: string[] = [
      ...DEFAULT_IGNORED_DIRECTORIES,
      ...DEFAULT_IGNORED_LOCKFILES,
      ...DEFAULT_IGNORED_FILE_GLOBS
    ];
    if (config?.skipGeneratedDeclarations ?? true) {
      defaultPatterns.push(...DEFAULT_DECLARATION_GLOBS);
    }

    const matchedDefault = defaultPatterns.find((pattern) =>
      matchesGlobPattern(normalizedPath, pattern)
    );
    if (matchedDefault) {
      return {
        included: false,
        normalizedPath,
        reason: describeSkipReason(matchedDefault),
        matchedRule: matchedDefault
      };
    }
  }

  return {
    included: true,
    normalizedPath
  };
}

/**
 * Filter parsed changed files for PR review, returning included files and skipped files with reasons.
 */
export function filterChangedFiles(
  files: readonly ChangedFile[],
  config?: FileFilterConfig
): FileFilterResult {
  const included: ChangedFile[] = [];
  const skipped: SkippedFile[] = [];

  const skipBinary = config?.skipBinaryFiles ?? true;
  const skipDeleted = config?.skipDeletedFiles ?? true;

  for (const file of files) {
    const normalizedPath = normalizeRepoPath(file.path);

    // Check path safety for both oldPath and newPath.
    for (const candidatePath of [file.oldPath, file.newPath, file.path]) {
      if (candidatePath === null) continue;
      const safety = isUnsafeRepoPath(candidatePath);
      if (safety.unsafe) {
        skipped.push({
          path: file.path,
          normalizedPath,
          changeType: file.changeType,
          reason: safety.reason ?? "Unsafe file path.",
          matchedRule: "security:path-traversal"
        });
        break;
      }
    }

    if (skipped.some((s) => s.path === file.path && s.matchedRule === "security:path-traversal")) {
      continue;
    }

    if (skipDeleted && file.changeType === "deleted") {
      skipped.push({
        path: file.path,
        normalizedPath,
        changeType: file.changeType,
        reason: "Skipped deleted file (no remaining code in head revision).",
        matchedRule: "changeType:deleted"
      });
      continue;
    }

    if (skipBinary && file.isBinary) {
      skipped.push({
        path: file.path,
        normalizedPath,
        changeType: file.changeType,
        reason: "Skipped binary file.",
        matchedRule: "file:binary"
      });
      continue;
    }

    const pathDecision = evaluatePathFilter(file.path, config);
    if (!pathDecision.included) {
      skipped.push({
        path: file.path,
        normalizedPath: pathDecision.normalizedPath,
        changeType: file.changeType,
        reason: pathDecision.reason ?? "Skipped by file filter.",
        matchedRule: pathDecision.matchedRule ?? "filter"
      });
      continue;
    }

    included.push({
      ...file,
      path: pathDecision.normalizedPath,
      ...(file.newPath !== null
        ? { newPath: normalizeRepoPath(file.newPath) }
        : {}),
      ...(file.oldPath !== null
        ? { oldPath: normalizeRepoPath(file.oldPath) }
        : {})
    });
  }

  return { included, skipped };
}
