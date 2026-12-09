import { isRealPrismaClient, type PrismaClientLike } from "./client.js";
import { redactDatabaseUrl } from "./db-config.js";
import type { OutboxEventRecord } from "./types.js";

export interface CreateOutboxEventInput {
  eventType: string;
  aggregateId: string;
  payload: unknown;
  reviewJobId?: string | null | undefined;
}

export interface ClaimOutboxBatchParams {
  workerId: string;
  limit?: number | undefined;
  leaseDurationMs: number;
  now?: Date | undefined;
}

export interface ScheduleOutboxRetryParams {
  id: string;
  workerId?: string | undefined;
  lastError: string;
  nextRetryAt: Date;
}

export interface OutboxRepository {
  create(input: CreateOutboxEventInput): Promise<OutboxEventRecord>;
  findPending(limit?: number): Promise<OutboxEventRecord[]>;
  claimBatch(params: ClaimOutboxBatchParams): Promise<OutboxEventRecord[]>;
  markDispatched(id: string): Promise<OutboxEventRecord>;
  markDispatchedIfOwned(
    id: string,
    workerId: string,
    now?: Date
  ): Promise<boolean>;
  scheduleRetry(
    params: ScheduleOutboxRetryParams
  ): Promise<OutboxEventRecord | null>;
  markFailed(id: string, lastError: string): Promise<OutboxEventRecord>;
  markFailedIfOwned(
    id: string,
    workerId: string,
    lastError: string,
    now?: Date
  ): Promise<boolean>;
}

const CLAIM_OUTBOX_SKIP_LOCKED_SQL = `
  SELECT "id"
  FROM "OutboxEvent"
  WHERE (
    ("status" = 'PENDING' AND ("nextRetryAt" IS NULL OR "nextRetryAt" <= $1))
    OR
    ("status" = 'PROCESSING' AND "leaseExpiresAt" IS NOT NULL AND "leaseExpiresAt" < $1)
  )
  ORDER BY "createdAt" ASC
  LIMIT $2
  FOR UPDATE SKIP LOCKED
`;

function sanitizeErrorText(raw: string): string {
  return redactDatabaseUrl(raw)
    .replace(/gsk_[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/\b(?:ghs|ghp|gho|ghu|ghr)_[A-Za-z0-9_]{8,}\b/g, "[REDACTED]")
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[REDACTED_PRIVATE_KEY]"
    )
    .slice(0, 500);
}

