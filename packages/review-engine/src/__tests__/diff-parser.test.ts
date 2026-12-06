import { describe, expect, it } from "vitest";
import {
  DiffParseError,
  getChangedNewLineSet,
  getHunkNewLineRanges,
  parseUnifiedDiff
} from "../diff/index.js";

describe("parseUnifiedDiff", () => {
  it("parses a single-file modified diff with accurate old/new line numbers", () => {
    const diff = [
      "diff --git a/src/math.ts b/src/math.ts",
      "index 1111111..2222222 100644",
      "--- a/src/math.ts",
      "+++ b/src/math.ts",
      "@@ -2,3 +2,4 @@ export function add(a: number, b: number) {",
      "   const x = a;",
      "-  return x + b;",
      "+  const y = b;",
      "+  return x + y;",
      " }"
    ].join("\n");

    const parsed = parseUnifiedDiff(diff);
    expect(parsed.files).toHaveLength(1);
    expect(parsed.stats).toEqual({
      filesChanged: 1,
      additions: 2,
      deletions: 1
    });

    const file = parsed.files[0]!;
    expect(file.changeType).toBe("modified");
    expect(file.path).toBe("src/math.ts");
    expect(file.addedLines).toEqual([3, 4]);
    expect(file.deletedLines).toEqual([3]);

    const lines = file.hunks[0]!.lines;
    expect(lines[0]).toEqual({
      type: "context",
      content: "  const x = a;",
      oldLineNumber: 2,
      newLineNumber: 2
    });
    expect(lines[1]).toEqual({
      type: "delete",
      content: "  return x + b;",
      oldLineNumber: 3,
      newLineNumber: null
    });
    expect(lines[2]).toEqual({
      type: "add",
      content: "  const y = b;",
      oldLineNumber: null,
      newLineNumber: 3
    });
    expect(lines[3]).toEqual({
      type: "add",
      content: "  return x + y;",
      oldLineNumber: null,
      newLineNumber: 4
    });
    expect(lines[4]).toEqual({
      type: "context",
      content: "}",
      oldLineNumber: 4,
      newLineNumber: 5
    });
  });

  it("parses multiple files including added, deleted, and renamed files", () => {
    const diff = [
      "diff --git a/src/new.ts b/src/new.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/new.ts",
      "@@ -0,0 +1,2 @@",
      "+export const a = 1;",
      "+export const b = 2;",
      "diff --git a/src/old.ts b/src/old.ts",
      "deleted file mode 100644",
      "--- a/src/old.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-export const legacy = true;",
      "-export const dead = 1;",
      "diff --git a/src/before.ts b/src/after.ts",
      "similarity index 80%",
      "rename from src/before.ts",
      "rename to src/after.ts",
      "--- a/src/before.ts",
      "+++ b/src/after.ts",
      "@@ -1,2 +1,2 @@",
      "-export const name = 'before';",
      "+export const name = 'after';"
      ," export const stable = true;"
    ].join("\n");

    const parsed = parseUnifiedDiff(diff);
    expect(parsed.files).toHaveLength(3);

    expect(parsed.files[0]!.changeType).toBe("added");
    expect(parsed.files[0]!.oldPath).toBeNull();
    expect(parsed.files[0]!.newPath).toBe("src/new.ts");
    expect(parsed.files[0]!.addedLines).toEqual([1, 2]);

    expect(parsed.files[1]!.changeType).toBe("deleted");
    expect(parsed.files[1]!.oldPath).toBe("src/old.ts");
    expect(parsed.files[1]!.newPath).toBeNull();
    expect(parsed.files[1]!.path).toBe("src/old.ts");
    expect(parsed.files[1]!.addedLines).toEqual([]);
    expect(parsed.files[1]!.deletedLines).toEqual([1, 2]);

    expect(parsed.files[2]!.changeType).toBe("renamed");
    expect(parsed.files[2]!.oldPath).toBe("src/before.ts");
    expect(parsed.files[2]!.newPath).toBe("src/after.ts");
    expect(parsed.files[2]!.path).toBe("src/after.ts");
    expect(parsed.files[2]!.addedLines).toEqual([1]);
  });

  it("handles multiple hunks in a single file accurately", () => {
    const diff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,2 +1,3 @@",
      " import a from 'a';",
      "+import b from 'b';",
      " const x = 1;",
      "@@ -20,2 +21,3 @@",
      " function run() {",
      "+  eval(input);",
      " }"
    ].join("\n");

    const parsed = parseUnifiedDiff(diff);
    const file = parsed.files[0]!;
    expect(file.hunks).toHaveLength(2);
    expect(file.addedLines).toEqual([2, 22]);
    expect(getChangedNewLineSet(file).has(22)).toBe(true);
    expect(getHunkNewLineRanges(file)).toEqual([
      { start: 1, end: 3 },
      { start: 21, end: 23 }
    ]);
  });

  it("handles empty diffs, empty added files, binary files, and no-newline markers safely", () => {
    const empty = parseUnifiedDiff("   \n ");
    expect(empty.files).toEqual([]);
    expect(empty.stats).toEqual({
      filesChanged: 0,
      additions: 0,
      deletions: 0
    });

    const specialDiff = [
      "diff --git a/empty.ts b/empty.ts",
      "new file mode 100644",
      "index 0000000..e69de29",
      "diff --git a/logo.png b/logo.png",
      "new file mode 100644",
      "Binary files /dev/null and b/logo.png differ",
      "diff --git a/note.txt b/note.txt",
      "--- a/note.txt",
      "+++ b/note.txt",
      "@@ -1 +1 @@",
      "-old",
      "\\ No newline at end of file",
      "+new",
      "\\ No newline at end of file"
    ].join("\n");

    const parsed = parseUnifiedDiff(specialDiff);
    expect(parsed.files).toHaveLength(3);
    expect(parsed.files[0]!.isEmpty).toBe(true);
    expect(parsed.files[1]!.isBinary).toBe(true);
    expect(parsed.files[2]!.addedLines).toEqual([1]);
  });

  it("rejects malformed diffs gracefully with DiffParseError", () => {
    expect(() => parseUnifiedDiff("just some random text")).toThrow(
      DiffParseError
    );

    const badHunk = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ invalid hunk @@"
    ].join("\n");
    expect(() => parseUnifiedDiff(badHunk)).toThrow(DiffParseError);

    const truncatedHunk = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,3 +1,3 @@",
      "+only one line"
    ].join("\n");
    expect(() => parseUnifiedDiff(truncatedHunk)).toThrow(DiffParseError);
  });
});
