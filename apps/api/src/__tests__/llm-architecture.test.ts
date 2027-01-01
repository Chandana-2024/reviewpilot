import { describe, expect, it, vi } from "vitest";
import type { Finding } from "@review-bot/review-engine";
import { reviewWithAi } from "../ai-review.js";
import { verifyAiFindings } from "../ai-verifier.js";
import {
  buildLlmCacheKey,
  createLlmResponseCache,
  loadLlmConfigFromEnv,
  type LlmCompletionRequest,
  type LlmProvider
} from "../llm/index.js";
import { createGroqDiffAiReviewer } from "../worker/ai-provider.js";

function makeFakeProvider(
  impl: (request: LlmCompletionRequest) => Promise<string>,
  name = "custom-llm"
): { provider: LlmProvider; calls: LlmCompletionRequest[] } {
  const calls: LlmCompletionRequest[] = [];
  return {
    calls,
    provider: {
      name,
      async complete(request) {
        calls.push(request);
        return {
          content: await impl(request),
          model: request.model,
          provider: name,
          cached: false
        };
      }
    }
  };
}

describe("Provider-agnostic LLM architecture, verification context loop, and response cache", () => {
  it("loads separate detector and verifier models from environment variables", () => {
    const cfg = loadLlmConfigFromEnv({
      LLM_PROVIDER: "groq",
      GROQ_MODEL: "base-model",
      LLM_DETECTOR_MODEL: "detector-v2",
      LLM_VERIFIER_MODEL: "verifier-v3",
      LLM_CACHE_ENABLED: "false",
      LLM_CACHE_TTL_MS: "5000",
      LLM_CACHE_MAX_ENTRIES: "50"
    });
    expect(cfg).toEqual({
      provider: "groq",
      detectorModel: "detector-v2",
      verifierModel: "verifier-v3",
      cacheEnabled: false,
      cacheTtlMs: 5000,
      cacheMaxEntries: 50
    });
  });

  it("uses custom LlmProvider with separate detector & verifier models without requiring Groq", async () => {
    const code = "export function run(input: string) { return eval(input); }";
    const { provider, calls } = makeFakeProvider(async (req) => {
      if (req.role === "detector") {
        return JSON.stringify({
          findings: [
            {
              ruleId: "AI-EVAL",
              title: "Eval injection",
              severity: "High",
              confidence: 0.92,
              line: 1,
              column: 45,
              evidence: "eval(input)",
              explanation: "Dynamic evaluation.",
              suggestion: "Avoid eval."
            }
          ]
        });
      }
      return JSON.stringify({
        verifications: [{ id: "ai-AI-EVAL-1-0", status: "verified" }]
      });
    });

    const reviewer = createGroqDiffAiReviewer({
      provider,
      detectorModel: "detector-model-a",
      verifierModel: "verifier-model-b",
      cache: null
    });
    expect(reviewer).toBeDefined();

    const result = await reviewer!({
      filename: "src/run.ts",
      code,
      changedFile: {
        path: "src/run.ts",
        oldPath: "src/run.ts",
        newPath: "src/run.ts",
        changeType: "modified",
        isBinary: false,
        isEmpty: false,
        rawHeader: ["diff --git a/src/run.ts b/src/run.ts"],
        addedLines: [1],
        deletedLines: [],
        hunks: []
      },
      contextPackage: {
        targetFilePath: "src/run.ts",
        tokenBudget: 1000,
        estimatedTokens: 20,
        estimatorName: "test",
        included: [],
        excluded: [],
        redactedSecretsCount: 0
      }
    });

    expect(result.status).toBe("completed");
    expect(result.findings).toHaveLength(1);
    expect(calls.map((c) => [c.role, c.model])).toEqual([
      ["detector", "detector-model-a"],
      ["verifier", "verifier-model-b"]
    ]);
  });

  it("supports uncertain verification results and loads requested additional context in a follow-up round", async () => {
    const finding: Finding = {
      id: "ai-ctx-1",
      ruleId: "AI-MISSING-CHECK",
      title: "Possible unchecked input",
      severity: "High",
      confidence: 0.85,
      line: 1,
      column: 1,
      evidence: "save(input)",
      explanation: "Need to verify caller validates input.",
      suggestion: "Validate input before saving.",
      source: "ai"
    };

    const loadAdditionalContext = vi.fn(async (items: string[]) => {
      expect(items).toContain("src/auth/validator.ts");
      return [
        {
          label: "src/auth/validator.ts",
          content: "export function validate(x: unknown) { return Boolean(x); }"
        }
      ];
    });

    let attempt = 0;
    const { provider, calls } = makeFakeProvider(async (req) => {
      attempt += 1;
      if (attempt === 1) {
        return JSON.stringify({
          verifications: [
            {
              id: "ai-ctx-1",
              status: "uncertain",
              reason: "Need caller validation logic",
              requestedContext: ["src/auth/validator.ts"]
            }
          ]
        });
      }
      expect(req.messages[1]!.content).toContain("src/auth/validator.ts");
      return JSON.stringify({
        verifications: [{ id: "ai-ctx-1", status: "verified" }]
      });
    });

    const verified = await verifyAiFindings([finding], "save(input)", {
      provider,
      model: "verifier-x",
      loadAdditionalContext,
      maxContextRounds: 1
    });

    expect(loadAdditionalContext).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    expect(verified[0]!.verificationStatus).toBe("verified");
  });

  it("caches validated detector responses safely and invalidates by model, promptVersion, provider, or TTL", async () => {
    let nowMs = 1_000_000;
    const cache = createLlmResponseCache<string>({
      ttlMs: 10_000,
      maxEntries: 2,
      now: () => nowMs
    });

    const code = "export const run = (s: string) => eval(s);";
    const { provider, calls } = makeFakeProvider(async () =>
      JSON.stringify({
        findings: [
          {
            ruleId: "AI-EVAL",
            title: "Eval usage",
            severity: "High",
            confidence: 0.9,
            line: 1,
            column: 35,
            evidence: "eval(s)",
            explanation: "Dangerous eval.",
            suggestion: "Remove eval."
          }
        ]
      })
    );

    await reviewWithAi("src/a.ts", code, {
      provider,
      model: "model-1",
      promptVersion: "v1",
      cache
    });
    expect(calls).toHaveLength(1);

    // Same model + promptVersion + code -> cache hit
    await reviewWithAi("src/a.ts", code, {
      provider,
      model: "model-1",
      promptVersion: "v1",
      cache
    });
    expect(calls).toHaveLength(1);

    // Different promptVersion -> cache miss
    await reviewWithAi("src/a.ts", code, {
      provider,
      model: "model-1",
      promptVersion: "v2",
      cache
    });
    expect(calls).toHaveLength(2);

    // Invalidate by model clears matching entries
    expect(cache.invalidateByModel("model-1")).toBe(2);
    expect(cache.size()).toBe(0);

    // Invalid JSON responses are never cached
    const badProvider = makeFakeProvider(async () => "{not-json").provider;
    await expect(
      reviewWithAi("src/a.ts", code, {
        provider: badProvider,
        model: "model-bad",
        promptVersion: "v1",
        cache
      })
    ).rejects.toThrow();
    expect(cache.size()).toBe(0);

    // TTL expiration works
    const key = buildLlmCacheKey({
      provider: "custom",
      role: "detector",
      model: "m",
      promptVersion: "p",
      temperature: 0,
      maxTokens: 100,
      systemPrompt: "sys",
      userPrompt: "usr"
    });
    cache.set(key, "ok", {
      provider: "custom",
      role: "detector",
      model: "m",
      promptVersion: "p"
    });
    expect(cache.get(key)).toBe("ok");
    nowMs += 11_000;
    expect(cache.get(key)).toBeNull();
  });
});
