
import {
  describe,
  expect,
  test,
  vi,
  beforeEach,
  afterEach,
} from "vitest";
import type { Finding } from "@review-bot/review-engine";
import { verifyAiFindings } from "../ai-verifier.js";

// Create one shared mock before Vitest loads the mocked module.
const { mockCreate } = vi.hoisted(() => ({
  mockCreate: vi.fn(),
}));

// Replace the Groq SDK with a fake client.
// Every instance uses the same mockCreate function.
vi.mock("groq-sdk", () => ({
  default: class MockGroq {
    chat = {
      completions: {
        create: mockCreate,
      },
    };

    constructor(_options: { apiKey: string }) {}
  },
}));

// Helper to create a minimal AI-generated finding.
const makeFinding = (overrides: Partial<Finding> = {}): Finding => ({
  id: "ai-TEST-1",
  source: "ai",
  ruleId: "RULE001",
  title: "Test rule",
  severity: "Low",
  confidence: 0.9,
  line: 1,
  column: 1,
  evidence: "placeholder",
  explanation: "explain",
  suggestion: "suggest",
  ...overrides,
});

beforeEach(() => {
  // Reset the shared mock before every test.
  mockCreate.mockReset();

  // Supply a fake API key so the verifier reaches the mocked client.
  vi.stubEnv("GROQ_API_KEY", "test-api-key");
});

afterEach(() => {
  // Restore the original environment variables.
  vi.unstubAllEnvs();
});

describe("verifyAiFindings", () => {
  test("accepted finding receives a verified result", async () => {
    const finding = makeFinding();

    mockCreate.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              verifications: [
                { id: finding.id, status: "verified" },
              ],
            }),
          },
        },
      ],
    });

    const result = await verifyAiFindings([finding], "code");

    expect(result).toHaveLength(1);
    expect(result[0]!.verificationStatus).toBe("verified");
    expect(result[0]!.rejectionReason).toBeUndefined();
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  test("verifier rejects a false-positive finding", async () => {
    const finding = makeFinding();

    mockCreate.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              verifications: [
                {
                  id: finding.id,
                  status: "rejected",
                  reason: "Not an issue",
                },
              ],
            }),
          },
        },
      ],
    });

    const result = await verifyAiFindings([finding], "code");

    expect(result[0]!.verificationStatus).toBe("rejected");
    expect(result[0]!.rejectionReason).toBe("Not an issue");
  });

  test("malformed JSON results in unavailable status", async () => {
    const finding = makeFinding();

    mockCreate.mockResolvedValue({
      choices: [
        {
          message: {
            content: "{ not a valid json",
          },
        },
      ],
    });

    const result = await verifyAiFindings([finding], "code");

    expect(result[0]!.verificationStatus).toBe("unavailable");
  });

  test("unknown finding ID is treated as unavailable", async () => {
    const finding = makeFinding({ id: "ai-UNKNOWN" });

    mockCreate.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              verifications: [
                { id: "different-id", status: "verified" },
              ],
            }),
          },
        },
      ],
    });

    const result = await verifyAiFindings([finding], "code");

    expect(result[0]!.verificationStatus).toBe("unavailable");
  });

  test("API errors result in unavailable status for all findings", async () => {
    const finding1 = makeFinding({ id: "ai-1" });
    const finding2 = makeFinding({ id: "ai-2" });

    mockCreate.mockRejectedValue(new Error("Network down"));

    const result = await verifyAiFindings(
      [finding1, finding2],
      "code"
    );

    expect(result).toHaveLength(2);

    result.forEach((finding) => {
      expect(finding.verificationStatus).toBe("unavailable");
      expect(finding.rejectionReason).toBe("Network down");
    });
  });

  test("empty verification array leads to unavailable status", async () => {
    const finding = makeFinding();

    mockCreate.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              verifications: [],
            }),
          },
        },
      ],
    });

    const result = await verifyAiFindings([finding], "code");

    expect(result[0]!.verificationStatus).toBe("unavailable");
  });

  test("multiple findings receive correctly matched verification results", async () => {
    const finding1 = makeFinding({ id: "ai-1" });
    const finding2 = makeFinding({ id: "ai-2" });

    mockCreate.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              verifications: [
                { id: "ai-1", status: "verified" },
                {
                  id: "ai-2",
                  status: "rejected",
                  reason: "Wrong evidence",
                },
              ],
            }),
          },
        },
      ],
    });

    const result = await verifyAiFindings(
      [finding1, finding2],
      "code"
    );

    const resultMap = new Map(
      result.map((finding) => [finding.id, finding])
    );

    expect(resultMap.get("ai-1")?.verificationStatus).toBe("verified");
    expect(resultMap.get("ai-2")?.verificationStatus).toBe("rejected");
    expect(resultMap.get("ai-2")?.rejectionReason).toBe("Wrong evidence");
  });

  test("no AI findings results in empty array without calling the API", async () => {
    const result = await verifyAiFindings([], "code");

    expect(result).toEqual([]);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test("duplicate verification IDs mark finding as unavailable", async () => {
    const finding = makeFinding({ id: "dup-id" });

    mockCreate.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              verifications: [
                { id: "dup-id", status: "verified" },
                {
                  id: "dup-id",
                  status: "rejected",
                  reason: "Second entry",
                },
              ],
            }),
          },
        },
      ],
    });

    const result = await verifyAiFindings([finding], "code");

    expect(result[0]!.verificationStatus).toBe("unavailable");
    expect(result[0]!.rejectionReason).toBe("Duplicate verification ID");
  });

  test("partial response leaves missing findings unavailable", async () => {
    const finding1 = makeFinding({ id: "present-id" });
    const finding2 = makeFinding({ id: "missing-id" });

    mockCreate.mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              verifications: [
                { id: "present-id", status: "verified" },
              ],
            }),
          },
        },
      ],
    });

    const result = await verifyAiFindings(
      [finding1, finding2],
      "code"
    );

    const resultMap = new Map(
      result.map((finding) => [finding.id, finding])
    );

    expect(resultMap.get("present-id")?.verificationStatus).toBe("verified");
    expect(resultMap.get("missing-id")?.verificationStatus).toBe("unavailable");
  });
});
