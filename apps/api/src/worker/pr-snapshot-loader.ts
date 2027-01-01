import {
  filterChangedFiles,
  isUnsafeRepoPath,
  normalizeRepoPath,
  parseUnifiedDiff
} from "@review-bot/review-engine";
import type { GitHubInstallationClient } from "../github/github-client.js";

export interface PrSnapshotLoadOptions {
  /** Maximum changed source files to fetch (default: 100). */
  maxFiles?: number | undefined;
  /** Deprecated alias for maxSourceSnapshotBytes (kept for backward compatibility). */
  maxSnapshotBytes?: number | undefined;
  /** Separate byte budget for changed source files + tsconfig (default: 900 KiB). */
  maxSourceSnapshotBytes?: number | undefined;
  /** Separate byte budget for dependency manifests & lockfiles (default: 5 MiB). */
  maxLockfileSnapshotBytes?: number | undefined;
  /** Whether to fetch relevant unchanged context files (imports, types, callers, related tests). Default: true. */
  includeUnchangedContext?: boolean | undefined;
  /** Maximum number of unchanged context files to fetch (default: 20). */
  maxContextFiles?: number | undefined;
  /** Separate byte budget for unchanged context files (default: 256 KiB). */
  maxContextBytes?: number | undefined;
  /**
   * When true, also fetch changed and root dependency manifests/lockfiles
   * (package.json, package-lock.json, npm-shrinkwrap.json, yarn.lock, pnpm-lock.yaml)
   * at the pinned headSha so npm-audit and osv-scanner receive complete inputs.
   */
  includeDependencyManifests?: boolean | undefined;
}

export interface SnapshotSkippedFile {
  path: string;
  category: "source" | "lockfile" | "context";
  reason: string;
}

export interface PrSnapshotBudgetStats {
  sourceBytesUsed: number;
  sourceBudgetBytes: number;
  lockfileBytesUsed: number;
  lockfileBudgetBytes: number;
  contextBytesUsed: number;
  contextBudgetBytes: number;
  contextFilesLoaded: number;
  maxContextFiles: number;
  skippedFiles: SnapshotSkippedFile[];
}

export interface LoadedPrSnapshot {
  emptyDiff: boolean;
  diff: string;
  files: Record<string, string>;
  contextFilesLoaded: string[];
  warnings: string[];
  budgetStats: PrSnapshotBudgetStats;
}

export const DEFAULT_MAX_FILES = 100;
export const DEFAULT_MAX_SOURCE_SNAPSHOT_BYTES = 900 * 1024;
export const DEFAULT_MAX_LOCKFILE_SNAPSHOT_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MAX_CONTEXT_FILES = 20;
export const DEFAULT_MAX_CONTEXT_BYTES = 256 * 1024;
const DEFAULT_FETCH_CONCURRENCY = 6;
const JS_TS_REGEX = /\.(?:[cm]?[jt]sx?)$/i;
const TEST_FILE_REGEX =
  /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const ROOT_DEPENDENCY_FILES = [
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml"
] as const;
const DEPENDENCY_FILE_BASENAMES = new Set<string>(ROOT_DEPENDENCY_FILES);
const IGNORED_DEPENDENCY_DIR_REGEX =
  /(?:^|\/)(?:node_modules|dist|build|coverage|\.next|generated|vendor)\//i;
const SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs"
] as const;
const RELATIVE_IMPORT_REGEX =
  /(?:\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?|\brequire\s*\(\s*|\bimport\s*\(\s*)(['"])(\.{1,2}\/[^'"\r\n]+)\1/g;

function getFilePriority(filePath: string): number {
  if (JS_TS_REGEX.test(filePath)) {
    return TEST_FILE_REGEX.test(filePath) ? 1 : 0;
  }
  return 2;
}

function dirnamePosix(repoPath: string): string {
  const idx = repoPath.lastIndexOf("/");
  return idx === -1 ? "" : repoPath.slice(0, idx);
}

function basenamePosix(repoPath: string): string {
  const idx = repoPath.lastIndexOf("/");
  return idx === -1 ? repoPath : repoPath.slice(idx + 1);
}

function stripJsTsExtension(filePath: string): string {
  return filePath.replace(/\.(?:[cm]?[jt]sx?)$/i, "");
}

function joinAndNormalizeRelative(baseDir: string, specifier: string): string | null {
  const combined = baseDir ? `${baseDir}/${specifier}` : specifier;
  const parts = combined.split("/");
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (resolved.length === 0) return null;
      resolved.pop();
      continue;
    }
    resolved.push(part);
  }
  const normalized = resolved.join("/");
  if (!normalized || isUnsafeRepoPath(normalized).unsafe) {
    return null;
  }
  return normalizeRepoPath(normalized);
}

/**
 * Extract relative import/export/require specifiers from JS/TS source text.
 */
export function extractRelativeImportSpecifiers(sourceCode: string): string[] {
  const specifiers = new Set<string>();
  RELATIVE_IMPORT_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RELATIVE_IMPORT_REGEX.exec(sourceCode)) !== null) {
    const spec = match[2]?.trim();
    if (spec) {
      specifiers.add(spec);
    }
  }
  return [...specifiers];
}

