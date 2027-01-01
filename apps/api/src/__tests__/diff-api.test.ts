import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Finding } from "@review-bot/review-engine";
import { buildApp } from "../app.js";

const {
  mockReviewWithAi,
  mockValidateAiEvidence,
  mockVerifyAiFindings,
  mockReviewRepositoryDiffOverride
} = vi.hoisted(() => ({
  mockReviewWithAi: vi.fn(),
  mockValidateAiEvidence: vi.fn(),
  mockVerifyAiFindings: vi.fn(),
  mockReviewRepositoryDiffOverride: {
    fn: null as null | ((...args: unknown[]) => unknown)
  }
}));

vi.mock("@review-bot/review-engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@review-bot/review-engine")>();
  return {
    ...actual,
    reviewRepositoryDiff: (...args: unknown[]) =>
      mockReviewRepositoryDiffOverride.fn
        ? mockReviewRepositoryDiffOverride.fn(...args)
        : actual.reviewRepositoryDiff(
            ...(args as Parameters<typeof actual.reviewRepositoryDiff>)
          )
  };
});

vi.mock("../ai-review.js", () => ({
  reviewWithAi: mockReviewWithAi
}));

vi.mock("../ai-evidence-validator.js", () => ({
  validateAiEvidence: mockValidateAiEvidence
}));

vi.mock("../ai-verifier.js", () => ({
  verifyAiFindings: mockVerifyAiFindings
}));

