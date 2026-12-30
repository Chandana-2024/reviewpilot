import { z } from "zod";

export const DEFAULT_REVIEW_QUEUE_NAME = "reviewpilot-pr-reviews";
export const DEFAULT_LIFECYCLE_QUEUE_NAME = "reviewpilot-installation-lifecycle";

export const QueueConfigSchema = z
  .object({
    redisUrl: z
      .string()
      .trim()
      .min(1, "REDIS_URL is required")
      .refine((url) => {
        try {
          const parsed = new URL(url);
          return parsed.protocol === "redis:" || parsed.protocol === "rediss:";
        } catch {
          return false;
        }
      }, "REDIS_URL must be a valid redis:// or rediss:// URL"),
    reviewQueueName: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .default(DEFAULT_REVIEW_QUEUE_NAME),
    lifecycleQueueName: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .default(DEFAULT_LIFECYCLE_QUEUE_NAME),
    attempts: z.coerce.number().int().min(1).max(10).default(3),
    backoffDelayMs: z.coerce.number().int().min(100).max(60_000).default(2000),
    completedJobCount: z.coerce.number().int().min(0).max(5000).default(100),
    completedJobAgeSeconds: z.coerce
      .number()
      .int()
      .min(60)
      .max(604_800)
      .default(86_400),
    failedJobCount: z.coerce.number().int().min(0).max(5000).default(500),
    jobTimeoutMs: z.coerce.number().int().min(1000).max(600_000).default(120_000),
    connectTimeoutMs: z.coerce.number().int().min(500).max(30_000).default(5000)
  })
  .strict();

export type QueueConfig = z.infer<typeof QueueConfigSchema>;

/**
 * Redact username/password credentials from any Redis URL before logging or throwing errors.
 */
export function redactRedisUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password || parsed.username) {
      parsed.username = parsed.username ? "[REDACTED]" : "";
      parsed.password = parsed.password ? "[REDACTED]" : "";
      return parsed.toString();
    }
    return rawUrl;
  } catch {
    return rawUrl.replace(/\/\/[^@]+@/g, "//[REDACTED]@");
  }
}

export function validateQueueConfig(input: unknown): QueueConfig {
  const parsed = QueueConfigSchema.safeParse(input);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid Redis queue configuration: ${redactRedisUrl(details)}`);
  }
  return parsed.data;
}

/**
 * Load and validate queue configuration from environment variables.
 * Returns `null` when REDIS_URL is not configured, and throws on invalid REDIS_URL or options.
 */
export function loadQueueConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): QueueConfig | null {
  const rawRedisUrl = env.REDIS_URL?.trim();
  if (!rawRedisUrl) {
    return null;
  }

  return validateQueueConfig({
    redisUrl: rawRedisUrl,
    ...(env.REVIEW_QUEUE_NAME?.trim()
      ? { reviewQueueName: env.REVIEW_QUEUE_NAME }
      : {}),
    ...(env.LIFECYCLE_QUEUE_NAME?.trim()
      ? { lifecycleQueueName: env.LIFECYCLE_QUEUE_NAME }
      : {}),
    ...(env.QUEUE_MAX_ATTEMPTS?.trim()
      ? { attempts: env.QUEUE_MAX_ATTEMPTS }
      : {}),
    ...(env.QUEUE_BACKOFF_DELAY_MS?.trim()
      ? { backoffDelayMs: env.QUEUE_BACKOFF_DELAY_MS }
      : {}),
    ...(env.QUEUE_JOB_TIMEOUT_MS?.trim()
      ? { jobTimeoutMs: env.QUEUE_JOB_TIMEOUT_MS }
      : {})
  });
}
