import {
  QueueUnavailableError,
  type EnqueueResult,
  type ReviewQueueManager
} from "../queue/index.js";
import type { NormalizedWebhookEvent } from "./webhook-validator.js";

export interface WebhookHandleResult {
  queued: boolean;
  jobId?: string | undefined;
  queueName?: string | undefined;
  duplicateJob?: boolean | undefined;
}

/**
 * Injectable handler interface for validated GitHub webhook events.
 */
export interface WebhookEventHandler {
  handle(
    event: NormalizedWebhookEvent
  ): Promise<WebhookHandleResult | void> | WebhookHandleResult | void;
}

export interface DeliveryDeduplicationStore {
  /** Check whether `deliveryId` has already been processed (without marking it). */
  hasSeen(deliveryId: string): boolean;
  /** Record `deliveryId` as successfully accepted. */
  markSeen(deliveryId: string): void;
  /**
   * Atomically check and mark `deliveryId`.
   * Returns `true` if already seen, `false` otherwise.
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
        break;
      }
    }
  }

  function hasSeen(deliveryId: string): boolean {
    const currentMs = now();
    pruneExpired(currentMs);
    const existingExpiry = entries.get(deliveryId);
    return existingExpiry !== undefined && existingExpiry > currentMs;
  }

  function markSeen(deliveryId: string): void {
    const currentMs = now();
    pruneExpired(currentMs);
    if (!entries.has(deliveryId) && entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey !== undefined) {
        entries.delete(oldestKey);
      }
    }
    entries.set(deliveryId, currentMs + ttlMs);
  }

  return {
    hasSeen,
    markSeen,
    markAndCheckDuplicate(deliveryId: string): boolean {
      if (hasSeen(deliveryId)) {
        return true;
      }
      markSeen(deliveryId);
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
 * Queue-backed webhook handler using Redis/BullMQ.
 */
export function createQueueWebhookHandler(
  queueManager: ReviewQueueManager
): WebhookEventHandler {
  return {
    async handle(
      event: NormalizedWebhookEvent
    ): Promise<WebhookHandleResult> {
      const result: EnqueueResult =
        await queueManager.enqueueWebhookEvent(event);
      return {
        queued: result.enqueued || result.duplicateJob,
        jobId: result.jobId,
        queueName: result.queueName,
        duplicateJob: result.duplicateJob
      };
    }
  };
}

/**
 * Fail-closed handler used when REDIS_URL is not configured.
 * Never pretends an event was durably queued when Redis is absent.
 */
export function createUnavailableQueueHandler(): WebhookEventHandler {
  return {
    handle(): never {
      throw new QueueUnavailableError(
        "Redis queue is not configured (REDIS_URL is missing).",
        "QUEUE_NOT_CONFIGURED"
      );
    }
  };
}
