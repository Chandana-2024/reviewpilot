import {
  filterChangedFiles,
  parseUnifiedDiff
} from "@review-bot/review-engine";
import type { GitHubInstallationClient } from "../github/github-client.js";

export interface PrSnapshotLoadOptions {
  maxFiles?: number | undefined;
  maxSnapshotBytes?: number | undefined;
}

export interface LoadedPrSnapshot {
  emptyDiff: boolean;
  diff: string;
  files: Record<string, string>;
}

const DEFAULT_MAX_FILES = 100;
const DEFAULT_MAX_SNAPSHOT_BYTES = 900 * 1024;
const DEFAULT_FETCH_CONCURRENCY = 6;
const JS_TS_REGEX = /\.(?:[cm]?[jt]sx?)$/i;
const TEST_FILE_REGEX = /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function getFilePriority(filePath: string): number {
  if (JS_TS_REGEX.test(filePath)) {
    return TEST_FILE_REGEX.test(filePath) ? 1 : 0;
  }
  return 2;
}

/**
 * Fetch PR diff and changed-file contents at a pinned `headSha` via GitHub REST API.
 * Prioritizes non-test JS/TS files so large PRs with docs/SQL/tests never starve source review.
 * Never executes repository code or installs repository dependencies.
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
  const maxSnapshotBytes = Math.max(
    1024,
    options?.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES
  );

  const diff = await client.getPullRequestDiff(
    params.owner,
    params.repo,
    params.pullNumber
  );

  if (!diff.trim()) {
    return {
      emptyDiff: true,
      diff: "",
      files: {}
    };
  }

  const parsed = parseUnifiedDiff(diff);
  const { included } = filterChangedFiles(parsed.files);

  const fetchCandidates = included
    .filter((cf) => cf.changeType !== "deleted")
    .sort((a, b) => getFilePriority(a.path) - getFilePriority(b.path))
    .slice(0, maxFiles);

  const fetchedContents = new Array<string | null>(fetchCandidates.length).fill(
    null
  );
  let nextIndex = 0;
  const workerCount = Math.min(
    DEFAULT_FETCH_CONCURRENCY,
    fetchCandidates.length
  );

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIndex;
        nextIndex += 1;
        if (idx >= fetchCandidates.length) break;
        const candidate = fetchCandidates[idx]!;
        fetchedContents[idx] = await client.getFileContentAtSha(
          params.owner,
          params.repo,
          candidate.path,
          params.headSha
        );
      }
    })
  );

  const files: Record<string, string> = {};
  let totalBytes = 0;
  let hasJsTs = false;

  for (let i = 0; i < fetchCandidates.length; i += 1) {
    const changedFile = fetchCandidates[i]!;
    if (JS_TS_REGEX.test(changedFile.path)) {
      hasJsTs = true;
    }

    const content = fetchedContents[i];
    if (content === null || content === undefined) {
      continue;
    }

    const byteLen = Buffer.byteLength(content, "utf8");
    if (totalBytes + byteLen > maxSnapshotBytes) {
      continue;
    }

    files[changedFile.path] = content;
    totalBytes += byteLen;
  }

  // Fetch root tsconfig.json (read-only) so isolated TS diagnostics can respect strict options.
  if (hasJsTs && files["tsconfig.json"] === undefined) {
    const tsconfig = await client.getFileContentAtSha(
      params.owner,
      params.repo,
      "tsconfig.json",
      params.headSha
    );
    if (
      tsconfig !== null &&
      totalBytes + Buffer.byteLength(tsconfig, "utf8") <= maxSnapshotBytes
    ) {
      files["tsconfig.json"] = tsconfig;
    }
  }

  return {
    emptyDiff: false,
    diff,
    files
  };
}
