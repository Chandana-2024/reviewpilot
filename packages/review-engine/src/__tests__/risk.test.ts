import { describe, expect, it } from "vitest";
import {
  assessBlastRadius,
  assessLimitedConfidence,
  calculatePrRisk
} from "../risk.js";
import type { Finding } from "../types.js";

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "f-1",
    ruleId: "TEST-RULE",
    title: "Test finding",
    severity: "Medium",
    confidence: 0.85,
    line: 1,
    column: 1,
    evidence: "code()",
    explanation: "Test explanation",
    suggestion: "Test suggestion",
    source: "deterministic",
    ...overrides
  };
}

describe("assessBlastRadius", () => {
  it("elevates paths touching multiple critical domains to critical", () => {
    const result = assessBlastRadius({
      filename: "src/api/payments/checkout.ts"
    });
    expect(result.level).toBe("critical");
    expect(result.matchedDomains).toContain("public-api");
    expect(result.matchedDomains).toContain("payment");
  });

  it("elevates authentication, authorization, and sensitive data paths to high", () => {
    expect(assessBlastRadius({ filename: "src/auth/login.ts" }).level).toBe(
      "high"
    );
    expect(
      assessBlastRadius({ filename: "src/middleware/rbac.ts" }).level
    ).toBe("high");
    expect(
      assessBlastRadius({ filename: "src/db/customerQuery.ts" }).level
    ).toBe("high");
  });

  it("assigns low blast radius to test and fixture paths", () => {
    const result = assessBlastRadius({
      filename: "src/auth/login.test.ts"
    });
    expect(result.level).toBe("low");
    expect(result.isTestOrFixture).toBe(true);
  });

  it("respects explicit finding blastRadius overrides", () => {
    const result = assessBlastRadius({
      filename: "src/utils/helper.ts",
      finding: makeFinding({ blastRadius: "critical" })
    });
    expect(result.level).toBe("critical");
  });
});

