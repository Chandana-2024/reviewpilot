import type { NormalizedWebhookEvent } from "./webhook-validator.js";

/**
 * Injectable handler interface for validated GitHub webhook events.
 *
 * TEMPORARY MILESTONE 3 BOUNDARY:
 * Durable Redis/BullMQ queuing and PostgreSQL persistence belong to Milestones 4–5.
 * Events acknowledged here are NOT durably persisted yet; downstream queue/worker
 * implementations will plug into this interface in later milestones.
 */
export interface WebhookEventHandler {
  handle(event: NormalizedWebhookEvent): Promise<void> | void;
}

export interface DeliveryDeduplicationStore {
  /**
   * Record `deliveryId` if unseen. Returns `true` if this deliveryId was ALREADY seen
   * (duplicate), or `false` if this is the first time seeing it.
   */
  markAndCheckDuplicate(deliveryId: string): boolean;
  size(): number;
  clear(): void;
}

export interface InMemoryDeliveryStoreOptions {
  /** Maximum number of delivery IDs retained in memory (default: 10,000). */
  maxEntries?: number | undefined;
  /** Time-to-live per delivery ID in ms (default: 24 hours). */
  ttlMs?: number | undefined;
  /** Clock provider for deterministic testing. */
  now?: (() => number) | undefined;
}

/**
 * Process-local bounded in-memory delivery ID deduplication store.
 * Prevents duplicate delivery processing within the current API process without
 * unbounded memory growth.
 *
 * Limitation: Because this store is in-memory, deduplication does not survive
 * process restarts or span multiple API instances until Milestone 5 (PostgreSQL).
 */
export function createInMemoryDeliveryStore(
  options?: InMemoryDeliveryStoreOptions
): DeliveryDeduplicationStore {
  const maxEntries = Math.max(1, options?.maxEntries ?? 10_000);
  const ttlMs = Math.max(1000, options?.ttlMs ?? 24 * 60 * 60 * 1000);
  const now = options?.now ?? (() => Date.now());

  // JS Map preserves insertion order so oldest keys are evicted first.
  const entries = new Map<string, number>();

  function pruneExpired(currentMs: number): void {
    for (const [id, expiresAt] of entries.entries()) {
      if (expiresAt <= currentMs) {
        entries.delete(id);
      } else {
        // Since TTL is uniform and entries are ordered by insertion time, stop at first active entry.
        break;
      }
    }
  }

  return {
    markAndCheckDuplicate(deliveryId: string): boolean {
      const currentMs = now();
      pruneExpired(currentMs);

      const existingExpiry = entries.get(deliveryId);
      if (existingExpiry !== undefined && existingExpiry > currentMs) {
        return true;
      }

      if (entries.size >= maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey !== undefined) {
          entries.delete(oldestKey);
        }
      }

      entries.set(deliveryId, currentMs + ttlMs);
      return false;
    },

    size(): number {
      pruneExpired(now());
      return entries.size;
    },

    clear(): void {
      entries.clear();
    }
  };
}

/**
 * Default Milestone 3 acknowledgement handler.
 * Performs no AI review or GitHub API calls inside the HTTP request path.
 */
export function createDefaultWebhookHandler(): WebhookEventHandler {
  return {
    handle(_event: NormalizedWebhookEvent): void {
      // Intentionally a fast no-op until BullMQ queue injection in Milestone 4.
    }
  };
}
