import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Finding } from "@review-bot/review-engine";
import { buildApp } from "../app.js";

const {
  mockReviewWithAi,
  mockValidateAiEvidence,
  mockVerifyAiFindings
} = vi.hoisted(() => ({
  mockReviewWithAi: vi.fn(),
  mockValidateAiEvidence: vi.fn(),
  mockVerifyAiFindings: vi.fn()
}));

vi.mock("../ai-review.js", () => ({
  reviewWithAi: mockReviewWithAi
}));

vi.mock("../ai-evidence-validator.js", () => ({
  validateAiEvidence: mockValidateAiEvidence
}));

vi.mock("../ai-verifier.js", () => ({
  verifyAiFindings: mockVerifyAiFindings
}));

describe("Phase 1 review API pipeline", () => {
  let app: FastifyInstance | undefined;

  beforeEach(() => {
    vi.stubEnv("GROQ_API_KEY", "");
    vi.stubEnv("REVIEW_MIN_CONFIDENCE", "");
    vi.stubEnv("REVIEW_MAX_COMMENTS", "");

    mockReviewWithAi.mockReset();
    mockValidateAiEvidence.mockReset();
    mockVerifyAiFindings.mockReset();
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.unstubAllEnvs();
  });

  it("recalculates final prRisk after merging verified AI Critical findings", async () => {
    vi.stubEnv("GROQ_API_KEY", "gsk_test_key_123456");

    const aiCritical: Finding = {
      id: "ai-AUTH-BYPASS-1",
      filePath: "src/auth/login.ts",
      ruleId: "AI-AUTH-BYPASS",
      title: "Authentication check always bypassed",
      severity: "Critical",
      confidence: 0.94,
      line: 2,
      column: 3,
      evidence: "return true;",
      explanation: "Auth always succeeds regardless of password.",
      suggestion: "Verify password hash before returning true.",
      category: "security",
      source: "ai"
    };

    mockReviewWithAi.mockResolvedValue([aiCritical]);
    mockValidateAiEvidence.mockReturnValue({
      accepted: [aiCritical],
      ambiguous: [],
      rejected: []
    });
    mockVerifyAiFindings.mockResolvedValue([
      { ...aiCritical, verificationStatus: "verified" }
    ]);

    app = await buildApp();

    const response = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: {
        filename: "src/auth/login.ts",
        code: "export function authenticate() {\n  return true;\n}"
      }
    });

    const body = response.json();
    expect(response.statusCode).toBe(200);
    expect(body.prRisk).toBe("Critical");
    expect(body.codeStrength).toBeDefined();
    expect(body.codeStrength.dimensions.security.score).toBeLessThan(100);
    expect(body.codeStrength.dimensions.testing.status).toBe("unavailable");
  });

  it("filters low-confidence AI findings while preserving deterministic findings", async () => {
    vi.stubEnv("GROQ_API_KEY", "gsk_test_key_123456");
    vi.stubEnv("REVIEW_MIN_CONFIDENCE", "0.75");

    const lowConfidenceAi: Finding = {
      id: "ai-low-1",
      ruleId: "AI-SPECULATIVE",
      title: "Speculative issue",
      severity: "Medium",
      confidence: 0.4,
      line: 1,
      column: 1,
      evidence: "const api_key = \"super-secret-value-123\";",
      explanation: "Speculative.",
      suggestion: "Check.",
      source: "ai"
    };

    mockReviewWithAi.mockResolvedValue([lowConfidenceAi]);
    mockValidateAiEvidence.mockReturnValue({
      accepted: [lowConfidenceAi],
      ambiguous: [],
      rejected: []
    });
    mockVerifyAiFindings.mockResolvedValue([
      { ...lowConfidenceAi, verificationStatus: "verified" }
    ]);

    app = await buildApp();

    const response = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: {
        filename: "src/config.ts",
        code: 'export const api_key = "super-secret-value-123";'
      }
    });

    const body = response.json();
    expect(response.statusCode).toBe(200);
    // Deterministic SEC-POSSIBLE-HARDCODED-SECRET (confidence 0.62 < 0.75) is still preserved
    expect(
      body.findings.some(
        (f: Finding) => f.ruleId === "SEC-POSSIBLE-HARDCODED-SECRET"
      )
    ).toBe(true);
    // Low-confidence AI finding was filtered out
    expect(
      body.findings.some((f: Finding) => f.id === "ai-low-1")
    ).toBe(false);
    expect(body.findingStats.filteredByConfidenceCount).toBe(1);
    expect(body.aiReviewMessage).toContain("Added 0 verified finding");
  });

  it("applies ranked comment cap while preserving complete allFindings and accurate risk", async () => {
    vi.stubEnv("REVIEW_MAX_COMMENTS", "1");

    app = await buildApp();

    const response = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: {
        filename: "src/api/payments/checkout.ts",
        code: [
          "const unusedVar = 123;",
          "export function run(el: HTMLElement, expr: string) {",
          "  el.innerHTML = expr;",
          "  return eval(expr);",
          "}"
        ].join("\n")
      }
    });

    const body = response.json();
    expect(response.statusCode).toBe(200);
    expect(body.findings).toHaveLength(1);
    expect(body.findings[0].ruleId).toBe("SEC-DYNAMIC-EVAL");
    expect(body.allFindings.length).toBeGreaterThanOrEqual(3);
    expect(body.findingStats.truncated).toBe(true);
    expect(body.findingStats.omittedCount).toBe(
      body.allFindings.length - 1
    );
    expect(body.prRisk).toBe("Critical");
  });

  it("handles invalid confidence and comment cap env settings safely without crashing", async () => {
    vi.stubEnv("REVIEW_MIN_CONFIDENCE", "invalid");
    vi.stubEnv("REVIEW_MAX_COMMENTS", "-10");

    app = await buildApp();

    const response = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: {
        filename: "src/example.ts",
        code: "export const value = eval('1 + 1');"
      }
    });

    const body = response.json();
    expect(response.statusCode).toBe(200);
    expect(body.findings.length).toBeGreaterThan(0);
    expect(body.findingStats.maxComments).toBe(25);
  });

  it("deduplicates AI findings matching deterministic findings and computes accurate counts", async () => {
    vi.stubEnv("GROQ_API_KEY", "gsk_test_key_123456");

    const dupAi: Finding = {
      id: "ai-dup-eval",
      ruleId: "AI-EVAL-EXECUTION",
      title: "Unsafe eval call",
      severity: "High",
      confidence: 0.93,
      line: 1,
      column: 8,
      evidence: "eval(userInput)",
      explanation: "Dangerous eval.",
      suggestion: "Avoid eval.",
      category: "security",
      source: "ai"
    };

    mockReviewWithAi.mockResolvedValue([dupAi]);
    mockValidateAiEvidence.mockReturnValue({
      accepted: [dupAi],
      ambiguous: [],
      rejected: []
    });
    mockVerifyAiFindings.mockResolvedValue([
      { ...dupAi, verificationStatus: "verified" }
    ]);

    app = await buildApp();

    const response = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: {
        filename: "src/example.js",
        code: "return eval(userInput);"
      }
    });

    const body = response.json();
    expect(response.statusCode).toBe(200);
    expect(
      body.findings.filter((f: Finding) => f.line === 1)
    ).toHaveLength(1);
    expect(body.findings[0].source).toBe("deterministic");
    expect(body.findingStats.duplicatesRemovedCount).toBe(1);
    expect(body.aiReviewMessage).toContain("Added 0 verified finding");
  });
});
