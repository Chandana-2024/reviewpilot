import Groq from "groq-sdk";
import type {
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmProvider
} from "./types.js";

export const DEFAULT_GROQ_TIMEOUT_MS = 25_000;

export interface CreateGroqProviderOptions {
  apiKey?: string | undefined;
  timeoutMs?: number | undefined;
}

function redactProviderError(message: string): string {
  return message
    .replace(/gsk_[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/ghp_[A-Za-z0-9]{10,}/g, "[REDACTED]");
}

/**
 * Groq-backed implementation of the provider-agnostic LlmProvider contract.
 */
export function createGroqProvider(
  options?: CreateGroqProviderOptions
): LlmProvider {
  return {
    name: "groq",

    async complete(
      request: LlmCompletionRequest
    ): Promise<LlmCompletionResponse> {
      const apiKey =
        options?.apiKey !== undefined
          ? options.apiKey.trim()
          : process.env.GROQ_API_KEY?.trim();

      if (!apiKey) {
        throw new Error("GROQ_API_KEY is not configured.");
      }

      const timeoutMs =
        request.timeoutMs ?? options?.timeoutMs ?? DEFAULT_GROQ_TIMEOUT_MS;

      const client = new Groq({
        apiKey,
        timeout: timeoutMs,
        maxRetries: 0
      });

      try {
        const completion = await client.chat.completions.create(
          {
            model: request.model,
            temperature: request.temperature ?? 0,
            max_tokens: request.maxTokens ?? 2500,
            messages: request.messages,
            ...(request.responseFormat === "json_object"
              ? { response_format: { type: "json_object" as const } }
              : {})
          },
          { timeout: timeoutMs }
        );

        const content = completion.choices[0]?.message?.content;
        if (!content) {
          throw new Error(`The ${request.role} model returned an empty response.`);
        }

        const usage = completion.usage
          ? {
              ...(typeof completion.usage.prompt_tokens === "number"
                ? { promptTokens: completion.usage.prompt_tokens }
                : {}),
              ...(typeof completion.usage.completion_tokens === "number"
                ? { completionTokens: completion.usage.completion_tokens }
                : {}),
              ...(typeof completion.usage.total_tokens === "number"
                ? { totalTokens: completion.usage.total_tokens }
                : {})
            }
          : undefined;

        return {
          content,
          model: request.model,
          provider: "groq",
          cached: false,
          ...(usage ? { usage } : {})
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new Error(redactProviderError(msg));
      }
    }
  };
}