function buildImportCandidatePaths(baseDir: string, specifier: string): string[] {
  const rawBase = joinAndNormalizeRelative(baseDir, specifier);
  if (!rawBase) return [];

  const candidates = new Set<string>();
  if (JS_TS_REGEX.test(rawBase)) {
    candidates.add(rawBase);
    // Support NodeNext/ESM `.js` -> `.ts`/`.tsx` and `.mjs`/`.cjs` -> `.mts`/`.cts` mapping.
    const stem = stripJsTsExtension(rawBase);
    if (/\.js$/i.test(rawBase)) {
      candidates.add(`${stem}.ts`);
      candidates.add(`${stem}.tsx`);
    } else if (/\.jsx$/i.test(rawBase)) {
      candidates.add(`${stem}.tsx`);
    } else if (/\.mjs$/i.test(rawBase)) {
      candidates.add(`${stem}.mts`);
    } else if (/\.cjs$/i.test(rawBase)) {
      candidates.add(`${stem}.cts`);
    }
    return [...candidates];
  }

  for (const ext of SOURCE_EXTENSIONS) {
    candidates.add(`${rawBase}${ext}`);
  }
  for (const ext of [".ts", ".tsx", ".js", ".jsx"]) {
    candidates.add(`${rawBase}/index${ext}`);
  }
  return [...candidates];
}

function isMatchingTestPath(candidatePath: string, changedStem: string, changedDir: string): boolean {
  if (!TEST_FILE_REGEX.test(candidatePath) || !JS_TS_REGEX.test(candidatePath)) {
    return false;
  }
  const candBase = stripJsTsExtension(basenamePosix(candidatePath))
    .replace(/\.(?:test|spec)$/i, "")
    .toLowerCase();
  if (candBase !== changedStem.toLowerCase()) {
    return false;
  }
  const candDir = dirnamePosix(candidatePath);
  return (
    candDir === changedDir ||
    candDir === (changedDir ? `${changedDir}/__tests__` : "__tests__") ||
    candDir === (changedDir ? `${changedDir}/tests` : "tests") ||
    changedDir.startsWith(`${candDir}/`)
  );
}

/**
 * Select bounded, high-value unchanged context file paths (imports, types, related tests,
 * and same-directory potential callers) without downloading the entire repository.
 */
