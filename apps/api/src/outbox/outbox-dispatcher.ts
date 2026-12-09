import type { OutboxEventRecord, PersistenceUnit } from "../db/index.js";
import { redactGitHubSecrets } from "../github/github-types.js";
import {
  buildLifecycleJobId,
  buildPrReviewJobId,
  InstallationLifecycleJobPayloadSchema,
  PrReviewJobPayloadSchema,
  redactRedisUrl,
  type EnqueueResult,
  type ReviewPilotJobPayload
} from "../queue/index.js";
import {
  createDefaultDispatcherId,
  validateOutboxDispatcherConfig,
  type OutboxDispatcherConfig
} from "./outbox-config.js";

export interface OutboxQueueTarget {
  enqueueJobPayload(
    jobId: string,
    payload: ReviewPilotJobPayload
  ): Promise<EnqueueResult>;
}

export interface OutboxLogger {
  info?(meta: Record<string, unknown>, message: string): void;
  warn?(meta: Record<string, unknown>, message: string): void;
  error?(meta: Record<string, unknown>, message: string): void;
}

export interface DispatchBatchSummary {
  claimedCount: number;
  dispatchedCount: number;
  duplicateEnqueueCount: number;
  retriedCount: number;
  failedCount: number;
}

export interface OutboxDispatcher {
  readonly workerId: string;
  readonly config: OutboxDispatcherConfig;
  dispatchOnce(): Promise<DispatchBatchSummary>;
  start(): void;
  stop(): Promise<void>;
}

export interface CreateOutboxDispatcherOptions {
  persistence: PersistenceUnit;
  queueTarget: OutboxQueueTarget;
  config?: Partial<OutboxDispatcherConfig> | undefined;
  logger?: OutboxLogger | undefined;
  now?: (() => Date) | undefined;
}

function sanitizeLogError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactGitHubSecrets(redactRedisUrl(raw)).replace(
    /gsk_[A-Za-z0-9_-]+/g,
    "[REDACTED]"
  );
}

function parseOutboxPayload(event: OutboxEventRecord):
  | {
      valid: true;
      jobId: string;
      payload: ReviewPilotJobPayload;
    }
  | {
      valid: false;
      reason: string;
    } {
  if (event.eventType === "PR_REVIEW_REQUESTED") {
    const parsed = PrReviewJobPayloadSchema.safeParse(event.payload);
    if (!parsed.success) {
      return {
        valid: false,
        reason: `Invalid PR review outbox payload: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`
      };
    }
    const jobId = buildPrReviewJobId({
      installationId: parsed.data.installationId,
      repositoryId: parsed.data.repositoryId,
      pullRequestNumber: parsed.data.pullRequestNumber,
      headSha: parsed.data.headSha
    });
    return { valid: true, jobId, payload: parsed.data };
  }

  if (event.eventType === "INSTALLATION_LIFECYCLE_REQUESTED") {
    const parsed = InstallationLifecycleJobPayloadSchema.safeParse(
      event.payload
    );
    if (!parsed.success) {
      return {
        valid: false,
        reason: `Invalid installation lifecycle outbox payload: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`
      };
    }
    const jobId = buildLifecycleJobId({
      event: parsed.data.event,
      installationId: parsed.data.installationId,
      deliveryId: parsed.data.deliveryId
    });
    return { valid: true, jobId, payload: parsed.data };
  }

  return {
    valid: false,
    reason: `Unsupported outbox eventType "${event.eventType}"`
  };
}

/**
 * Reliable PostgreSQL transactional outbox dispatcher.
 * Claims pending/expired-lease events with row locking, enqueues deterministic
 * BullMQ jobs, and handles retries, lease recovery, and idempotent crash recovery.
 */
