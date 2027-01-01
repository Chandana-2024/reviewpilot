
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import type { FastifyInstance } from "fastify";
import type { Finding } from "@review-bot/review-engine";
import { buildApp } from "./app.js";

// Shared mocks for the dynamically imported AI modules.
const {
  mockReviewWithAi,
  mockValidateAiEvidence,
  mockVerifyAiFindings
} = vi.hoisted(() => ({
  mockReviewWithAi: vi.fn(),
  mockValidateAiEvidence: vi.fn(),
  mockVerifyAiFindings: vi.fn()
}));

vi.mock("./ai-review.js", () => ({
  reviewWithAi: mockReviewWithAi
}));

vi.mock("./ai-evidence-validator.js", () => ({
  validateAiEvidence: mockValidateAiEvidence
}));

vi.mock("./ai-verifier.js", () => ({
  verifyAiFindings: mockVerifyAiFindings
}));

const makeAiFinding = (): Finding => ({
  id: "ai-TEST-1",
  ruleId: "AI-TEST-001",
  title: "Test AI finding",
  severity: "Medium",
  confidence: 0.95,
  line: 1,
  column: 7,
  evidence: "value",
  explanation: "Test explanation",
  suggestion: "Test suggestion",
  source: "ai"
});

describe("review API", () => {
  let app: FastifyInstance | undefined;

  beforeEach(() => {
    vi.stubEnv("GROQ_API_KEY", "");

    mockReviewWithAi.mockReset();
    mockValidateAiEvidence.mockReset();
    mockVerifyAiFindings.mockReset();
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.unstubAllEnvs();
  });

  it("returns health status", async () => {
    app = await buildApp();

    const response = await app.inject({
      method: "GET",
      url: "/health"
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
  });

  it("returns structured findings for valid source", async () => {
    app = await buildApp();

    const response = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: {
        filename: "src/example.js",
        code: "eval(userInput);"
      }
    });

    expect(response.statusCode).toBe(200);
    expect(
      response.json().findings.some(
        (f: Finding) => f.ruleId === "SEC-DYNAMIC-EVAL"
      )
    ).toBe(true);
  });

  it("rejects unsupported extensions", async () => {
    app = await buildApp();

    const response = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: {
        filename: "notes.txt",
        code: "hello"
      }
    });

    expect(response.statusCode).toBe(400);
  });

  it("rejects invalid input", async () => {
    app = await buildApp();

    const response = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: {
        filename: "../secret.js",
        code: "eval(x)"
      }
    });

    expect(response.statusCode).toBe(400);
  });

  it("returns skipped status when Groq API key is missing", async () => {
    app = await buildApp();

    const response = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: {
        filename: "src/example.js",
        code: "eval(userInput);"
      }
    });

    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.aiReviewStatus).toBe("skipped");
    expect(body.aiReviewMessage).toContain("not configured");
    expect(
      body.findings.some(
        (finding: Finding) => finding.ruleId === "SEC-DYNAMIC-EVAL"
      )
    ).toBe(true);

    expect(mockReviewWithAi).not.toHaveBeenCalled();
  });

  it("returns verified AI findings when AI review succeeds", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-api-key");

    const aiFinding = makeAiFinding();

    mockReviewWithAi.mockResolvedValue([aiFinding]);

    mockValidateAiEvidence.mockReturnValue({
      accepted: [aiFinding],
      rejected: []
    });

    mockVerifyAiFindings.mockResolvedValue([
      {
        ...aiFinding,
        verificationStatus: "verified"
      }
    ]);

    app = await buildApp();

    const response = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: {
        filename: "src/example.js",
        code: "const value = 1;"
      }
    });

    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.aiReviewStatus).toBe("completed");
    expect(body.aiReviewMessage).toContain("1 verified finding");

    expect(
      body.findings.some(
        (finding: Finding) =>
          finding.id === aiFinding.id &&
          finding.verificationStatus === "verified"
      )
    ).toBe(true);

    expect(mockReviewWithAi).toHaveBeenCalledTimes(1);
    expect(mockValidateAiEvidence).toHaveBeenCalledTimes(1);
    expect(mockVerifyAiFindings).toHaveBeenCalledTimes(1);
  });

  it("returns deterministic findings when AI review fails", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-api-key");

    mockReviewWithAi.mockRejectedValue(
      new Error("Groq service unavailable")
    );

    app = await buildApp();

    const response = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: {
        filename: "src/example.js",
        code: "eval(userInput);"
      }
    });

    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.aiReviewStatus).toBe("unavailable");
    expect(body.aiReviewMessage).toContain("could not complete");

    expect(
      body.findings.some(
        (finding: Finding) => finding.ruleId === "SEC-DYNAMIC-EVAL"
      )
    ).toBe(true);

    expect(mockReviewWithAi).toHaveBeenCalledTimes(1);
    expect(mockValidateAiEvidence).not.toHaveBeenCalled();
    expect(mockVerifyAiFindings).not.toHaveBeenCalled();
  });

  it("reports aiReviewStatus as unavailable when all AI verifications are unavailable", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-api-key");

    const aiFinding = makeAiFinding();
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
        rejectionReason: "Verifier timeout gsk_secret_token_123"
      }
    ]);

    app = await buildApp();

    const response = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: {
        filename: "src/example.js",
        code: "const value = 1;"
      }
    });

    const body = response.json();
    expect(response.statusCode).toBe(200);
    expect(body.aiReviewStatus).toBe("unavailable");
    expect(body.aiReviewMessage).toContain("could not complete");
    expect(body.findings.some((f: Finding) => f.id === aiFinding.id)).toBe(
      false
    );
  });

  it("reports aiReviewStatus as unavailable when AI verification is partially unavailable", async () => {
    vi.stubEnv("GROQ_API_KEY", "test-api-key");

    const first = makeAiFinding();
    const second: Finding = {
      ...makeAiFinding(),
      id: "ai-TEST-2",
      ruleId: "AI-TEST-002",
      line: 2
    };

    mockReviewWithAi.mockResolvedValue([first, second]);
    mockValidateAiEvidence.mockReturnValue({
      accepted: [first, second],
      ambiguous: [],
      rejected: []
    });
    mockVerifyAiFindings.mockResolvedValue([
      { ...first, verificationStatus: "verified" },
      {
        ...second,
        verificationStatus: "unavailable",
        rejectionReason: "Duplicate verification ID"
      }
    ]);

    app = await buildApp();

    const response = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: {
        filename: "src/example.js",
        code: "const value = 1;\nconst other = 2;"
      }
    });

    const body = response.json();
    expect(response.statusCode).toBe(200);
    expect(body.aiReviewStatus).toBe("unavailable");
    expect(body.aiReviewMessage).toContain("unavailable for 1 finding");
    expect(body.findings.some((f: Finding) => f.id === first.id)).toBe(true);
    expect(body.findings.some((f: Finding) => f.id === second.id)).toBe(false);
  });

  it("returns HTTP 400 when a file exceeds the line limit", async () => {
    app = await buildApp();

    const response = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: {
        filename: "src/large.js",
        code: Array.from({ length: 2001 }, () => "const x = 1;").join("\n")
      }
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatch(/maximum is 2000/i);
  });

  it("returns HTTP 500 for unexpected internal errors without leaking details", async () => {
    const brokenOptions = Object.defineProperty({}, "minConfidence", {
      enumerable: true,
      get() {
        throw new Error("internal crash gsk_should_not_leak");
      }
    });

    app = await buildApp({ reviewOptions: brokenOptions });

    const response = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: {
        filename: "src/example.js",
        code: "const x = 1;"
      }
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: "Internal server error" });
  });
});
