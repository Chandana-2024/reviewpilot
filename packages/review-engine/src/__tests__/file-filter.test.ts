import { describe, expect, it } from "vitest";
import {
  evaluatePathFilter,
  filterChangedFiles,
  matchesGlobPattern,
  normalizeRepoPath
} from "../diff/filter.js";
import type { ChangedFile } from "../diff/types.js";

function makeChangedFile(
  path: string,
  overrides: Partial<ChangedFile> = {}
): ChangedFile {
  return {
    oldPath: path,
    newPath: path,
    path,
    changeType: "modified",
    isBinary: false,
    isEmpty: false,
    hunks: [],
    addedLines: [1],
    deletedLines: [],
    rawHeader: [],
    ...overrides
  };
}

describe("changed file filtering", () => {
  it("normalizes Windows and Unix paths", () => {
    expect(normalizeRepoPath(".\\src\\api\\auth.ts")).toBe("src/api/auth.ts");
    expect(normalizeRepoPath("apps//api/src/app.ts")).toBe(
      "apps/api/src/app.ts"
    );
  });

  it("ignores default vendor, build, lockfiles, minified JS, and declaration files with reasons", () => {
    const files: ChangedFile[] = [
      makeChangedFile("node_modules/pkg/index.js"),
      makeChangedFile("apps/api/dist/app.js"),
      makeChangedFile("build/output.js"),
      makeChangedFile("coverage/lcov.info"),
      makeChangedFile(".next/server/app.js"),
      makeChangedFile("src/generated/client.ts"),
      makeChangedFile("vendor/lib.js"),
      makeChangedFile("package-lock.json"),
      makeChangedFile("yarn.lock"),
      makeChangedFile("pnpm-lock.yaml"),
      makeChangedFile("public/bundle.min.js"),
      makeChangedFile("src/types/env.d.ts"),
      makeChangedFile("src/service.ts")
    ];

    const result = filterChangedFiles(files);

    expect(result.included.map((f) => f.path)).toEqual(["src/service.ts"]);
    expect(result.skipped).toHaveLength(12);
    for (const skipped of result.skipped) {
      expect(skipped.reason.length).toBeGreaterThan(0);
    }
  });

  it("prevents path traversal and absolute paths even if includePatterns are set", () => {
    const traversal = filterChangedFiles(
      [
        makeChangedFile("../etc/passwd"),
        makeChangedFile("src/../../secret.ts"),
        makeChangedFile("C:\\Windows\\System32\\cmd.exe"),
        makeChangedFile("/etc/hosts")
      ],
      { includePatterns: ["**/*"] }
    );

    expect(traversal.included).toHaveLength(0);
    expect(traversal.skipped).toHaveLength(4);
    for (const s of traversal.skipped) {
      expect(s.matchedRule).toBe("security:path-traversal");
    }
  });

  it("supports glob patterns, custom ignore rules, and safe explicit include overrides", () => {
    expect(
      matchesGlobPattern("apps/web/src/components/Button.stories.tsx", "**/*.stories.{ts,tsx}")
    ).toBe(true);

    const files = [
      makeChangedFile("src/types/custom.d.ts"),
      makeChangedFile("src/components/Button.stories.tsx"),
      makeChangedFile("scripts/migrate.py")
    ];

    const result = filterChangedFiles(files, {
      ignorePatterns: ["**/*.stories.{ts,tsx}"],
      includePatterns: ["src/types/custom.d.ts"]
    });

    // Safe override keeps custom.d.ts; unfamiliar extension .py is NOT silently ignored
    expect(result.included.map((f) => f.path)).toEqual([
      "src/types/custom.d.ts",
      "scripts/migrate.py"
    ]);
    expect(result.skipped.map((s) => s.path)).toEqual([
      "src/components/Button.stories.tsx"
    ]);
  });

  it("handles Windows separators in ignore/filter evaluation", () => {
    const winDist = evaluatePathFilter("apps\\web\\dist\\main.js");
    expect(winDist.included).toBe(false);

    const winSrc = evaluatePathFilter("apps\\web\\src\\App.tsx");
    expect(winSrc.included).toBe(true);
    expect(winSrc.normalizedPath).toBe("apps/web/src/App.tsx");
  });
});
