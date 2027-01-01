import { createGroqProvider } from "./groq-provider.js";
import type { LlmProvider } from "./types.js";

export * from "./types.js";
export * from "./groq-provider.js";
export * from "./response-cache.js";

/**
 * Resolve an LlmProvider instance by name.
 * Additional providers (e.g. Anthropic Claude, OpenAI) can be registered here
 * without changing detector, verifier, worker, or API route code.
 */
export function resolveLlmProvider(
  providerName = "groq",
  options?: { apiKey?: string | undefined; timeoutMs?: number | undefined }
): LlmProvider {
  const normalized = providerName.trim().toLowerCase();
  if (normalized === "groq") {
    return createGroqProvider(options);
  }
  throw new Error(
    `Unsupported LLM provider "${providerName}". Supply a custom LlmProvider instance or configure LLM_PROVIDER=groq.`
  );
}
