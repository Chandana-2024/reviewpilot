export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmTokenUsage {
  promptTokens?: number | undefined;
  completionTokens?: number | undefined;
  totalTokens?: number | undefined;
}

export interface LlmUsageEvent {
  provider: string;
  model: string;
  role: "detector" | "verifier";
  cached: boolean;
  usage?: LlmTokenUsage | undefined;
}

export interface LlmCompletionRequest {
  role: "detector" | "verifier";
  model: string;
  messages: LlmMessage[];
  temperature?: number | undefined;
  maxTokens?: number | undefined;
  timeoutMs?: number | undefined;
  responseFormat?: "json_object" | "text" | undefined;
}

export interface LlmCompletionResponse {
  content: string;
  model: string;
  provider: string;
  cached?: boolean | undefined;
  usage?: LlmTokenUsage | undefined;
}

/**
 * Provider-agnostic LLM interface decoupling the review pipeline from any
 * specific vendor SDK (e.g. Groq, Anthropic, OpenAI).
 */
export interface LlmProvider {
  readonly name: string;
  complete(request: LlmCompletionRequest): Promise<LlmCompletionResponse>;
}

export interface LlmConfig {
  provider: string;
  detectorModel: string;
  verifierModel: string;
  cacheEnabled: boolean;
  cacheTtlMs: number;
  cacheMaxEntries: number;
}

export const DEFAULT_LLM_MODEL = "openai/gpt-oss-120b";
export const DEFAULT_LLM_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_LLM_CACHE_MAX_ENTRIES = 250;

function parseOptionalBoolean(raw?: string): boolean | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "true" || norm === "1") return true;
  if (norm === "false" || norm === "0") return false;
  return undefined;
}

function parseOptionalPositiveInt(raw?: string): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed <= 0) return undefined;
  return parsed;
}

/**
 * Load provider-agnostic LLM configuration from environment variables.
 * Detector and verifier models can be configured independently while staying
 * backward-compatible with GROQ_MODEL.
 */
export function loadLlmConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): LlmConfig {
  const provider = (env.LLM_PROVIDER?.trim() || "groq").toLowerCase();
  const baseModel = env.GROQ_MODEL?.trim() || DEFAULT_LLM_MODEL;
  const detectorModel = env.LLM_DETECTOR_MODEL?.trim() || baseModel;
  const verifierModel = env.LLM_VERIFIER_MODEL?.trim() || detectorModel;

  return {
    provider,
    detectorModel,
    verifierModel,
    cacheEnabled: parseOptionalBoolean(env.LLM_CACHE_ENABLED) ?? true,
    cacheTtlMs:
      parseOptionalPositiveInt(env.LLM_CACHE_TTL_MS) ??
      DEFAULT_LLM_CACHE_TTL_MS,
    cacheMaxEntries:
      parseOptionalPositiveInt(env.LLM_CACHE_MAX_ENTRIES) ??
      DEFAULT_LLM_CACHE_MAX_ENTRIES
  };
}