function selectUnchangedContextCandidates(params: {
  changedFiles: ReadonlyArray<{ path: string; content: string }>;
  existingPaths: ReadonlySet<string>;
  repoFileList: readonly string[] | null;
  maxContextFiles: number;
}): Array<{ path: string; reason: string }> {
  const repoFileSet = params.repoFileList
    ? new Set(params.repoFileList.map((p) => normalizeRepoPath(p)))
    : null;
  const selected = new Map<string, string>();

  const addCandidate = (candidatePath: string, reason: string): boolean => {
    if (selected.size >= params.maxContextFiles) return false;
    const norm = normalizeRepoPath(candidatePath);
    if (
      !norm ||
      params.existingPaths.has(norm) ||
      selected.has(norm) ||
      isUnsafeRepoPath(norm).unsafe ||
      IGNORED_DEPENDENCY_DIR_REGEX.test(norm)
    ) {
      return false;
    }
    if (repoFileSet && !repoFileSet.has(norm)) {
      return false;
    }
    selected.set(norm, reason);
    return true;
  };

  // Priority 1: Direct relative imports & type modules referenced by changed files.
  for (const cf of params.changedFiles) {
    if (!JS_TS_REGEX.test(cf.path)) continue;
    const baseDir = dirnamePosix(cf.path);
    const specifiers = extractRelativeImportSpecifiers(cf.content);
    for (const spec of specifiers) {
      const candidates = buildImportCandidatePaths(baseDir, spec);
      for (const cand of candidates) {
        if (repoFileSet) {
          if (repoFileSet.has(cand)) {
            addCandidate(cand, "imported module");
            break;
          }
        } else if (addCandidate(cand, "imported module")) {
          // Without a repo tree listing, probe top preferred TS/JS resolution candidate only.
          break;
        }
      }
      if (selected.size >= params.maxContextFiles) return [...selected.entries()].map(([path, reason]) => ({ path, reason }));
    }
  }

  // Priority 2: Related test files matching changed file stems.
  if (repoFileSet) {
    for (const cf of params.changedFiles) {
      if (!JS_TS_REGEX.test(cf.path) || TEST_FILE_REGEX.test(cf.path)) continue;
      const stem = stripJsTsExtension(basenamePosix(cf.path));
      const dir = dirnamePosix(cf.path);
      for (const repoPath of repoFileSet) {
        if (isMatchingTestPath(repoPath, stem, dir)) {
          addCandidate(repoPath, "related test");
        }
        if (selected.size >= params.maxContextFiles) break;
      }
      if (selected.size >= params.maxContextFiles) break;
    }

    // Priority 3: Shared type/barrel files and same-directory sibling files (potential callers).
    const changedDirs = new Set(
      params.changedFiles
        .filter((cf) => JS_TS_REGEX.test(cf.path))
        .map((cf) => dirnamePosix(cf.path))
    );
    for (const dir of changedDirs) {
      const typeCandidates = [
        dir ? `${dir}/types.ts` : "types.ts",
        dir ? `${dir}/types.tsx` : "types.tsx",
        dir ? `${dir}/index.ts` : "index.ts",
        dir ? `${dir}/index.tsx` : "index.tsx"
      ];
      for (const tc of typeCandidates) {
        if (repoFileSet.has(tc)) {
          addCandidate(tc, "local types/index");
        }
      }
    }

    for (const repoPath of repoFileSet) {
      if (selected.size >= params.maxContextFiles) break;
      if (
        !JS_TS_REGEX.test(repoPath) ||
        TEST_FILE_REGEX.test(repoPath) ||
        IGNORED_DEPENDENCY_DIR_REGEX.test(repoPath)
      ) {
        continue;
      }
      if (changedDirs.has(dirnamePosix(repoPath))) {
        addCandidate(repoPath, "same-directory caller candidate");
      }
    }
  } else {
    // Fallback without git tree listing: probe conventional test/types paths for changed files.
    for (const cf of params.changedFiles) {
      if (!JS_TS_REGEX.test(cf.path) || TEST_FILE_REGEX.test(cf.path)) continue;
      const stem = stripJsTsExtension(basenamePosix(cf.path));
      const dir = dirnamePosix(cf.path);
      addCandidate(dir ? `${dir}/${stem}.test.ts` : `${stem}.test.ts`, "related test");
      addCandidate(dir ? `${dir}/__tests__/${stem}.test.ts` : `__tests__/${stem}.test.ts`, "related test");
      addCandidate(dir ? `${dir}/types.ts` : "types.ts", "local types");
      if (selected.size >= params.maxContextFiles) break;
    }
  }

  return [...selected.entries()].map(([path, reason]) => ({ path, reason }));
}

function collectTsConfigCandidates(changedJsTsPaths: readonly string[]): string[] {
  const candidates = new Set<string>();
  for (const filePath of changedJsTsPaths) {
    const parts = normalizeRepoPath(filePath).split("/");
    parts.pop();
    while (parts.length > 0) {
      candidates.add(`${parts.join("/")}/tsconfig.json`);
      parts.pop();
    }
  }
  candidates.add("tsconfig.json");
  return [...candidates];
}

async function fetchPathsConcurrently(
  client: GitHubInstallationClient,
  params: { owner: string; repo: string; headSha: string },
  paths: readonly string[]
): Promise<Array<string | null>> {
  const results = new Array<string | null>(paths.length).fill(null);
  if (paths.length === 0) return results;

  let nextIndex = 0;
  const workerCount = Math.min(DEFAULT_FETCH_CONCURRENCY, paths.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIndex;
        nextIndex += 1;
        if (idx >= paths.length) break;
        results[idx] = await client.getFileContentAtSha(
          params.owner,
          params.repo,
          paths[idx]!,
          params.headSha
        );
      }
    })
  );
  return results;
}

/**
 * Fetch PR diff, changed-file contents, bounded relevant unchanged context files
 * (imports, types, related tests, local caller candidates), and dependency manifests/lockfiles
 * at a pinned `headSha` using separate configurable size budgets.
 * Never silently skips files: records explicit warnings and skipped-file metadata.
 */
