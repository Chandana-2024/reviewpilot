import { describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "../analyzers/types.js";
import { reviewRepositoryDiff } from "../pipeline/repository-review.js";

describe("unified repository PR diff review pipeline", () => {
  const files: Record<string, string> = {
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true
      }
    }),
    "package.json": JSON.stringify({ name: "demo-app", version: "1.0.0" }),
    "package-lock.json": JSON.stringify({ lockfileVersion: 3 }),
    "src/types.ts": "export interface ChargeInput { amount: number; }",
    "src/api/payments/checkout.ts": [
      "import type { ChargeInput } from '../../types.js';",
      "const unusedOld = 1;",
      "export function chargeCard(input: ChargeInput, rawExpr: string): number {",
      "  eval(rawExpr);",
      "  return input.amount;",
      "}"
    ].join("\n"),
    "dist/bundle.js": "eval('ignored');",
    "node_modules/pkg/index.js": "eval('ignored');"
  };

  const diff = [
    "diff --git a/src/api/payments/checkout.ts b/src/api/payments/checkout.ts",
    "--- a/src/api/payments/checkout.ts",
    "+++ b/src/api/payments/checkout.ts",
    "@@ -3,3 +3,4 @@ export function chargeCard(input: ChargeInput, rawExpr: string): number {",
    " export function chargeCard(input: ChargeInput, rawExpr: string): number {",
    "+  eval(rawExpr);",
    "   return input.amount;",
    " }",
    "diff --git a/dist/bundle.js b/dist/bundle.js",
    "--- a/dist/bundle.js",
    "+++ b/dist/bundle.js",
    "@@ -1 +1 @@",
    "-old",
    "+eval('ignored');"
  ].join("\n");

  it("executes the full multi-file pipeline, filters dist/, checks changed lines, and handles partial analyzer failure", async () => {
    const missingSemgrep: CommandRunner = vi.fn(async () => ({
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      notFound: true
    }));

    const osvWithVuln: CommandRunner = vi.fn(async () => ({
      exitCode: 1,
      stdout: JSON.stringify({
        results: [
          {
            source: { path: "package-lock.json" },
            packages: [
              {
                package: { name: "express", version: "4.17.0" },
                vulnerabilities: [
                  {
                    id: "GHSA-rv95-896h-c2vc",
                    summary: "Open Redirect in express",
                    aliases: ["CVE-2024-29041"],
                    database_specific: { severity: "MEDIUM" }
                  }
                ]
              }
            ]
          }
        ]
      }),
      stderr: "",
      timedOut: false,
      notFound: false
    }));

    const result = await reviewRepositoryDiff(
      {
        repositoryId: "org/reviewpilot-demo",
        pullRequestId: 7,
        baseSha: "abc1234",
        headSha: "def5678",
        diff,
        files,
        config: {
          reviewMode: "changed-lines",
          analyzers: {
            semgrep: { enabled: true, runner: missingSemgrep },
            osvScanner: { enabled: true, runner: osvWithVuln }
          }
        }
      },
      {
        aiReviewer: async ({ filename }) => ({
          status: "completed",
          message: "ok",
          findings: [
            {
              id: "ai-1",
              filePath: filename,
              ruleId: "AI-INJECTION",
              title: "Untrusted expression execution",
              severity: "Critical",
              confidence: 0.94,
              line: 4,
              column: 3,
              evidence: "eval(rawExpr);",
              explanation: "Arbitrary code execution on payment route.",
              suggestion: "Remove eval.",
              category: "security",
              source: "ai",
              verificationStatus: "verified"
            }
          ]
        })
      }
    );

    expect(result.repositoryId).toBe("org/reviewpilot-demo");
    expect(result.pullRequestId).toBe(7);
    expect(result.skippedFiles.map((s) => s.path)).toEqual(["dist/bundle.js"]);
    expect(result.fileStatuses[0]!.status).toBe("reviewed");
    expect(result.preExistingFindingsCount).toBe(1); // unusedOld on line 2 excluded in changed-lines mode

    // Semgrep unavailable did not crash the review; OSV-Scanner succeeded
    const semgrepStatus = result.analyzerStatuses.find(
      (a) => a.analyzer === "semgrep"
    );
    const osvStatus = result.analyzerStatuses.find(
      (a) => a.analyzer === "osv-scanner"
    );
    const tsStatus = result.analyzerStatuses.find(
      (a) => a.analyzer === "typescript"
    );
    expect(semgrepStatus?.status).toBe("unavailable");
    expect(osvStatus?.status).toBe("completed");
    expect(tsStatus?.status).toBe("completed");
    expect(result.codeStrength.dimensions.typeSafety.status).toBe("measured");

    expect(result.prRisk).toBe("Critical");
    expect(result.contextSummaries).toHaveLength(1);
    expect(
      result.findings.some((f) => f.ruleId === "OSV-GHSA-RV95-896H-C2VC")
    ).toBe(true);
    expect(
      result.findings.some((f) => f.ruleId === "SEC-DYNAMIC-EVAL")
    ).toBe(true);
  });

  it("handles AI reviewer failure gracefully without failing the pipeline", async () => {
    const result = await reviewRepositoryDiff(
      {
        diff,
        files
      },
      {
        aiReviewer: async () => {
          throw new Error("Groq failure gsk_secret123456");
        }
      }
    );

    expect(result.aiReviewStatus).toBe("unavailable");
    expect(result.findings.some((f) => f.ruleId === "SEC-DYNAMIC-EVAL")).toBe(
      true
    );
    expect(JSON.stringify(result)).not.toContain("gsk_secret123456");
  });

  it("forwards npm-shrinkwrap.json and nested workspace lockfiles to dependency scanners while excluding ignored directories and isolating thrown scanner errors", async () => {
    const osvWithNestedVuln: CommandRunner = vi.fn(async () => ({
      exitCode: 1,
      stdout: JSON.stringify({
        results: [
          {
            source: { path: "apps/api/pnpm-lock.yaml" },
            packages: [
              {
                package: { name: "ws", version: "7.0.0" },
                vulnerabilities: [
                  {
                    id: "GHSA-3h5v-q93c-6h6q",
                    summary: "DoS in ws",
                    database_specific: { severity: "HIGH" }
                  }
                ]
              }
            ]
          }
        ]
      }),
      stderr: "",
      timedOut: false,
      notFound: false
    }));

    const crashingSemgrep: CommandRunner = vi.fn(async () => {
      throw new Error("unexpected crash gsk_secret_token");
    });

    const result = await reviewRepositoryDiff({
      diff,
      files: {
        ...files,
        "npm-shrinkwrap.json": JSON.stringify({ lockfileVersion: 3 }),
        "apps/api/pnpm-lock.yaml": "lockfileVersion: '9.0'",
        "node_modules/nested/package-lock.json": JSON.stringify({
          lockfileVersion: 3
        })
      },
      config: {
        analyzers: {
          semgrep: { enabled: true, runner: crashingSemgrep },
          osvScanner: { enabled: true, runner: osvWithNestedVuln }
        }
      }
    });

    const semgrepStatus = result.analyzerStatuses.find(
      (a) => a.analyzer === "semgrep"
    );
    const osvStatus = result.analyzerStatuses.find(
      (a) => a.analyzer === "osv-scanner"
    );
    expect(semgrepStatus?.status).toBe("error");
    expect(semgrepStatus?.reason).not.toContain("gsk_secret_token");
    expect(osvStatus?.status).toBe("completed");
    expect(osvStatus?.findingCount).toBe(1);
    expect(
      result.findings.some((f) => f.filePath === "apps/api/pnpm-lock.yaml")
    ).toBe(true);
  });
});
