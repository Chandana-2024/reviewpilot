import type { PrismaClientLike } from "./client.js";
import type { OutboxEventRecord } from "./types.js";

export interface CreateOutboxEventInput {
  eventType: string;
  aggregateId: string;
  payload: unknown;
  reviewJobId?: string | null | undefined;
}

export interface OutboxRepository {
  create(input: CreateOutboxEventInput): Promise<OutboxEventRecord>;
  findPending(limit?: number): Promise<OutboxEventRecord[]>;
  markDispatched(id: string): Promise<OutboxEventRecord>;
  markFailed(id: string, lastError: string): Promise<OutboxEventRecord>;
}

export function createOutboxRepository(
  prisma: PrismaClientLike
): OutboxRepository {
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

    async markDispatched(id: string): Promise<OutboxEventRecord> {
      return (await prisma.outboxEvent.update({
        where: { id },
        data: {
          status: "DISPATCHED",
          processedAt: new Date(),
          lastError: null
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
          lastError: lastError.slice(0, 500)
        }
      })) as OutboxEventRecord;
    }
  };
}
