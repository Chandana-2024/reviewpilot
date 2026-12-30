import { describe, expect, it } from "vitest";
import {
  compareReviewJobOrder,
  createPersistenceUnit,
  PRISMA_REAL_CLIENT,
  type InstallationRecord,
  type OutboxEventRecord,
  type PrismaClientLike,
  type ReviewFindingRecord,
  type ReviewJobRecord,
  type ReviewResultRecord,
  type WebhookDeliveryRecord
} from "../db/index.js";
import type { NormalizedWebhookEvent } from "../github/index.js";
import { createOutboxDispatcher } from "../outbox/index.js";
import {
  buildPrReviewJobId,
  createReviewQueueManager,
  loadQueueConfigFromEnv,
  QueueUnavailableError,
  type BullJobLike,
  type BullQueueLike,
  type RedisLike,
  type ReviewPilotJobPayload
} from "../queue/index.js";

interface MockState {
  installations: Map<number, InstallationRecord>;
  deliveries: Map<string, WebhookDeliveryRecord>;
  jobs: Map<string, ReviewJobRecord>;
  outbox: OutboxEventRecord[];
  results: Map<string, ReviewResultRecord>;
  findings: ReviewFindingRecord[];
  seq: number;
  lockedRowIds: Set<string>;
}

function createOutboxMockPrisma(options?: { simulateSqlSkipLocked?: boolean }) {
  const state: MockState = {
    installations: new Map(),
    deliveries: new Map(),
    jobs: new Map(),
    outbox: [],
    results: new Map(),
    findings: [],
    seq: 0,
    lockedRowIds: new Set()
  };

  const capturedSql: string[] = [];

  function matchesWhere(
    row: OutboxEventRecord,
    where: Record<string, unknown> | undefined
  ): boolean {
    if (!where) return true;
    if (typeof where.id === "string" && row.id !== where.id) return false;
    if (
      typeof where.id === "object" &&
      where.id !== null &&
      "in" in where.id &&
      Array.isArray((where.id as { in: unknown[] }).in)
    ) {
      if (!(where.id as { in: unknown[] }).in.includes(row.id)) return false;
    }
    if (typeof where.status === "string" && row.status !== where.status)
      return false;
    if (typeof where.lockedBy === "string" && row.lockedBy !== where.lockedBy)
      return false;
    if (Array.isArray(where.OR)) {
      const anyMatch = where.OR.some((clause) =>
        matchesWhere(row, clause as Record<string, unknown>)
      );
      if (!anyMatch) return false;
    }
    if (where.nextRetryAt !== undefined) {
      if (where.nextRetryAt === null) {
        if (row.nextRetryAt !== null && row.nextRetryAt !== undefined)
          return false;
      } else if (
        typeof where.nextRetryAt === "object" &&
        where.nextRetryAt !== null &&
        "lte" in where.nextRetryAt
      ) {
        const lte = (where.nextRetryAt as { lte: Date }).lte;
        if (!row.nextRetryAt || row.nextRetryAt.getTime() > lte.getTime())
          return false;
      }
    }
    if (
      typeof where.leaseExpiresAt === "object" &&
      where.leaseExpiresAt !== null &&
      "lt" in where.leaseExpiresAt
    ) {
      const lt = (where.leaseExpiresAt as { lt: Date }).lt;
      if (!row.leaseExpiresAt || row.leaseExpiresAt.getTime() >= lt.getTime())
        return false;
    }
    return true;
  }

  function makeClient(): PrismaClientLike {
    const client: PrismaClientLike & { [PRISMA_REAL_CLIENT]?: boolean } = {
      ...(options?.simulateSqlSkipLocked ? { [PRISMA_REAL_CLIENT]: true } : {}),
      async $transaction<T>(
        fn: (tx: PrismaClientLike) => Promise<T>
      ): Promise<T> {
        return fn(client);
      },
      async $queryRawUnsafe(query: string, ...values: unknown[]) {
        capturedSql.push(query);
        if (/SELECT "id"\s+FROM "OutboxEvent"/i.test(query)) {
          const now = values[0] as Date;
          const limit = values[1] as number;
          const matches = state.outbox
            .filter(
              (o) =>
                !state.lockedRowIds.has(o.id) &&
                ((o.status === "PENDING" &&
                  (!o.nextRetryAt ||
                    o.nextRetryAt.getTime() <= now.getTime())) ||
                  (o.status === "PROCESSING" &&
                    o.leaseExpiresAt !== null &&
                    o.leaseExpiresAt !== undefined &&
                    o.leaseExpiresAt.getTime() < now.getTime()))
            )
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
            .slice(0, limit)
            .map((o) => ({ id: o.id }));
          return matches;
        }
        return [{ "?column?": 1 }];
      },
      async $disconnect() {},
      installation: {
        async upsert(rawArgs: unknown) {
          const args = rawArgs as {
            where: { installationId: number };
            create: Omit<InstallationRecord, "id" | "createdAt" | "updatedAt">;
            update: Partial<InstallationRecord>;
          };
          const existing = state.installations.get(args.where.installationId);
          const now = new Date();
          if (existing) {
            const updated = { ...existing, ...args.update, updatedAt: now };
            state.installations.set(args.where.installationId, updated);
            return updated;
          }
          const created: InstallationRecord = {
            id: `inst-${++state.seq}`,
            ...args.create,
            createdAt: now,
            updatedAt: now
          };
          state.installations.set(args.where.installationId, created);
          return created;
        },
        async findUnique(rawArgs: unknown) {
          const args = rawArgs as { where: { installationId: number } };
          return state.installations.get(args.where.installationId) ?? null;
        },
        async update(rawArgs: unknown) {
          const args = rawArgs as {
            where: { installationId: number };
            data: Partial<InstallationRecord>;
          };
          const existing = state.installations.get(args.where.installationId);
          if (!existing) throw new Error("Installation not found");
          const updated = {
            ...existing,
            ...args.data,
            updatedAt: new Date()
          };
          state.installations.set(args.where.installationId, updated);
          return updated;
        }
      },
      webhookDelivery: {
        async create(rawArgs: unknown) {
          const args = rawArgs as { data: Partial<WebhookDeliveryRecord> };
          if (state.deliveries.has(args.data.deliveryId!)) {
            throw Object.assign(new Error("Unique constraint failed"), {
              code: "P2002"
            });
          }
          const rec: WebhookDeliveryRecord = {
            id: `deliv-${++state.seq}`,
            deliveryId: args.data.deliveryId!,
            event: args.data.event!,
            action: args.data.action!,
            installationId: args.data.installationId!,
            repositoryId: args.data.repositoryId ?? null,
            pullRequestNumber: args.data.pullRequestNumber ?? null,
            headSha: args.data.headSha ?? null,
            status: args.data.status ?? "RECEIVED",
            receivedAt: new Date(),
            processedAt: null,
            errorCode: null,
            installationRefId: args.data.installationRefId ?? null
          };
          state.deliveries.set(rec.deliveryId, rec);
          return rec;
        },
        async findUnique(rawArgs: unknown) {
          const args = rawArgs as { where: { deliveryId: string } };
          return state.deliveries.get(args.where.deliveryId) ?? null;
        },
        async update(rawArgs: unknown) {
          const args = rawArgs as {
            where: { deliveryId: string };
            data: Partial<WebhookDeliveryRecord>;
          };
          const existing = state.deliveries.get(args.where.deliveryId);
          if (!existing) throw new Error("Not found");
          const updated = { ...existing, ...args.data };
          state.deliveries.set(args.where.deliveryId, updated);
          return updated;
        }
      },
      reviewJob: {
        async create(rawArgs: unknown) {
          const args = rawArgs as { data: Partial<ReviewJobRecord> };
          const seq = ++state.seq;
          const now = new Date(1_700_000_000_000 + seq * 1000);
          const rec: ReviewJobRecord = {
            id: `job-${seq}`,
            sequence: seq,
            jobId: args.data.jobId!,
            installationId: args.data.installationId!,
            repositoryId: args.data.repositoryId!,
            repositoryOwner: args.data.repositoryOwner!,
            repositoryName: args.data.repositoryName!,
            pullRequestNumber: args.data.pullRequestNumber!,
            baseSha: args.data.baseSha!,
            headSha: args.data.headSha!,
            status: args.data.status ?? "RECEIVED",
            attempts: args.data.attempts ?? 0,
            createdAt: now,
            updatedAt: now,
            startedAt: null,
            completedAt: null,
            errorCode: null,
            installationRefId: args.data.installationRefId ?? null
          };
          state.jobs.set(rec.jobId, rec);
          return rec;
        },
        async findUnique(rawArgs: unknown) {
          const args = rawArgs as { where: { jobId: string } };
          return state.jobs.get(args.where.jobId) ?? null;
        },
        async findFirst(rawArgs: unknown) {
          const args = rawArgs as {
            where: {
              installationId: number;
              repositoryId: number;
              pullRequestNumber: number;
            };
          };
          return (
            [...state.jobs.values()]
              .filter(
                (j) =>
                  j.installationId === args.where.installationId &&
                  j.repositoryId === args.where.repositoryId &&
                  j.pullRequestNumber === args.where.pullRequestNumber
              )
              .sort((a, b) => compareReviewJobOrder(b, a))[0] ??
            null
          );
        },
        async findMany() {
          return [...state.jobs.values()];
        },
        async update(rawArgs: unknown) {
          const args = rawArgs as {
            where: { jobId: string };
            data: Partial<ReviewJobRecord>;
          };
          const existing = state.jobs.get(args.where.jobId);
          if (!existing) throw new Error("Job not found");
          const updated = {
            ...existing,
            ...args.data,
            updatedAt: new Date()
          };
          state.jobs.set(args.where.jobId, updated);
          return updated;
        },
        async updateMany(rawArgs: unknown) {
          const args = rawArgs as {
            where: {
              installationId: number;
              repositoryId: number;
              pullRequestNumber: number;
              jobId?: { not?: string };
              status?: { in?: string[] };
            };
            data: Partial<ReviewJobRecord>;
          };
          let count = 0;
          for (const [k, j] of state.jobs.entries()) {
            if (
              j.installationId === args.where.installationId &&
              j.repositoryId === args.where.repositoryId &&
              j.pullRequestNumber === args.where.pullRequestNumber &&
              j.jobId !== args.where.jobId?.not &&
              (!args.where.status?.in ||
                args.where.status.in.includes(j.status))
            ) {
              state.jobs.set(k, { ...j, ...args.data, updatedAt: new Date() });
              count += 1;
            }
          }
          return { count };
        }
      },
      outboxEvent: {
        async create(rawArgs: unknown) {
          const args = rawArgs as {
            data: {
              eventType: string;
              aggregateId: string;
              payload: unknown;
              reviewJobId?: string | null;
            };
          };
          const now = new Date(1_700_000_000_000 + ++state.seq * 1000);
          const rec: OutboxEventRecord = {
            id: `outbox-${state.seq}`,
            eventType: args.data.eventType,
            aggregateId: args.data.aggregateId,
            payload: args.data.payload,
            status: "PENDING",
            attempts: 0,
            createdAt: now,
            updatedAt: now,
            processedAt: null,
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
            nextRetryAt: null,
            lastError: null,
            reviewJobId: args.data.reviewJobId ?? null
          };
          state.outbox.push(rec);
          return rec;
        },
        async findUnique(rawArgs: unknown) {
          const args = rawArgs as { where: { id: string } };
          return state.outbox.find((o) => o.id === args.where.id) ?? null;
        },
        async findMany(rawArgs: unknown) {
          const args = rawArgs as {
            where?: Record<string, unknown>;
            take?: number;
          };
          return state.outbox
            .filter((o) => matchesWhere(o, args.where))
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
            .slice(0, args.take ?? 50);
        },
        async update(rawArgs: unknown) {
          const args = rawArgs as {
            where: { id: string };
            data: Record<string, unknown>;
          };
          const idx = state.outbox.findIndex((o) => o.id === args.where.id);
          if (idx === -1) throw new Error("OutboxEvent not found");
          const current = state.outbox[idx]!;
          const next = { ...current } as Record<string, unknown>;
          for (const [k, v] of Object.entries(args.data)) {
            if (
              k === "attempts" &&
              typeof v === "object" &&
              v !== null &&
              "increment" in v
            ) {
              next[k] = current.attempts + (v as { increment: number }).increment;
            } else {
              next[k] = v;
            }
          }
          next.updatedAt = new Date();
          state.outbox[idx] = next as unknown as OutboxEventRecord;
          return state.outbox[idx]!;
        },
        async updateMany(rawArgs: unknown) {
          const args = rawArgs as {
            where?: Record<string, unknown>;
            data: Record<string, unknown>;
          };
          let count = 0;
          for (let i = 0; i < state.outbox.length; i += 1) {
            const current = state.outbox[i]!;
            if (!matchesWhere(current, args.where)) continue;
            const next = { ...current } as Record<string, unknown>;
            for (const [k, v] of Object.entries(args.data)) {
              if (
                k === "attempts" &&
                typeof v === "object" &&
                v !== null &&
                "increment" in v
              ) {
                next[k] =
                  current.attempts + (v as { increment: number }).increment;
              } else {
                next[k] = v;
              }
            }
            next.updatedAt = new Date();
            state.outbox[i] = next as unknown as OutboxEventRecord;
            count += 1;
          }
          return { count };
        }
      },
      reviewResult: {
        async upsert() {
          throw new Error("Unused");
        },
        async findUnique() {
          return null;
        },
        async findFirst() {
          return null;
        }
      },
      reviewFinding: {
        async createMany() {
          return { count: 0 };
        },
        async deleteMany() {
          return { count: 0 };
        },
        async findMany() {
          return [];
        }
      }
    };
    return client;
  }

  return {
    state,
    capturedSql,
    prisma: makeClient()
  };
}

