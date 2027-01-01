import { createHash } from "node:crypto";
import {
  DEFAULT_LLM_CACHE_MAX_ENTRIES,
  DEFAULT_LLM_CACHE_TTL_MS
} from "./types.js";

export interface LlmCacheKeyInput {
  provider: string;
  role: "detector" | "verifier";
  model: string;
  promptVersion: string;
  temperature: number;
  maxTokens: number;
  systemPrompt: string;
  userPrompt: string;
}

export interface LlmCacheEntryMetadata {
  provider: string;
  role: "detector" | "verifier";
  model: string;
  promptVersion: string;
  expiresAtMs: number;
}

export interface LlmResponseCache<T = unknown> {
  get(key: string): T | null;
  set(key: string, value: T, meta: Omit<LlmCacheEntryMetadata, "expiresAtMs">): void;
  invalidate(key: string): boolean;
  invalidateByModel(model: string): number;
  invalidateByPromptVersion(promptVersion: string): number;
  invalidateByProvider(provider: string): number;
  clear(): void;
  size(): number;
}

export interface CreateLlmResponseCacheOptions {
  ttlMs?: number | undefined;
  maxEntries?: number | undefined;
  now?: (() => number) | undefined;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Build a deterministic, collision-safe cache key including provider, role,
 * model, promptVersion, generation parameters, and hashes of the redacted prompts.
 */
export function buildLlmCacheKey(input: LlmCacheKeyInput): string {
  const payload = JSON.stringify({
    provider: input.provider.trim().toLowerCase(),
    role: input.role,
    model: input.model.trim(),
    promptVersion: input.promptVersion.trim(),
    temperature: input.temperature,
    maxTokens: input.maxTokens,
    systemHash: sha256Hex(input.systemPrompt),
    userHash: sha256Hex(input.userPrompt)
  });
  return `llm-v1:${sha256Hex(payload)}`;
}

/**
 * Bounded in-memory TTL + LRU cache for validated LLM responses.
 * Never caches errors, empty responses, or unvalidated payloads — callers only
 * call `set()` after schema validation succeeds.
 */
export function createLlmResponseCache<T = unknown>(
  options?: CreateLlmResponseCacheOptions
): LlmResponseCache<T> {
  const ttlMs = Math.max(1, options?.ttlMs ?? DEFAULT_LLM_CACHE_TTL_MS);
  const maxEntries = Math.max(
    1,
    options?.maxEntries ?? DEFAULT_LLM_CACHE_MAX_ENTRIES
  );
  const now = options?.now ?? (() => Date.now());

  const store = new Map<
    string,
    { value: T; meta: LlmCacheEntryMetadata }
  >();

  function deleteMatching(
    predicate: (meta: LlmCacheEntryMetadata) => boolean
  ): number {
    let removed = 0;
    for (const [key, entry] of store.entries()) {
      if (predicate(entry.meta)) {
        store.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  return {
    get(key: string): T | null {
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.meta.expiresAtMs <= now()) {
        store.delete(key);
        return null;
      }
      // Refresh LRU insertion order.
      store.delete(key);
      store.set(key, entry);
      return entry.value;
    },

    set(
      key: string,
      value: T,
      meta: Omit<LlmCacheEntryMetadata, "expiresAtMs">
    ): void {
      if (store.has(key)) {
        store.delete(key);
      }
      while (store.size >= maxEntries) {
        const oldestKey = store.keys().next().value;
        if (oldestKey === undefined) break;
        store.delete(oldestKey);
      }
      store.set(key, {
        value,
        meta: {
          ...meta,
          expiresAtMs: now() + ttlMs
        }
      });
    },

    invalidate(key: string): boolean {
      return store.delete(key);
    },

    invalidateByModel(model: string): number {
      const target = model.trim();
      return deleteMatching((m) => m.model === target);
    },

    invalidateByPromptVersion(promptVersion: string): number {
      const target = promptVersion.trim();
      return deleteMatching((m) => m.promptVersion === target);
    },

    invalidateByProvider(provider: string): number {
      const target = provider.trim().toLowerCase();
      return deleteMatching((m) => m.provider.toLowerCase() === target);
    },

    clear(): void {
      store.clear();
    },

    size(): number {
      return store.size;
    }
  };
}