export async function loadPrSnapshot(
  client: GitHubInstallationClient,
  params: {
    owner: string;
    repo: string;
    pullNumber: number;
    headSha: string;
  },
  options?: PrSnapshotLoadOptions
): Promise<LoadedPrSnapshot> {
  const maxFiles = Math.max(1, options?.maxFiles ?? DEFAULT_MAX_FILES);
  const sourceBudgetBytes = Math.max(
    1024,
    options?.maxSourceSnapshotBytes ??
      options?.maxSnapshotBytes ??
      DEFAULT_MAX_SOURCE_SNAPSHOT_BYTES
  );
  const lockfileBudgetBytes = Math.max(
    1024,
    options?.maxLockfileSnapshotBytes ?? DEFAULT_MAX_LOCKFILE_SNAPSHOT_BYTES
  );
  const includeUnchangedContext = options?.includeUnchangedContext ?? true;
  const maxContextFiles = Math.max(
    0,
    options?.maxContextFiles ?? DEFAULT_MAX_CONTEXT_FILES
  );
  const contextBudgetBytes = Math.max(
    0,
    options?.maxContextBytes ?? DEFAULT_MAX_CONTEXT_BYTES
  );

  const warnings: string[] = [];
  const skippedFiles: SnapshotSkippedFile[] = [];
  const contextFilesLoaded: string[] = [];

  const buildStats = (
    sourceBytesUsed: number,
    lockfileBytesUsed: number,
    contextBytesUsed: number
  ): PrSnapshotBudgetStats => ({
    sourceBytesUsed,
    sourceBudgetBytes,
    lockfileBytesUsed,
    lockfileBudgetBytes,
    contextBytesUsed,
    contextBudgetBytes,
    contextFilesLoaded: contextFilesLoaded.length,
    maxContextFiles,
    skippedFiles
  });

  const diff = await client.getPullRequestDiff(
    params.owner,
    params.repo,
    params.pullNumber
  );

  if (!diff.trim()) {
    return {
      emptyDiff: true,
      diff: "",
      files: {},
      contextFilesLoaded: [],
      warnings: [],
      budgetStats: buildStats(0, 0, 0)
    };
  }

  const parsed = parseUnifiedDiff(diff);
  const { included } = filterChangedFiles(parsed.files);

  const nonDeletedChanged = included
    .filter((cf) => cf.changeType !== "deleted")
    .sort((a, b) => getFilePriority(a.path) - getFilePriority(b.path));

  const fetchCandidates = nonDeletedChanged.slice(0, maxFiles);
  if (nonDeletedChanged.length > maxFiles) {
    for (const omitted of nonDeletedChanged.slice(maxFiles)) {
      const reason = `Exceeded maxFiles limit (${maxFiles}).`;
      skippedFiles.push({ path: omitted.path, category: "source", reason });
    }
    warnings.push(
      `Skipped ${nonDeletedChanged.length - maxFiles} changed file(s) due to maxFiles limit (${maxFiles}).`
    );
  }

  const fetchedContents = await fetchPathsConcurrently(
    client,
    params,
    fetchCandidates.map((cf) => cf.path)
  );

  const files: Record<string, string> = {};
  let sourceBytesUsed = 0;
  let lockfileBytesUsed = 0;
  let contextBytesUsed = 0;
  const changedJsTsFiles: Array<{ path: string; content: string }> = [];

  for (let i = 0; i < fetchCandidates.length; i += 1) {
    const changedFile = fetchCandidates[i]!;
    const content = fetchedContents[i];
    if (content === null || content === undefined) {
      const reason = "Changed file content could not be loaded at head SHA.";
      skippedFiles.push({ path: changedFile.path, category: "source", reason });
      warnings.push(`Skipped changed file "${changedFile.path}": ${reason}`);
      continue;
    }

    const byteLen = Buffer.byteLength(content, "utf8");
    if (sourceBytesUsed + byteLen > sourceBudgetBytes) {
      const reason = `Exceeded source snapshot budget (${sourceBudgetBytes} bytes).`;
      skippedFiles.push({ path: changedFile.path, category: "source", reason });
      warnings.push(`Skipped changed file "${changedFile.path}": ${reason}`);
      continue;
    }

    files[changedFile.path] = content;
    sourceBytesUsed += byteLen;
    if (JS_TS_REGEX.test(changedFile.path)) {
      changedJsTsFiles.push({ path: changedFile.path, content });
    }
  }

  // Fetch nearest/root tsconfig.json (read-only) so isolated TS diagnostics can respect strict options.
  if (changedJsTsFiles.length > 0) {
    const tsconfigCandidates = collectTsConfigCandidates(
      changedJsTsFiles.map((f) => f.path)
    );
    for (const tsconfigPath of tsconfigCandidates) {
      if (files[tsconfigPath] !== undefined) continue;
      const tsconfig = await client.getFileContentAtSha(
        params.owner,
        params.repo,
        tsconfigPath,
        params.headSha
      );
      if (tsconfig === null || tsconfig === undefined) continue;
      const byteLen = Buffer.byteLength(tsconfig, "utf8");
      if (sourceBytesUsed + byteLen > sourceBudgetBytes) {
        const reason = `Exceeded source snapshot budget (${sourceBudgetBytes} bytes).`;
        skippedFiles.push({ path: tsconfigPath, category: "source", reason });
        warnings.push(`Skipped "${tsconfigPath}": ${reason}`);
        continue;
      }
      files[tsconfigPath] = tsconfig;
      sourceBytesUsed += byteLen;
    }
  }

  // Fetch bounded relevant unchanged context files (imports, types, related tests, local caller candidates).
  if (
    includeUnchangedContext &&
    changedJsTsFiles.length > 0 &&
    maxContextFiles > 0 &&
    contextBudgetBytes > 0
  ) {
    let repoFileList: string[] | null = null;
    if (typeof client.listRepositoryFiles === "function") {
      try {
        repoFileList = await client.listRepositoryFiles(
          params.owner,
          params.repo,
          params.headSha
        );
      } catch {
        warnings.push(
          "Repository tree listing was unavailable; falling back to direct import and conventional test path lookups."
        );
      }
    }

    const contextCandidates = selectUnchangedContextCandidates({
      changedFiles: changedJsTsFiles,
      existingPaths: new Set(Object.keys(files)),
      repoFileList,
      maxContextFiles
    });

    const contextContents = await fetchPathsConcurrently(
      client,
      params,
      contextCandidates.map((c) => c.path)
    );

    for (let i = 0; i < contextCandidates.length; i += 1) {
      const candidate = contextCandidates[i]!;
      const content = contextContents[i];
      if (content === null || content === undefined) {
        continue;
      }
      const byteLen = Buffer.byteLength(content, "utf8");
      if (contextBytesUsed + byteLen > contextBudgetBytes) {
        const reason = `Exceeded context snapshot budget (${contextBudgetBytes} bytes).`;
        skippedFiles.push({
          path: candidate.path,
          category: "context",
          reason
        });
        warnings.push(
          `Skipped context file "${candidate.path}" (${candidate.reason}): ${reason}`
        );
        continue;
      }
      files[candidate.path] = content;
      contextBytesUsed += byteLen;
      contextFilesLoaded.push(candidate.path);
    }
  }

  // Fetch dependency manifests and lockfiles using their own dedicated budget (never .npmrc).
  if (options?.includeDependencyManifests) {
    const dependencyPaths = new Set<string>();
    for (const cf of parsed.files) {
      if (cf.changeType === "deleted" || cf.isBinary) continue;
      if (isUnsafeRepoPath(cf.path).unsafe) continue;
      const norm = normalizeRepoPath(cf.path);
      if (IGNORED_DEPENDENCY_DIR_REGEX.test(norm)) continue;
      const baseName = basenamePosix(norm);
      if (DEPENDENCY_FILE_BASENAMES.has(baseName)) {
        dependencyPaths.add(norm);
      }
    }
    for (const rootFile of ROOT_DEPENDENCY_FILES) {
      dependencyPaths.add(rootFile);
    }

    for (const depPath of dependencyPaths) {
      if (files[depPath] !== undefined) continue;
      const content = await client.getFileContentAtSha(
        params.owner,
        params.repo,
        depPath,
        params.headSha
      );
      if (content === null || content === undefined) continue;
      const byteLen = Buffer.byteLength(content, "utf8");
      if (lockfileBytesUsed + byteLen > lockfileBudgetBytes) {
        const reason = `Exceeded lockfile snapshot budget (${lockfileBudgetBytes} bytes).`;
        skippedFiles.push({ path: depPath, category: "lockfile", reason });
        warnings.push(
          `Skipped dependency manifest/lockfile "${depPath}": ${reason}`
        );
        continue;
      }
      files[depPath] = content;
      lockfileBytesUsed += byteLen;
    }
  }

  return {
    emptyDiff: false,
    diff,
    files,
    contextFilesLoaded,
    warnings,
    budgetStats: buildStats(
      sourceBytesUsed,
      lockfileBytesUsed,
      contextBytesUsed
    )
  };
}