function createInMemoryQueueTarget(options?: { failEnqueue?: boolean }) {
  const enqueuedJobs = new Map<string, BullJobLike<ReviewPilotJobPayload>>();
  let addCalls = 0;

  const redisFactory = (): RedisLike => {
    const client: RedisLike = {
      status: "ready",
      async connect() {},
      async ping() {
        return "PONG";
      },
      async quit() {
        client.status = "end";
        return "OK";
      },
      disconnect() {
        client.status = "end";
      },
      on() {
        return client;
      }
    };
    return client;
  };

  const queueFactory = <T = ReviewPilotJobPayload>(
    queueName: string
  ): BullQueueLike<T> => ({
    name: queueName,
    async getJob(jobId: string) {
      return (enqueuedJobs.get(jobId) as BullJobLike<T> | undefined) ?? null;
    },
    async add(name, data, opts) {
      if (options?.failEnqueue) {
        throw new Error("Redis ECONNREFUSED redis://:secret@127.0.0.1:6379");
      }
      addCalls += 1;
      const id = opts?.jobId ?? `${name}-${addCalls}`;
      const job: BullJobLike<ReviewPilotJobPayload> = {
        id,
        name,
        data: data as unknown as ReviewPilotJobPayload,
        attemptsMade: 0
      };
      enqueuedJobs.set(id, job);
      return job as unknown as BullJobLike<T>;
    },
    async close() {}
  });

  const cfg = loadQueueConfigFromEnv({ REDIS_URL: "redis://127.0.0.1:6379" })!;
  const queueManager = createReviewQueueManager(cfg, {
    redisClientFactory: redisFactory,
    queueFactory
  });

  return {
    queueManager,
    enqueuedJobs,
    getAddCalls: () => addCalls
  };
}

