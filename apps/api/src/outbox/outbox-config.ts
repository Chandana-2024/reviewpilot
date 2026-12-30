import os from "node:os";
import { randomUUID } from "node:crypto";
import { z } from "zod";

export const OutboxDispatcherConfigSchema = z
  .object({
    workerId: z.string().trim().min(1).max(120),
    pollIntervalMs: z.coerce.number().int().min(100).max(60_000).default(2000),
    batchSize: z.coerce.number().int().min(1).max(200).default(20),
    leaseDurationMs: z.coerce
      .number()
      .int()
      .min(1000)
      .max(600_000)
      .default(30_000),
    maxAttempts: z.coerce.number().int().min(1).max(20).default(5),
    backoffDelayMs: z.coerce.number().int().min(100).max(60_000).default(2000),
    maxBackoffMs: z.coerce
      .number()
      .int()
      .min(1000)
      .max(3_600_000)
      .default(60_000)
  })
  .strict();

export type OutboxDispatcherConfig = z.infer<
  typeof OutboxDispatcherConfigSchema
>;

export function createDefaultDispatcherId(): string {
  return `dispatcher-${os.hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
}

export function validateOutboxDispatcherConfig(
  input: unknown
): OutboxDispatcherConfig {
  return OutboxDispatcherConfigSchema.parse(input);
}

export function loadOutboxDispatcherConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): OutboxDispatcherConfig {
  return validateOutboxDispatcherConfig({
    workerId: env.OUTBOX_WORKER_ID?.trim() || createDefaultDispatcherId(),
    ...(env.OUTBOX_POLL_INTERVAL_MS?.trim()
      ? { pollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS }
      : {}),
    ...(env.OUTBOX_BATCH_SIZE?.trim()
      ? { batchSize: env.OUTBOX_BATCH_SIZE }
      : {}),
    ...(env.OUTBOX_LEASE_DURATION_MS?.trim()
      ? { leaseDurationMs: env.OUTBOX_LEASE_DURATION_MS }
      : {}),
    ...(env.OUTBOX_MAX_ATTEMPTS?.trim()
      ? { maxAttempts: env.OUTBOX_MAX_ATTEMPTS }
      : {}),
    ...(env.OUTBOX_BACKOFF_DELAY_MS?.trim()
      ? { backoffDelayMs: env.OUTBOX_BACKOFF_DELAY_MS }
      : {}),
    ...(env.OUTBOX_MAX_BACKOFF_MS?.trim()
      ? { maxBackoffMs: env.OUTBOX_MAX_BACKOFF_MS }
      : {})
  });
}