export function createOutboxRepository(
  prisma: PrismaClientLike,
  options?: { useSkipLockedSql?: boolean | undefined }
): OutboxRepository {
  const useSkipLockedSql =
    options?.useSkipLockedSql ?? isRealPrismaClient(prisma);

  return {
    async create(input: CreateOutboxEventInput): Promise<OutboxEventRecord> {
      return (await prisma.outboxEvent.create({
        data: {
          eventType: input.eventType,
          aggregateId: input.aggregateId,
          payload: input.payload,
          status: "PENDING",
          attempts: 0,
          reviewJobId: input.reviewJobId ?? null
        }
      })) as OutboxEventRecord;
    },

    async findPending(limit = 50): Promise<OutboxEventRecord[]> {
      return (await prisma.outboxEvent.findMany({
        where: { status: "PENDING" },
        orderBy: { createdAt: "asc" },
        take: Math.max(1, limit)
      })) as OutboxEventRecord[];
    },

    async claimBatch(
      params: ClaimOutboxBatchParams
    ): Promise<OutboxEventRecord[]> {
      const now = params.now ?? new Date();
      const limit = Math.max(1, Math.min(200, params.limit ?? 20));
      const leaseExpiresAt = new Date(
        now.getTime() + Math.max(1000, params.leaseDurationMs)
      );

      return prisma.$transaction(async (tx) => {
        let candidateIds: string[] = [];

        if (useSkipLockedSql && typeof tx.$queryRawUnsafe === "function") {
          const rows = (await tx.$queryRawUnsafe(
            CLAIM_OUTBOX_SKIP_LOCKED_SQL,
            now,
            limit
          )) as Array<{ id: string }>;
          candidateIds = rows.map((r) => r.id);
        } else {
          const candidates = (await tx.outboxEvent.findMany({
            where: {
              OR: [
                {
                  status: "PENDING",
                  OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }]
                },
                {
                  status: "PROCESSING",
                  leaseExpiresAt: { lt: now }
                }
              ]
            },
            orderBy: { createdAt: "asc" },
            take: limit
          })) as OutboxEventRecord[];
          candidateIds = candidates.map((c) => c.id);
        }

        if (candidateIds.length === 0) {
          return [];
        }

        if (useSkipLockedSql && typeof tx.outboxEvent.updateMany === "function") {
          const updateRes = await tx.outboxEvent.updateMany({
            where: {
              id: { in: candidateIds },
              OR: [
                {
                  status: "PENDING",
                  OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }]
                },
                {
                  status: "PROCESSING",
                  leaseExpiresAt: { lt: now }
                }
              ]
            },
            data: {
              status: "PROCESSING",
              lockedAt: now,
              lockedBy: params.workerId,
              leaseExpiresAt,
              attempts: { increment: 1 }
            }
          });
          if (updateRes.count === 0) {
            return [];
          }
          return (await tx.outboxEvent.findMany({
            where: {
              id: { in: candidateIds },
              status: "PROCESSING",
              lockedBy: params.workerId
            },
            orderBy: { createdAt: "asc" }
          })) as OutboxEventRecord[];
        }

        const claimed: OutboxEventRecord[] = [];
        for (const id of candidateIds) {
          if (typeof tx.outboxEvent.updateMany === "function") {
            const res = await tx.outboxEvent.updateMany({
              where: {
                id,
                OR: [
                  {
                    status: "PENDING",
                    OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }]
                  },
                  {
                    status: "PROCESSING",
                    leaseExpiresAt: { lt: now }
                  }
                ]
              },
              data: {
                status: "PROCESSING",
                lockedAt: now,
                lockedBy: params.workerId,
                leaseExpiresAt,
                attempts: { increment: 1 }
              }
            });
            if (res.count === 0) {
              continue;
            }
          } else {
            const existing = (await tx.outboxEvent.findUnique?.({
              where: { id }
            })) as OutboxEventRecord | null;
            if (!existing) continue;
            await tx.outboxEvent.update({
              where: { id },
              data: {
                status: "PROCESSING",
                lockedAt: now,
                lockedBy: params.workerId,
                leaseExpiresAt,
                attempts: existing.attempts + 1
              }
            });
          }

          if (typeof tx.outboxEvent.findUnique === "function") {
            const updated = (await tx.outboxEvent.findUnique({
              where: { id }
            })) as OutboxEventRecord | null;
            if (updated) {
              claimed.push(updated);
            }
          }
        }

        return claimed;
      });
    },

    async markDispatched(id: string): Promise<OutboxEventRecord> {
      return (await prisma.outboxEvent.update({
        where: { id },
        data: {
          status: "DISPATCHED",
          processedAt: new Date(),
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
          nextRetryAt: null,
          lastError: null
        }
      })) as OutboxEventRecord;
    },

    async markDispatchedIfOwned(
      id: string,
      workerId: string,
      now: Date = new Date()
    ): Promise<boolean> {
      if (typeof prisma.outboxEvent.updateMany === "function") {
        const res = await prisma.outboxEvent.updateMany({
          where: {
            id,
            status: "PROCESSING",
            lockedBy: workerId
          },
          data: {
            status: "DISPATCHED",
            processedAt: now,
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
            nextRetryAt: null,
            lastError: null
          }
        });
        return res.count > 0;
      }

      await this.markDispatched(id);
      return true;
    },

    async scheduleRetry(
      params: ScheduleOutboxRetryParams
    ): Promise<OutboxEventRecord | null> {
      const safeError = sanitizeErrorText(params.lastError);

      if (typeof prisma.outboxEvent.updateMany === "function") {
        const res = await prisma.outboxEvent.updateMany({
          where: {
            id: params.id,
            status: "PROCESSING",
            ...(params.workerId ? { lockedBy: params.workerId } : {})
          },
          data: {
            status: "PENDING",
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
            nextRetryAt: params.nextRetryAt,
            lastError: safeError
          }
        });
        if (res.count === 0) {
          return null;
        }
        if (typeof prisma.outboxEvent.findUnique === "function") {
          return (await prisma.outboxEvent.findUnique({
            where: { id: params.id }
          })) as OutboxEventRecord | null;
        }
      }

      return (await prisma.outboxEvent.update({
        where: { id: params.id },
        data: {
          status: "PENDING",
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
          nextRetryAt: params.nextRetryAt,
          lastError: safeError
        }
      })) as OutboxEventRecord;
    },

    async markFailed(
      id: string,
      lastError: string
    ): Promise<OutboxEventRecord> {
      return (await prisma.outboxEvent.update({
        where: { id },
        data: {
          status: "FAILED",
          processedAt: new Date(),
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
          nextRetryAt: null,
          lastError: sanitizeErrorText(lastError)
        }
      })) as OutboxEventRecord;
    },

    async markFailedIfOwned(
      id: string,
      workerId: string,
      lastError: string,
      now: Date = new Date()
    ): Promise<boolean> {
      const safeError = sanitizeErrorText(lastError);
      if (typeof prisma.outboxEvent.updateMany === "function") {
        const res = await prisma.outboxEvent.updateMany({
          where: {
            id,
            status: "PROCESSING",
            lockedBy: workerId
          },
          data: {
            status: "FAILED",
            processedAt: now,
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
            nextRetryAt: null,
            lastError: safeError
          }
        });
        return res.count > 0;
      }

      await this.markFailed(id, safeError);
      return true;
    }
  };
}