describe("POST /api/review/diff", () => {
  let app: FastifyInstance | undefined;

  const sampleFiles: Record<string, string> = {
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true
      }
    }),
    "src/auth/session.ts": [
      "export function verifySession(token: string, expr: string): boolean {",
      "  const ok = eval(expr);",
      "  return Boolean(ok && token);",
      "}"
    ].join("\n"),
    "dist/compiled.js": "eval('skip');"
  };

  const sampleDiff = [
    "diff --git a/src/auth/session.ts b/src/auth/session.ts",
    "--- a/src/auth/session.ts",
    "+++ b/src/auth/session.ts",
    "@@ -1,3 +1,4 @@ export function verifySession(token: string, expr: string): boolean {",
    " export function verifySession(token: string, expr: string): boolean {",
    "+  const ok = eval(expr);",
    "   return Boolean(ok && token);",
    " }",
    "diff --git a/dist/compiled.js b/dist/compiled.js",
    "--- a/dist/compiled.js",
    "+++ b/dist/compiled.js",
    "@@ -1 +1 @@",
    "-old",
    "+eval('skip');"
  ].join("\n");

  beforeEach(() => {
    vi.stubEnv("GROQ_API_KEY", "");
    mockReviewWithAi.mockReset();
    mockValidateAiEvidence.mockReset();
    mockVerifyAiFindings.mockReset();
    mockReviewRepositoryDiffOverride.fn = null;
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.unstubAllEnvs();
  });

  it("reviews a multi-file PR diff, skips dist/, retrieves context, and calculates risk + Code Strength", async () => {
    app = await buildApp();

    const res = await app.inject({
      method: "POST",
      url: "/api/review/diff",
      payload: {
        repositoryId: "Chandana-2024/reviewpilot",
        pullRequestId: 12,
        baseSha: "1111aaaa",
        headSha: "2222bbbb",
        diff: sampleDiff,
        files: sampleFiles
      }
    });

    const body = res.json();
    expect(res.statusCode).toBe(200);
    expect(body.prRisk).toBe("Critical");
    expect(body.codeStrength).toBeDefined();
    expect(body.skippedFiles.map((s: { path: string }) => s.path)).toEqual([
      "dist/compiled.js"
    ]);
    expect(body.fileStatuses).toHaveLength(1);
    expect(body.contextSummaries).toHaveLength(1);
    expect(
      body.findings.some((f: Finding) => f.ruleId === "SEC-DYNAMIC-EVAL")
    ).toBe(true);
    expect(body.aiReviewStatus).toBe("skipped");
  });

  it("integrates context-aware AI review when GROQ_API_KEY is configured", async () => {
    vi.stubEnv("GROQ_API_KEY", "gsk_test_key_diff");

    const aiFinding: Finding = {
      id: "ai-auth-1",
      filePath: "src/auth/session.ts",
      ruleId: "AI-AUTH-BYPASS",
      title: "Session validation evaluates untrusted expression",
      severity: "Critical",
      confidence: 0.95,
      line: 2,
      column: 14,
      evidence: "eval(expr)",
      explanation: "Untrusted eval in session verification.",
      suggestion: "Remove eval.",
      category: "security",
      source: "ai"
    };

    mockReviewWithAi.mockResolvedValue([aiFinding]);
    mockValidateAiEvidence.mockReturnValue({
      accepted: [aiFinding],
      ambiguous: [],
      rejected: []
    });
    mockVerifyAiFindings.mockResolvedValue([
      { ...aiFinding, verificationStatus: "verified" }
    ]);

    app = await buildApp();

    const res = await app.inject({
      method: "POST",
      url: "/api/review/diff",
      payload: {
        diff: sampleDiff,
        files: sampleFiles
      }
    });

    const body = res.json();
    expect(res.statusCode).toBe(200);
    expect(body.aiReviewStatus).toBe("completed");
    expect(mockReviewWithAi).toHaveBeenCalledTimes(1);
    expect(mockReviewWithAi.mock.calls[0]![2]).toHaveProperty("contextPackage");
  });

  it("rejects path traversal in files map and malformed diffs with HTTP 400", async () => {
    app = await buildApp();

    const traversalRes = await app.inject({
      method: "POST",
      url: "/api/review/diff",
      payload: {
        diff: sampleDiff,
        files: {
          "../../etc/passwd": "root:x:0:0"
        }
      }
    });
    expect(traversalRes.statusCode).toBe(400);

    const badDiffRes = await app.inject({
      method: "POST",
      url: "/api/review/diff",
      payload: {
        diff: "this is not a unified diff",
        files: { "src/a.ts": "const x = 1;" }
      }
    });
    expect(badDiffRes.statusCode).toBe(400);
    expect(badDiffRes.json().error).toMatch(/malformed/i);
  });

  it("reports aiReviewStatus as unavailable when AI verification is unavailable on PR diff", async () => {
    vi.stubEnv("GROQ_API_KEY", "gsk_test_key_diff");

    const aiFinding: Finding = {
      id: "ai-auth-unavail",
      filePath: "src/auth/session.ts",
      ruleId: "AI-AUTH-BYPASS",
      title: "Session validation evaluates untrusted expression",
      severity: "Critical",
      confidence: 0.95,
      line: 2,
      column: 14,
      evidence: "eval(expr)",
      explanation: "Untrusted eval in session verification.",
      suggestion: "Remove eval.",
      category: "security",
      source: "ai"
    };

    mockReviewWithAi.mockResolvedValue([aiFinding]);
    mockValidateAiEvidence.mockReturnValue({
      accepted: [aiFinding],
      ambiguous: [],
      rejected: []
    });
    mockVerifyAiFindings.mockResolvedValue([
      {
        ...aiFinding,
        verificationStatus: "unavailable",
        rejectionReason: "Verifier service unavailable"
      }
    ]);

    app = await buildApp();

    const res = await app.inject({
      method: "POST",
      url: "/api/review/diff",
      payload: {
        diff: sampleDiff,
        files: sampleFiles
      }
    });

    const body = res.json();
    expect(res.statusCode).toBe(200);
    expect(body.aiReviewStatus).toBe("unavailable");
    expect(body.findings.some((f: Finding) => f.id === aiFinding.id)).toBe(
      false
    );
  });

  it("returns HTTP 500 for unexpected internal errors during PR diff review", async () => {
    mockReviewRepositoryDiffOverride.fn = () => {
      throw new Error("unexpected engine failure gsk_secret_value");
    };

    app = await buildApp();

    const res = await app.inject({
      method: "POST",
      url: "/api/review/diff",
      payload: {
        diff: sampleDiff,
        files: sampleFiles
      }
    });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "Internal server error" });
  });
});
