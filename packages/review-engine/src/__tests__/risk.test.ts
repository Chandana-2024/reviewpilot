import { describe, expect, it } from "vitest";
import { assessBlastRadius, calculatePrRisk } from "../risk.js";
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
});
