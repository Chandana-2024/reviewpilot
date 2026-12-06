import { describe, expect, it } from "vitest";
import { retrieveAstContext } from "../context/index.js";

describe("AST-based context retrieval (ts-morph)", () => {
  const sampleRepo: Record<string, string> = {
    "src/types/user.ts": [
      "export interface UserProfile {",
      "  id: string;",
      "  role: 'admin' | 'member';",
      "}",
      "export type AuthResult = { ok: boolean; user?: UserProfile };"
    ].join("\n"),
    "src/utils/hash.ts": [
      "export function verifyDigest(raw: string, expected: string): boolean {",
      "  return raw === expected;",
      "}"
    ].join("\n"),
    "src/auth/login.ts": [
      "import { verifyDigest } from '../utils/hash.js';",
      "import type { AuthResult, UserProfile } from '../types/user.js';",
      "import { externalCheck } from 'missing-auth-sdk';",
      "",
      "export const AUTH_VERSION = 1;",
      "",
      "export class SessionService {",
      "  issueToken(user: UserProfile): string {",
      "    return user.id;",
      "  }",
      "}",
      "",
      "export function authenticate(token: string, expected: string): AuthResult {",
      "  const valid = verifyDigest(token, expected);",
      "  return { ok: valid };",
      "}"
    ].join("\n"),
    "src/api/controller.ts": [
      "import { authenticate } from '../auth/login.js';",
      "",
      "export function handleLoginRequest(token: string) {",
      "  return authenticate(token, 'expected-hash');",
      "}"
    ].join("\n"),
    "src/auth/login.test.ts": [
      "import { authenticate } from './login.js';",
      "export const testCase = () => authenticate('a', 'a');"
    ].join("\n"),
    "node_modules/missing-auth-sdk/index.ts": [
      "export function externalCheck() { return true; }"
    ].join("\n")
  };

  it("retrieves imports, exports, classes, types, callers, callees, and related tests while skipping ignored paths", () => {
    const ctx = retrieveAstContext({
      targetFilePath: "src/auth/login.ts",
      files: sampleRepo,
      changedLines: [14]
    });

    expect(ctx.skippedFilesCount).toBeGreaterThanOrEqual(1);
    expect(ctx.unresolvedImports).toContain("missing-auth-sdk");
    expect(ctx.imports.some((i) => i.resolvedPath === "src/utils/hash.ts")).toBe(
      true
    );

    expect(
      ctx.exportedFunctions.some(
        (fn) => fn.name === "authenticate" && fn.touchesChangedLines
      )
    ).toBe(true);
    expect(ctx.classes.some((c) => c.name === "SessionService")).toBe(true);
    expect(ctx.interfaces.some((i) => i.name === "UserProfile")).toBe(true);
    expect(ctx.typeAliases.some((t) => t.name === "AuthResult")).toBe(true);
    expect(ctx.variables.some((v) => v.name === "AUTH_VERSION")).toBe(true);

    expect(
      ctx.callees.some(
        (c) =>
          c.calleeFilePath === "src/utils/hash.ts" &&
          c.calleeName === "verifyDigest"
      )
    ).toBe(true);
    expect(
      ctx.callers.some(
        (c) =>
          c.callerFilePath === "src/api/controller.ts" &&
          c.callerName === "handleLoginRequest"
      )
    ).toBe(true);
    expect(
      ctx.relatedTests.some((t) => t.filePath === "src/auth/login.test.ts")
    ).toBe(true);
    expect(ctx.limitations.length).toBeGreaterThan(0);
  });

  it("flags dynamic imports and reflection honestly in limitations", () => {
    const ctx = retrieveAstContext({
      targetFilePath: "src/dynamic.ts",
      files: {
        "src/dynamic.ts": [
          "export async function load(name: string) {",
          "  const mod = await import(name);",
          "  return Reflect.get(mod, 'run');",
          "}"
        ].join("\n")
      },
      changedLines: [2]
    });

    expect(ctx.hasDynamicImportsOrReflection).toBe(true);
    expect(
      ctx.limitations.some((l) => l.toLowerCase().includes("dynamic"))
    ).toBe(true);
  });

  it("handles missing target files and path traversal safely", () => {
    const traversal = retrieveAstContext({
      targetFilePath: "../secret.ts",
      files: sampleRepo
    });
    expect(traversal.analyzedFilesCount).toBe(0);
    expect(traversal.limitations[0]).toMatch(/path safety/i);
  });
});
