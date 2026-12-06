import { describe, expect, it } from "vitest";
import {
  buildContextPackage,
  retrieveAstContext,
  type TokenEstimator
} from "../context/index.js";
import { parseUnifiedDiff } from "../diff/index.js";

describe("context builder and token budget", () => {
  const repoFiles: Record<string, string> = {
    "src/types.ts": [
      "export interface PaymentRequest {",
      "  amount: number;",
      "  currency: string;",
      "}"
    ].join("\n"),
    "src/pay.ts": [
      "import type { PaymentRequest } from './types.js';",
      "const STRIPE_KEY = 'sk-live-supersecretvalue99999';",
      "export function charge(req: PaymentRequest) {",
      "  return req.amount * 100;",
      "}"
    ].join("\n"),
    "src/pay.test.ts": [
      "import { charge } from './pay.js';",
      "export const ok = charge({ amount: 10, currency: 'USD' });"
    ].join("\n")
  };

  const diff = [
    "diff --git a/src/pay.ts b/src/pay.ts",
    "--- a/src/pay.ts",
    "+++ b/src/pay.ts",
    "@@ -2,4 +2,4 @@",
    " const STRIPE_KEY = 'sk-live-supersecretvalue99999';",
    " export function charge(req: PaymentRequest) {",
    "-  return req.amount;",
    "+  return req.amount * 100;",
    " }"
  ].join("\n");

  const changedFile = parseUnifiedDiff(diff).files[0]!;

  it("prioritizes changed code, deduplicates, enforces token budget, and tracks included/excluded", () => {
    const ast = retrieveAstContext({
      targetFilePath: "src/pay.ts",
      files: repoFiles,
      changedLines: [4]
    });

    const tightPkg = buildContextPackage({
      changedFile,
      sourceCode: repoFiles["src/pay.ts"]!,
      astContext: ast,
      options: { tokenBudget: 95 }
    });

    expect(tightPkg.estimatedTokens).toBeLessThanOrEqual(95);
    expect(tightPkg.included.length).toBeGreaterThanOrEqual(1);
    expect(tightPkg.included[0]!.kind).toBe("changed-code");
    expect(tightPkg.excluded.some((e) => e.reason === "token-budget")).toBe(
      true
    );
  });

  it("never exposes discovered or pattern-matched secrets in included context", () => {
    const ast = retrieveAstContext({
      targetFilePath: "src/pay.ts",
      files: repoFiles,
      changedLines: [4]
    });

    const pkg = buildContextPackage({
      changedFile,
      sourceCode: repoFiles["src/pay.ts"]!,
      astContext: ast,
      options: {
        tokenBudget: 4000,
        secretFindings: [
          {
            filePath: "src/pay.ts",
            line: 2,
            ruleId: "SEC-POSSIBLE-HARDCODED-SECRET",
            category: "security"
          }
        ]
      }
    });

    const serialized = JSON.stringify(pkg.included);
    expect(serialized).not.toContain("sk-live-supersecretvalue99999");
    expect(pkg.redactedSecretsCount).toBeGreaterThan(0);
  });

  it("supports pluggable custom token estimators", () => {
    const customEstimator: TokenEstimator = {
      name: "word-estimator",
      estimateTokens: (text) => text.trim().split(/\s+/).filter(Boolean).length
    };

    const pkg = buildContextPackage({
      changedFile,
      sourceCode: repoFiles["src/pay.ts"]!,
      options: {
        tokenBudget: 500,
        estimator: customEstimator
      }
    });

    expect(pkg.estimatorName).toBe("word-estimator");
    expect(pkg.estimatedTokens).toBeGreaterThan(0);
  });
});
