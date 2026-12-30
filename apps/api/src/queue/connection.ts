import { Redis, type RedisOptions } from "ioredis";
import { QueueUnavailableError } from "./job-types.js";
import { redactRedisUrl, type QueueConfig } from "./queue-config.js";

export interface RedisLike {
  status: string;
  connect(): Promise<void>;
  ping(): Promise<string>;
  quit(): Promise<"OK" | string>;
  disconnect(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export type RedisClientFactory = (
  url: string,
  options: RedisOptions
) => RedisLike;

export interface CreateRedisConnectionOptions {
  /** Use lazyConnect so callers control connection timing explicitly (default: true). */
  lazyConnect?: boolean | undefined;
  /** Optional custom factory for deterministic unit tests without live Redis. */
  clientFactory?: RedisClientFactory | undefined;
  /** Optional listener invoked with password-redacted Redis errors. */
  onError?: ((safeMessage: string) => void) | undefined;
}

/**
 * Create an IORedis connection configured safely for BullMQ (`maxRetriesPerRequest: null`).
 * Never logs or exposes Redis credentials.
 */
export function createRedisConnection(
  config: Pick<QueueConfig, "redisUrl" | "connectTimeoutMs">,
  options?: CreateRedisConnectionOptions
): RedisLike {
  const redisOptions: RedisOptions = {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: options?.lazyConnect ?? true,
    connectTimeout: config.connectTimeoutMs,
    retryStrategy(times) {
      if (times > 5) {
        return null; // Stop retrying after bounded attempts so startup/health fails cleanly.
      }
      return Math.min(times * 250, 2000);
    }
  };

  const factory: RedisClientFactory =
    options?.clientFactory ??
    ((url, opts) => new Redis(url, opts) as unknown as RedisLike);

  const client = factory(config.redisUrl, redisOptions);

  client.on("error", (err: unknown) => {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactRedisUrl(rawMsg);
    options?.onError?.(safeMsg);
  });

  return client;
}

/**
 * Verify Redis reachability via connect + PING, throwing QueueUnavailableError
 * with password-redacted details if Redis is unreachable.
 */
export async function verifyRedisConnection(
  client: RedisLike
): Promise<void> {
  try {
    if (client.status === "wait") {
      await client.connect();
    }
    const pong = await client.ping();
    if (pong !== "PONG") {
      throw new Error(`Unexpected Redis PING response: ${pong}`);
    }
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    throw new QueueUnavailableError(
      `Redis connection unavailable: ${redactRedisUrl(raw)}`,
      "QUEUE_UNAVAILABLE"
    );
  }
}

/**
 * Gracefully close a Redis connection with disconnect fallback.
 */
export async function closeRedisConnection(
  client: RedisLike | null | undefined,
  timeoutMs = 3000
): Promise<void> {
  if (!client) return;
  if (client.status === "end") return;

  try {
    await Promise.race([
      client.quit(),
      new Promise<void>((resolve) =>
        setTimeout(() => {
          client.disconnect();
          resolve();
        }, timeoutMs)
      )
    ]);
  } catch {
    client.disconnect();
  }
}
