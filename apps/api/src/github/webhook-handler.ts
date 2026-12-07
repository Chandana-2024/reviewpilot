import type { PersistenceUnit } from "../db/index.js";
import {
  QueueUnavailableError,
  type EnqueueResult,
  type ReviewQueueManager
} from "../queue/index.js";
import type { NormalizedWebhookEvent } from "./webhook-validator.js";

export interface WebhookHandleResult {
  queued: boolean;
  persisted?: boolean | undefined;
  duplicate?: boolean | undefined;
  jobId?: string | undefined;
  outboxEventId?: string | undefined;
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
 * Serves as a secondary fast-path cache when PostgreSQL persistence is active.
 */
export function createInMemoryDeliveryStore(
  options?: InMemoryDeliveryStoreOptions
): DeliveryDeduplicationStore {
  const maxEntries = Math.max(1, options?.maxEntries ?? 10_000);
  const ttlMs = Math.max(1000, options?.ttlMs ?? 24 * 60 * 60 * 1000);
  const now = options?.now ?? (() => Date.now());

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
 * Database-backed webhook handler using PostgreSQL + Prisma Transactional Outbox.
 * Persists WebhookDelivery, ReviewJob/Installation, and OutboxEvent atomically.
 */
export function createPersistedWebhookHandler(
  persistence: PersistenceUnit
): WebhookEventHandler {
  return {
    async handle(
      event: NormalizedWebhookEvent
    ): Promise<WebhookHandleResult> {
      const result = await persistence.recordWebhookDeliveryWithOutbox(event);
      return {
        queued: false,
        persisted: !result.duplicateDelivery,
        duplicate: result.duplicateDelivery,
        duplicateJob: result.duplicateJob,
        ...(result.jobId ? { jobId: result.jobId } : {}),
        ...(result.outboxEventId
          ? { outboxEventId: result.outboxEventId }
          : {})
      };
    }
  };
}

/**
 * Queue-backed webhook handler using Redis/BullMQ directly (when DB is omitted).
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
 * Fail-closed handler used when neither PostgreSQL nor Redis is configured.
 */
export function createUnavailableQueueHandler(): WebhookEventHandler {
  return {
    handle(): never {
      throw new QueueUnavailableError(
        "Persistence/queue is not configured (DATABASE_URL or REDIS_URL is missing).",
        "QUEUE_NOT_CONFIGURED"
      );
    }
  };
}
