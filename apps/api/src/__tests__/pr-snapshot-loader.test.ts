import { describe, expect, it, vi } from "vitest";
import type { GitHubInstallationClient } from "../github/github-client.js";
import {
  extractRelativeImportSpecifiers,
  loadPrSnapshot
} from "../worker/pr-snapshot-loader.js";

function makeStubClient(params: {
  diff: string;
  repoFiles: Record<string, string>;
  withTree?: boolean;
}): {
  client: GitHubInstallationClient;
  fetchedPaths: string[];
} {
  const fetchedPaths: string[] = [];
  const client = {
    installationId: 1,
    getInstallation: vi.fn(),
    getRepository: vi.fn(),
    getPullRequest: vi.fn(),
    getPullRequestHeadSha: vi.fn(),
    async getPullRequestDiff() {
      return params.diff;
    },
    async getFileContentAtSha(_o: string, _r: string, filePath: string) {
      fetchedPaths.push(filePath);
      return params.repoFiles[filePath] ?? null;
    },
    ...(params.withTree
      ? {
          async listRepositoryFiles() {
            return Object.keys(params.repoFiles);
          }
        }
      : {}),
    listPullRequestReviewComments: vi.fn(),
    createPullRequestReview: vi.fn(),
    createPullRequestReviewComment: vi.fn(),
    updatePullRequestReviewComment: vi.fn(),
    deletePullRequestReviewComment: vi.fn(),
    listIssueComments: vi.fn(),
    createIssueComment: vi.fn(),
    updateIssueComment: vi.fn()
  } as unknown as GitHubInstallationClient;

  return { client, fetchedPaths };
}

describe("loadPrSnapshot context loading and separate size budgets", () => {
  it("extracts relative import, export, require, and dynamic import specifiers", () => {
    const code = [
      'import type { User } from "./types.js";',
      'import { helper } from "../utils/helper";',
      'export { format } from "./format.ts";',
      'import React from "react";',
      'const mod = require("./legacy");',
      'const dyn = () => import("./lazy.js");'
    ].join("\n");

    expect(extractRelativeImportSpecifiers(code)).toEqual([
      "./types.js",
      "../utils/helper",
      "./format.ts",
      "./legacy",
      "./lazy.js"
    ]);
  });

  it("loads bounded unchanged imports, types, related tests, and local callers without downloading unrelated repo files", async () => {
    const diff = [
      "diff --git a/src/auth/service.ts b/src/auth/service.ts",
      "--- a/src/auth/service.ts",
      "+++ b/src/auth/service.ts",
      "@@ -1,2 +1,3 @@",
      ' import type { Session } from "./types.js";',
      ' import { verifyToken } from "../crypto/jwt.js";',
      "+export function check(s: Session) { return verifyToken(s.token); }"
    ].join("\n");

    const repoFiles: Record<string, string> = {
      "tsconfig.json": '{"compilerOptions":{"strict":true}}',
      "src/auth/service.ts":
        'import type { Session } from "./types.js";\nimport { verifyToken } from "../crypto/jwt.js";\nexport function check(s: Session) { return verifyToken(s.token); }',
      "src/auth/types.ts": "export interface Session { token: string; }",
      "src/crypto/jwt.ts": "export function verifyToken(t: string) { return t.length > 0; }",
      "src/auth/__tests__/service.test.ts": 'import { check } from "../service.js";',
      "src/auth/controller.ts": 'import { check } from "./service.js"; export const handler = () => check({ token: "a" });',
      "src/unrelated/huge.ts": "export const unrelated = true;".repeat(200)
    };

    const { client, fetchedPaths } = makeStubClient({
      diff,
      repoFiles,
      withTree: true
    });

    const snapshot = await loadPrSnapshot(
      client,
      { owner: "acme", repo: "app", pullNumber: 7, headSha: "abc1234" },
      {
        includeUnchangedContext: true,
        maxContextFiles: 10,
        maxContextBytes: 64 * 1024
      }
    );

    expect(snapshot.files["src/auth/service.ts"]).toBeDefined();
    expect(snapshot.files["tsconfig.json"]).toBeDefined();
    expect(snapshot.files["src/auth/types.ts"]).toBeDefined();
    expect(snapshot.files["src/crypto/jwt.ts"]).toBeDefined();
    expect(snapshot.files["src/auth/__tests__/service.test.ts"]).toBeDefined();
    expect(snapshot.files["src/auth/controller.ts"]).toBeDefined();
    expect(snapshot.files["src/unrelated/huge.ts"]).toBeUndefined();
    expect(fetchedPaths).not.toContain("src/unrelated/huge.ts");
    expect(snapshot.contextFilesLoaded).toContain("src/auth/types.ts");
    expect(snapshot.contextFilesLoaded).toContain("src/crypto/jwt.ts");
  });

  it("uses separate budgets for source files and lockfiles and records warnings whenever files are skipped", async () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1 @@",
      "-const a = 1;",
      "+const a = 2;",
      "diff --git a/src/b.ts b/src/b.ts",
      "--- a/src/b.ts",
      "+++ b/src/b.ts",
      "@@ -1 +1 @@",
      "-const b = 1;",
      "+const b = 2;"
    ].join("\n");

    const largeLockfile = JSON.stringify({ lockfileVersion: 3, filler: "x".repeat(5000) });
    const repoFiles: Record<string, string> = {
      "src/a.ts": "export const a = 2;",
      "src/b.ts": "export const b = 2;".repeat(200),
      "package.json": '{"name":"demo"}',
      "package-lock.json": largeLockfile
    };

    const { client } = makeStubClient({ diff, repoFiles });

    const snapshot = await loadPrSnapshot(
      client,
      { owner: "acme", repo: "app", pullNumber: 9, headSha: "def5678" },
      {
        maxSourceSnapshotBytes: 1024,
        maxLockfileSnapshotBytes: 10000,
        includeDependencyManifests: true,
        includeUnchangedContext: false
      }
    );

    // Small source fits, oversized source is skipped WITH warning, large lockfile still fits under lockfile budget!
    expect(snapshot.files["src/a.ts"]).toBeDefined();
    expect(snapshot.files["src/b.ts"]).toBeUndefined();
    expect(snapshot.files["package.json"]).toBeDefined();
    expect(snapshot.files["package-lock.json"]).toBeDefined();
    expect(
      snapshot.budgetStats.skippedFiles.some(
        (s) => s.path === "src/b.ts" && s.category === "source"
      )
    ).toBe(true);
    expect(snapshot.warnings.some((w) => w.includes("src/b.ts"))).toBe(true);

    // Now tighten lockfile budget so lockfile skip also emits explicit warning
    const tightLock = await loadPrSnapshot(
      client,
      { owner: "acme", repo: "app", pullNumber: 9, headSha: "def5678" },
      {
        maxSourceSnapshotBytes: 1024,
        maxLockfileSnapshotBytes: 1024,
        includeDependencyManifests: true,
        includeUnchangedContext: false
      }
    );
    expect(tightLock.files["package-lock.json"]).toBeUndefined();
    expect(
      tightLock.budgetStats.skippedFiles.some(
        (s) => s.path === "package-lock.json" && s.category === "lockfile"
      )
    ).toBe(true);
    expect(tightLock.warnings.some((w) => w.includes("package-lock.json"))).toBe(
      true
    );
  });
});
