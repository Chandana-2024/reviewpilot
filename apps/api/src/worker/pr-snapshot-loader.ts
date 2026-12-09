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

const DEFAULT_MAX_FILES = 50;
const DEFAULT_MAX_SNAPSHOT_BYTES = 900 * 1024;
const JS_TS_REGEX = /\.(?:[cm]?[jt]sx?)$/i;

/**
 * Fetch PR diff and changed-file contents at a pinned `headSha` via GitHub REST API.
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

  const files: Record<string, string> = {};
  let totalBytes = 0;
  let fetchedCount = 0;
  let hasJsTs = false;

  for (const changedFile of included) {
    if (changedFile.changeType === "deleted") {
      continue;
    }
    if (fetchedCount >= maxFiles) {
      break;
    }
    if (JS_TS_REGEX.test(changedFile.path)) {
      hasJsTs = true;
    }

    const content = await client.getFileContentAtSha(
      params.owner,
      params.repo,
      changedFile.path,
      params.headSha
    );

    if (content === null) {
      continue;
    }

    const byteLen = Buffer.byteLength(content, "utf8");
    if (totalBytes + byteLen > maxSnapshotBytes) {
      continue;
    }

    files[changedFile.path] = content;
    totalBytes += byteLen;
    fetchedCount += 1;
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
