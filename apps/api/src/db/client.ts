import { PrismaClient } from "@prisma/client";
import { redactDatabaseUrl, type DatabaseConfig } from "./db-config.js";
import { DatabaseUnavailableError } from "./types.js";

/**
 * Minimal structural interface matching the PrismaClient delegates used by ReviewPilot.
 * Enables clean dependency injection and unit testing without a live PostgreSQL server.
 */
export interface PrismaClientLike {
  $transaction<T>(
    fn: (tx: PrismaClientLike) => Promise<T>
  ): Promise<T>;
  $queryRawUnsafe?(query: string): Promise<unknown>;
  $disconnect(): Promise<void>;
  installation: {
    upsert(args: unknown): Promise<unknown>;
    findUnique(args: unknown): Promise<unknown>;
    update(args: unknown): Promise<unknown>;
  };
  webhookDelivery: {
    create(args: unknown): Promise<unknown>;
    findUnique(args: unknown): Promise<unknown>;
    update(args: unknown): Promise<unknown>;
  };
  reviewJob: {
    create(args: unknown): Promise<unknown>;
    findUnique(args: unknown): Promise<unknown>;
    findFirst(args: unknown): Promise<unknown>;
    findMany(args: unknown): Promise<unknown[]>;
    update(args: unknown): Promise<unknown>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
  outboxEvent: {
    create(args: unknown): Promise<unknown>;
    findMany(args: unknown): Promise<unknown[]>;
    update(args: unknown): Promise<unknown>;
  };
}

export type PrismaClientFactory = (config: DatabaseConfig) => PrismaClientLike;

export function createPrismaClient(
  config: DatabaseConfig,
  factory?: PrismaClientFactory
): PrismaClientLike {
  if (factory) {
    return factory(config);
  }

  return new PrismaClient({
    datasources: {
      db: {
        url: config.databaseUrl
      }
    },
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"]
  }) as unknown as PrismaClientLike;
}

export async function verifyDatabaseConnection(
  client: PrismaClientLike
): Promise<void> {
  try {
    if (client.$queryRawUnsafe) {
      await client.$queryRawUnsafe("SELECT 1");
    }
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    throw new DatabaseUnavailableError(
      `PostgreSQL connection unavailable: ${redactDatabaseUrl(raw)}`
    );
  }
}

export async function closeDatabaseConnection(
  client: PrismaClientLike | null | undefined
): Promise<void> {
  if (!client) return;
  try {
    await client.$disconnect();
  } catch {
    // Suppress disconnect noise during shutdown.
  }
}