export function createOutboxDispatcher(
  options: CreateOutboxDispatcherOptions
): OutboxDispatcher {
  const config = validateOutboxDispatcherConfig({
    workerId: options.config?.workerId ?? createDefaultDispatcherId(),
    ...options.config
  });
  const now = options.now ?? (() => new Date());
  const logger = options.logger;

  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let activeRun: Promise<DispatchBatchSummary> | null = null;

  async function runBatch(): Promise<DispatchBatchSummary> {
    const summary: DispatchBatchSummary = {
      claimedCount: 0,
      dispatchedCount: 0,
      duplicateEnqueueCount: 0,
      retriedCount: 0,
      failedCount: 0
    };

    const currentNow = now();
    const claimed = await options.persistence.outbox.claimBatch({
      workerId: config.workerId,
      limit: config.batchSize,
      leaseDurationMs: config.leaseDurationMs,
      now: currentNow
    });

    summary.claimedCount = claimed.length;
    if (claimed.length === 0) {
      return summary;
    }

    for (const event of claimed) {
      const parsed = parseOutboxPayload(event);
      if (!parsed.valid) {
        const markedFailed =
          await options.persistence.outbox.markFailedIfOwned(
            event.id,
            config.workerId,
            parsed.reason,
            now()
          );
        if (
          markedFailed &&
          event.eventType === "PR_REVIEW_REQUESTED" &&
          event.aggregateId
        ) {
          await options.persistence.reviewJobs.markFailedIfNotCompleted(
            event.aggregateId,
            "INVALID_OUTBOX_PAYLOAD"
          );
        }
        if (markedFailed) {
          summary.failedCount += 1;
          logger?.warn?.(
            { outboxEventId: event.id, eventType: event.eventType },
            "Marked malformed outbox event as permanently FAILED."
          );
        }
        continue;
      }

      let enqueueSucceeded = false;
      try {
        const enqueueRes = await options.queueTarget.enqueueJobPayload(
          parsed.jobId,
          parsed.payload
        );
        enqueueSucceeded = true;

        if (parsed.payload.jobType === "pull_request_review") {
          await options.persistence.reviewJobs
            .markQueuedIfPending(parsed.jobId)
            .catch((err) => {
              logger?.warn?.(
                {
                  outboxEventId: event.id,
                  jobId: parsed.jobId,
                  error: sanitizeLogError(err)
                },
                "Failed to update ReviewJob to QUEUED after BullMQ enqueue; worker will still claim job."
              );
            });
        }

        const marked = await options.persistence.outbox.markDispatchedIfOwned(
          event.id,
          config.workerId,
          now()
        );

        if (marked) {
          summary.dispatchedCount += 1;
          if (enqueueRes.duplicateJob) {
            summary.duplicateEnqueueCount += 1;
          }
        }
      } catch (error) {
        const safeErr = sanitizeLogError(error);
        if (!enqueueSucceeded && event.attempts >= config.maxAttempts) {
          const markedFailed =
            await options.persistence.outbox.markFailedIfOwned(
              event.id,
              config.workerId,
              safeErr,
              now()
            );
          if (markedFailed) {
            if (parsed.payload.jobType === "pull_request_review") {
              await options.persistence.reviewJobs.markFailedIfNotCompleted(
                parsed.jobId,
                "OUTBOX_DISPATCH_EXHAUSTED"
              );
            }
            summary.failedCount += 1;
            logger?.error?.(
              {
                outboxEventId: event.id,
                attempts: event.attempts,
                error: safeErr
              },
              "Outbox event exhausted max dispatch attempts and was marked FAILED."
            );
          }
        } else {
          const exponent = Math.max(0, event.attempts - 1);
          const delayMs = Math.min(
            config.backoffDelayMs * Math.pow(2, exponent),
            config.maxBackoffMs
          );
          const nextRetryAt = new Date(now().getTime() + delayMs);
          const rescheduled = await options.persistence.outbox.scheduleRetry({
            id: event.id,
            workerId: config.workerId,
            lastError: safeErr,
            nextRetryAt
          });
          if (rescheduled) {
            summary.retriedCount += 1;
          }
          logger?.warn?.(
            {
              outboxEventId: event.id,
              attempts: event.attempts,
              enqueueSucceeded,
              nextRetryAt: nextRetryAt.toISOString(),
              error: safeErr
            },
            "Outbox dispatch did not complete DB transition; scheduled retry with backoff."
          );
        }
      }
    }

    return summary;
  }

  async function dispatchOnce(): Promise<DispatchBatchSummary> {
    if (activeRun) {
      return activeRun;
    }
    const promise = runBatch().finally(() => {
      activeRun = null;
    });
    activeRun = promise;
    return promise;
  }

  function scheduleNextTick(): void {
    if (!running) return;
    timer = setTimeout(async () => {
      try {
        await dispatchOnce();
      } catch (error) {
        logger?.warn?.(
          { error: sanitizeLogError(error) },
          "Outbox dispatcher poll cycle failed."
        );
      } finally {
        if (running) {
          scheduleNextTick();
        }
      }
    }, config.pollIntervalMs);
    timer.unref?.();
  }

  return {
    workerId: config.workerId,
    config,
    dispatchOnce,

    start(): void {
      if (running) return;
      running = true;
      scheduleNextTick();
    },

    async stop(): Promise<void> {
      running = false;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (activeRun) {
        await activeRun.catch(() => undefined);
      }
    }
  };
}