describe("calculatePrRisk", () => {
  it("returns Low risk when there are no findings", () => {
    const risk = calculatePrRisk([], { filename: "src/index.ts" });
    expect(risk.level).toBe("Low");
    expect(risk.score).toBe(0);
  });

  it("returns Low risk for Info and minor Low lint findings", () => {
    const risk = calculatePrRisk(
      [
        makeFinding({
          ruleId: "ESLINT-@typescript-eslint/no-unused-vars",
          severity: "Low",
          confidence: 0.8
        }),
        makeFinding({
          id: "f-2",
          ruleId: "AI-INFO",
          severity: "Info",
          confidence: 0.9,
          source: "ai",
          verificationStatus: "verified"
        })
      ],
      { filename: "src/payments/checkout.ts" }
    );
    expect(risk.level).toBe("Low");
  });

  it("returns Medium risk for moderate findings or lower-confidence heuristics", () => {
    const risk = calculatePrRisk(
      [
        makeFinding({
          ruleId: "SEC-POSSIBLE-HARDCODED-SECRET",
          severity: "High",
          confidence: 0.62,
          category: "security"
        })
      ],
      { filename: "src/utils/config.ts" }
    );
    expect(risk.level).toBe("Medium");
  });

  it("returns High risk for high-confidence High severity findings in standard paths", () => {
    const risk = calculatePrRisk(
      [
        makeFinding({
          ruleId: "SEC-DYNAMIC-EVAL",
          severity: "High",
          confidence: 0.91,
          category: "security"
        })
      ],
      { filename: "src/utils/math.ts" }
    );
    expect(risk.level).toBe("High");
  });

  it("returns Critical risk for verified Critical findings", () => {
    const risk = calculatePrRisk(
      [
        makeFinding({
          ruleId: "AI-AUTH-BYPASS",
          title: "Authentication bypass",
          severity: "Critical",
          confidence: 0.92,
          source: "ai",
          category: "security",
          verificationStatus: "verified"
        })
      ],
      { filename: "src/index.ts" }
    );
    expect(risk.level).toBe("Critical");
  });

  it("returns Critical risk for high-confidence security findings on auth/payment/public-api paths", () => {
    const authRisk = calculatePrRisk(
      [
        makeFinding({
          ruleId: "SEC-DYNAMIC-EVAL",
          severity: "High",
          confidence: 0.91,
          category: "security"
        })
      ],
      { filename: "src/auth/login.ts" }
    );
    expect(authRisk.level).toBe("Critical");
    expect(authRisk.criticalDomains).toContain("authentication");

    const paymentRisk = calculatePrRisk(
      [
        makeFinding({
          ruleId: "SEC-DYNAMIC-EVAL",
          severity: "High",
          confidence: 0.91,
          category: "security"
        })
      ],
      { filename: "src/api/payments/charge.ts" }
    );
    expect(paymentRisk.level).toBe("Critical");
    expect(paymentRisk.criticalDomains).toContain("payment");
    expect(paymentRisk.criticalDomains).toContain("public-api");
  });

  it("does not arbitrarily escalate rejected or unverified AI Critical findings to Critical", () => {
    const rejected = calculatePrRisk([
      makeFinding({
        ruleId: "AI-CRIT",
        severity: "Critical",
        confidence: 0.99,
        source: "ai",
        verificationStatus: "rejected"
      })
    ]);
    expect(rejected.level).toBe("Low");

    const unavailable = calculatePrRisk([
      makeFinding({
        ruleId: "AI-CRIT",
        severity: "Critical",
        confidence: 0.95,
        source: "ai",
        verificationStatus: "unavailable"
      })
    ]);
    expect(unavailable.level).not.toBe("Critical");
  });

  it("handles unknown confidence conservatively without arbitrary Critical escalation", () => {
    const unknownAi = calculatePrRisk([
      makeFinding({
        ruleId: "AI-CRIT",
        severity: "Critical",
        confidence: null,
        source: "ai",
        verificationStatus: "verified"
      })
    ]);
    expect(unknownAi.level).toBe("High");
  });

  it("never downgrades a verified Critical finding to Medium when confidence is low or unknown", () => {
    const lowConf = calculatePrRisk([
      makeFinding({
        ruleId: "AI-CRIT-LOW",
        severity: "Critical",
        confidence: 0.2,
        source: "ai",
        verificationStatus: "verified"
      })
    ]);
    expect(lowConf.level).toBe("High");
    expect(lowConf.hasUncertainCriticalGate).toBe(true);
    expect(lowConf.uncertaintyReasons?.some((r) => /low\/uncertain/i.test(r))).toBe(true);

    const detLowConf = calculatePrRisk([
      makeFinding({
        ruleId: "DET-CRIT-LOW",
        severity: "Critical",
        confidence: 0.1,
        source: "deterministic"
      })
    ]);
    expect(detLowConf.level).toBe("High");
    expect(detLowConf.hasUncertainCriticalGate).toBe(true);
  });

  it("builds standardized limited-confidence notices for missing evidence, unavailable tools, and incomplete checks", () => {
    const full = assessLimitedConfidence({
      findings: [makeFinding({ evidence: "eval(x)" })],
      aiReviewStatus: "completed",
      analyzerStatuses: [{ analyzer: "semgrep", status: "completed" }],
      typeCheckIncompleteReasons: [],
      snapshotWarnings: [],
      unmeasuredDimensions: []
    });
    expect(full.active).toBe(false);
    expect(full.reasons).toHaveLength(0);

    const limited = assessLimitedConfidence({
      findings: [
        makeFinding({ evidence: "" }),
        makeFinding({
          id: "ai-u",
          source: "ai",
          verificationStatus: "uncertain"
        })
      ],
      aiReviewStatus: "unavailable",
      analyzerStatuses: [
        { analyzer: "semgrep", status: "unavailable", reason: "Docker missing" },
        { analyzer: "gitleaks", status: "error", reason: "Timeout" }
      ],
      typeCheckIncompleteReasons: ["tsconfig-missing", "external-modules-skipped"],
      snapshotWarnings: ["Skipped lockfile due to budget."],
      unmeasuredDimensions: ["testing", "performance"]
    });
    expect(limited.active).toBe(true);
    const codes = new Set(limited.reasons.map((r) => r.code));
    expect(codes.has("ai_unavailable")).toBe(true);
    expect(codes.has("analyzer_unavailable")).toBe(true);
    expect(codes.has("analyzer_failed")).toBe(true);
    expect(codes.has("typecheck_incomplete")).toBe(true);
    expect(codes.has("snapshot_truncated")).toBe(true);
    expect(codes.has("missing_evidence")).toBe(true);
    expect(codes.has("uncertain_findings")).toBe(true);
    expect(codes.has("unmeasured_dimensions")).toBe(true);
  });
});