function makePrWebhook(
  deliveryId: string,
  headSha: string
): Extract<NormalizedWebhookEvent, { event: "pull_request" }> {
  return {
    event: "pull_request",
    action: "opened",
    deliveryId,
    installationId: 700,
    repository: {
      id: 800,
      owner: "Chandana-2024",
      name: "reviewpilot",
      fullName: "Chandana-2024/reviewpilot",
      defaultBranch: "main",
      isPrivate: false
    },
    pullRequest: {
      id: 900,
      number: 12,
      title: "Outbox PR",
      state: "open",
      draft: false,
      baseSha: "1111111111111111111111111111111111111111",
      baseRef: "main",
      headSha,
      headRef: "feat/outbox"
    }
  };
}

describe("PostgreSQL Outbox Dispatcher (mocked Prisma + BullMQ)", () => {
  it("uses FOR UPDATE SKIP LOCKED SQL on real Prisma clients and prevents concurrent duplicate claims", async () => {
    const db = createOutboxMockPrisma({ simulateSqlSkipLocked: true });
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    await persistence.recordWebhookDeliveryWithOutbox(
      makePrWebhook("deliv-sql-1", sha)
    );

    const [batchA, batchB] = await Promise.all([
      persistence.outbox.claimBatch({
        workerId: "dispatcher-a",
        limit: 10,
        leaseDurationMs: 30_000
      }),
      persistence.outbox.claimBatch({
        workerId: "dispatcher-b",
        limit: 10,
        leaseDurationMs: 30_000
      })
    ]);

    expect(db.capturedSql.some((q) => /FOR UPDATE SKIP LOCKED/i.test(q))).toBe(
      true
    );
    expect(batchA.length + batchB.length).toBe(1);
    expect(db.state.outbox[0]!.status).toBe("PROCESSING");
    expect(db.state.outbox[0]!.lockedBy).toBe("dispatcher-a");
  });

  it("dispatches pending outbox events to BullMQ with deterministic jobIds and marks ReviewJob QUEUED", async () => {
    const db = createOutboxMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const queue = createInMemoryQueueTarget();
    const sha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    const persisted = await persistence.recordWebhookDeliveryWithOutbox(
      makePrWebhook("deliv-disp-1", sha)
    );
    expect(db.state.jobs.get(persisted.jobId!)?.status).toBe("PENDING");

    const dispatcher = createOutboxDispatcher({
      persistence,
      queueTarget: queue.queueManager,
      config: { workerId: "disp-1", pollIntervalMs: 1000, batchSize: 10 }
    });

    const summary = await dispatcher.dispatchOnce();
    expect(summary).toEqual({
      claimedCount: 1,
      dispatchedCount: 1,
      duplicateEnqueueCount: 0,
      retriedCount: 0,
      failedCount: 0
    });
    expect(queue.enqueuedJobs.has(persisted.jobId!)).toBe(true);
    expect(db.state.outbox[0]!.status).toBe("DISPATCHED");
    expect(db.state.outbox[0]!.lockedBy).toBeNull();
    expect(db.state.jobs.get(persisted.jobId!)?.status).toBe("QUEUED");
  });

  it("recovers crash window safely via idempotent BullMQ enqueue when job already exists", async () => {
    const db = createOutboxMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const queue = createInMemoryQueueTarget();
    const sha = "cccccccccccccccccccccccccccccccccccccccc";

    const persisted = await persistence.recordWebhookDeliveryWithOutbox(
      makePrWebhook("deliv-crash-1", sha)
    );

    // Simulate job already enqueued in Redis before a prior dispatcher crashed prior to DB update.
    const expectedJobId = buildPrReviewJobId({
      installationId: 700,
      repositoryId: 800,
      pullRequestNumber: 12,
      headSha: sha
    });
    await queue.queueManager.enqueueWebhookEvent(
      makePrWebhook("deliv-crash-1", sha)
    );
    expect(queue.getAddCalls()).toBe(1);

    // Simulate expired PROCESSING lease left behind by crashed dispatcher.
    db.state.outbox[0]!.status = "PROCESSING";
    db.state.outbox[0]!.lockedBy = "crashed-dispatcher";
    db.state.outbox[0]!.leaseExpiresAt = new Date(Date.now() - 10_000);
    db.state.outbox[0]!.attempts = 1;

    const dispatcher = createOutboxDispatcher({
      persistence,
      queueTarget: queue.queueManager,
      config: { workerId: "recovery-dispatcher", leaseDurationMs: 30_000 }
    });

    const summary = await dispatcher.dispatchOnce();
    expect(summary.claimedCount).toBe(1);
    expect(summary.dispatchedCount).toBe(1);
    expect(summary.duplicateEnqueueCount).toBe(1);
    expect(queue.getAddCalls()).toBe(1);
    expect(db.state.outbox[0]!.status).toBe("DISPATCHED");
    expect(db.state.jobs.get(persisted.jobId!)?.status).toBe("QUEUED");
    expect(expectedJobId).toBe(persisted.jobId);
  });

  it("schedules exponential backoff retries on enqueue failure and marks FAILED after maxAttempts", async () => {
    const db = createOutboxMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const failingQueue = createInMemoryQueueTarget({ failEnqueue: true });
    const sha = "dddddddddddddddddddddddddddddddddddddddd";

    const persisted = await persistence.recordWebhookDeliveryWithOutbox(
      makePrWebhook("deliv-retry-1", sha)
    );

    let clockMs = 1_700_000_000_000;
    const dispatcher = createOutboxDispatcher({
      persistence,
      queueTarget: failingQueue.queueManager,
      now: () => new Date(clockMs),
      config: {
        workerId: "retry-disp",
        maxAttempts: 2,
        backoffDelayMs: 2000,
        leaseDurationMs: 10_000
      }
    });

    // Attempt 1 fails -> scheduled for retry at +2000ms without losing event
    const res1 = await dispatcher.dispatchOnce();
    expect(res1.retriedCount).toBe(1);
    expect(res1.failedCount).toBe(0);
    expect(db.state.outbox[0]!.status).toBe("PENDING");
    expect(db.state.outbox[0]!.attempts).toBe(1);
    expect(db.state.outbox[0]!.nextRetryAt?.getTime()).toBe(clockMs + 2000);
    expect(db.state.outbox[0]!.lastError).not.toContain("secret");

    // Before nextRetryAt -> not claimed
    clockMs += 1000;
    const resEarly = await dispatcher.dispatchOnce();
    expect(resEarly.claimedCount).toBe(0);

    // At nextRetryAt -> Attempt 2 fails -> hits maxAttempts=2 -> FAILED
    clockMs += 1000;
    const res2 = await dispatcher.dispatchOnce();
    expect(res2.claimedCount).toBe(1);
    expect(res2.failedCount).toBe(1);
    expect(db.state.outbox[0]!.status).toBe("FAILED");
    expect(db.state.jobs.get(persisted.jobId!)?.status).toBe("FAILED");
    expect(db.state.jobs.get(persisted.jobId!)?.errorCode).toBe(
      "OUTBOX_DISPATCH_EXHAUSTED"
    );
  });

  it("marks malformed outbox payloads FAILED immediately without retrying", async () => {
    const db = createOutboxMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const queue = createInMemoryQueueTarget();

    await persistence.outbox.create({
      eventType: "PR_REVIEW_REQUESTED",
      aggregateId: "bad-job-id",
      payload: { broken: true }
    });

    const dispatcher = createOutboxDispatcher({
      persistence,
      queueTarget: queue.queueManager,
      config: { workerId: "bad-payload-disp", maxAttempts: 5 }
    });

    const summary = await dispatcher.dispatchOnce();
    expect(summary.failedCount).toBe(1);
    expect(db.state.outbox[0]!.status).toBe("FAILED");
    expect(queue.getAddCalls()).toBe(0);
  });

  it("does not allow QueueUnavailableError details to leak Redis passwords", async () => {
    const db = createOutboxMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    await persistence.recordWebhookDeliveryWithOutbox(
      makePrWebhook("deliv-sec-1", "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee")
    );

    const dispatcher = createOutboxDispatcher({
      persistence,
      queueTarget: {
        async enqueueJobPayload() {
          throw new QueueUnavailableError(
            "Redis down redis://:topSecretRedisPass@localhost:6379",
            "QUEUE_UNAVAILABLE"
          );
        }
      },
      config: { workerId: "sec-disp", maxAttempts: 3 }
    });

    await dispatcher.dispatchOnce();
    expect(db.state.outbox[0]!.lastError).not.toContain("topSecretRedisPass");
  });

  it("prevents stale dispatcher from overwriting a DISPATCHED event with FAILED via markFailedIfOwned", async () => {
    const db = createOutboxMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "ffffffffffffffffffffffffffffffffffffffff";

    await persistence.recordWebhookDeliveryWithOutbox(
      makePrWebhook("deliv-own-1", sha)
    );

    const claimed = await persistence.outbox.claimBatch({
      workerId: "stale-worker",
      limit: 1,
      leaseDurationMs: 1000,
      now: new Date(1_700_000_000_000)
    });
    expect(claimed).toHaveLength(1);

    // Lease expires and another dispatcher claims & dispatches it
    const reclaimed = await persistence.outbox.claimBatch({
      workerId: "fresh-worker",
      limit: 1,
      leaseDurationMs: 30_000,
      now: new Date(1_700_000_010_000)
    });
    expect(reclaimed).toHaveLength(1);
    const markedDispatched = await persistence.outbox.markDispatchedIfOwned(
      reclaimed[0]!.id,
      "fresh-worker"
    );
    expect(markedDispatched).toBe(true);

    // Stale worker cannot mark it FAILED
    const staleFailed = await persistence.outbox.markFailedIfOwned(
      claimed[0]!.id,
      "stale-worker",
      "stale timeout"
    );
    expect(staleFailed).toBe(false);
    expect(db.state.outbox[0]!.status).toBe("DISPATCHED");
  });

  it("replays a failed BullMQ job instead of dropping it when outbox dispatches a retry", async () => {
    const db = createOutboxMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "1212121212121212121212121212121212121212";
    const queue = createInMemoryQueueTarget();

    const persisted = await persistence.recordWebhookDeliveryWithOutbox(
      makePrWebhook("deliv-replay-1", sha)
    );

    let retried = false;
    let retryCallArgs: unknown[] = [];
    queue.enqueuedJobs.set(persisted.jobId!, {
      id: persisted.jobId!,
      name: "pull-request-review",
      data: db.state.outbox[0]!.payload as ReviewPilotJobPayload,
      attemptsMade: 3,
      failedReason: "Previous failure",
      async getState() {
        return "failed";
      },
      async retry(...args: unknown[]) {
        retried = true;
        retryCallArgs = args;
      }
    });

    const dispatcher = createOutboxDispatcher({
      persistence,
      queueTarget: queue.queueManager,
      config: { workerId: "replay-disp" }
    });

    const summary = await dispatcher.dispatchOnce();
    expect(retried).toBe(true);
    expect(retryCallArgs).toEqual([
      "failed",
      { resetAttemptsMade: true, resetAttemptsStarted: true }
    ]);
    expect(summary.dispatchedCount).toBe(1);
    expect(summary.duplicateEnqueueCount).toBe(0);
    expect(db.state.jobs.get(persisted.jobId!)?.status).toBe("QUEUED");
  });
});
