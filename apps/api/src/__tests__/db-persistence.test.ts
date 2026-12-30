import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import {
  closeDatabaseConnection,
  compareReviewJobOrder,
  createPersistenceUnit,
  createPrismaClient,
  DatabaseUnavailableError,
  InvalidJobStateTransitionError,
  loadDatabaseConfigFromEnv,
  redactDatabaseUrl,
  validateDatabaseConfig,
  verifyDatabaseConnection,
  type InstallationRecord,
  type OutboxEventRecord,
  type PrismaClientLike,
  type ReviewJobRecord,
  type WebhookDeliveryRecord
} from "../db/index.js";
import type { NormalizedWebhookEvent } from "../github/index.js";
import { buildPrReviewJobId } from "../queue/job-types.js";

interface MockDbState {
  installations: Map<number, InstallationRecord>;
  deliveries: Map<string, WebhookDeliveryRecord>;
  jobs: Map<string, ReviewJobRecord>;
  outbox: OutboxEventRecord[];
  seq: number;
}

function cloneState(state: MockDbState): MockDbState {
  return {
    installations: new Map(
      [...state.installations.entries()].map(([k, v]) => [k, { ...v }])
    ),
    deliveries: new Map(
      [...state.deliveries.entries()].map(([k, v]) => [k, { ...v }])
    ),
    jobs: new Map([...state.jobs.entries()].map(([k, v]) => [k, { ...v }])),
    outbox: state.outbox.map((o) => ({ ...o })),
    seq: state.seq
  };
}

function createTransactionalMockPrisma(options?: {
  failOutbox?: boolean;
  failDb?: boolean;
  supportCreateMany?: boolean;
  forceConcurrentConflictOnFirstFind?: boolean;
}) {
  let state: MockDbState = {
    installations: new Map(),
    deliveries: new Map(),
    jobs: new Map(),
    outbox: [],
    seq: 0
  };
  let disconnected = false;
  let createCalls = 0;
  let createManyCalls = 0;
  let findUniqueCalls = 0;

  function makeDelegates(targetState?: MockDbState): PrismaClientLike {
    const getTarget = () => targetState ?? state;
    const nextId = (prefix: string) => `${prefix}-${++getTarget().seq}`;
    return {
      async $transaction<T>(fn: (tx: PrismaClientLike) => Promise<T>): Promise<T> {
        if (options?.failDb) {
          throw new Error(
            "Connection refused postgresql://user:secretpass@localhost:5432/reviewpilot"
          );
        }
        // Snapshot for true atomic rollback on throw
        const snapshot = cloneState(state);
        const txClient = makeDelegates(snapshot);
        const result = await fn(txClient);
        state = snapshot;
        return result;
      },
      async $queryRawUnsafe() {
        if (options?.failDb) {
          throw new Error(
            "ECONNREFUSED postgresql://user:secretpass@localhost:5432/reviewpilot"
          );
        }
        return [{ "?column?": 1 }];
      },
      async $disconnect() {
        disconnected = true;
      },
      installation: {
        async upsert(rawArgs: unknown) {
          const s = getTarget();
          const args = rawArgs as {
            where: { installationId: number };
            create: Omit<InstallationRecord, "id" | "createdAt" | "updatedAt">;
            update: Partial<InstallationRecord>;
          };
          const existing = s.installations.get(args.where.installationId);
          const now = new Date();
          if (existing) {
            const updated: InstallationRecord = {
              ...existing,
              ...args.update,
              updatedAt: now
            };
            s.installations.set(args.where.installationId, updated);
            return updated;
          }
          const created: InstallationRecord = {
            id: nextId("inst"),
            ...args.create,
            createdAt: now,
            updatedAt: now
          };
          s.installations.set(args.where.installationId, created);
          return created;
        },
        async findUnique(rawArgs: unknown) {
          const s = getTarget();
          const args = rawArgs as { where: { installationId: number } };
          return s.installations.get(args.where.installationId) ?? null;
        },
        async update(rawArgs: unknown) {
          const s = getTarget();
          const args = rawArgs as {
            where: { installationId: number };
            data: Partial<InstallationRecord>;
          };
          const existing = s.installations.get(args.where.installationId);
          if (!existing) throw new Error("Not found");
          const updated: InstallationRecord = {
            ...existing,
            ...args.data,
            updatedAt: new Date()
          };
          s.installations.set(args.where.installationId, updated);
          return updated;
        }
      },
      webhookDelivery: {
        async create(rawArgs: unknown) {
          createCalls += 1;
          const s = getTarget();
          const args = rawArgs as {
            data: Omit<WebhookDeliveryRecord, "id" | "receivedAt" | "processedAt" | "errorCode">;
          };
          if (s.deliveries.has(args.data.deliveryId)) {
            throw Object.assign(new Error("Unique constraint failed on deliveryId"), {
              code: "P2002"
            });
          }
          const rec: WebhookDeliveryRecord = {
            id: nextId("deliv"),
            deliveryId: args.data.deliveryId,
            event: args.data.event,
            action: args.data.action,
            installationId: args.data.installationId,
            repositoryId: args.data.repositoryId ?? null,
            pullRequestNumber: args.data.pullRequestNumber ?? null,
            headSha: args.data.headSha ?? null,
            status: args.data.status ?? "RECEIVED",
            receivedAt: new Date(),
            processedAt: null,
            errorCode: null,
            installationRefId: args.data.installationRefId ?? null
          };
          s.deliveries.set(rec.deliveryId, rec);
          return rec;
        },
        ...(options?.supportCreateMany
          ? {
              async createMany(rawArgs: unknown) {
                createManyCalls += 1;
                const s = getTarget();
                const args = rawArgs as {
                  data: Array<
                    Omit<
                      WebhookDeliveryRecord,
                      "id" | "receivedAt" | "processedAt" | "errorCode"
                    >
                  >;
                  skipDuplicates?: boolean;
                };
                let count = 0;
                for (const item of args.data) {
                  if (s.deliveries.has(item.deliveryId)) {
                    if (args.skipDuplicates) {
                      continue;
                    }
                    throw Object.assign(
                      new Error("Unique constraint failed on deliveryId"),
                      { code: "P2002" }
                    );
                  }
                  const rec: WebhookDeliveryRecord = {
                    id: nextId("deliv"),
                    deliveryId: item.deliveryId,
                    event: item.event,
                    action: item.action,
                    installationId: item.installationId,
                    repositoryId: item.repositoryId ?? null,
                    pullRequestNumber: item.pullRequestNumber ?? null,
                    headSha: item.headSha ?? null,
                    status: item.status ?? "RECEIVED",
                    receivedAt: new Date(),
                    processedAt: null,
                    errorCode: null,
                    installationRefId: item.installationRefId ?? null
                  };
                  s.deliveries.set(rec.deliveryId, rec);
                  count += 1;
                }
                return { count };
              }
            }
          : {}),
        async findUnique(rawArgs: unknown) {
          findUniqueCalls += 1;
          if (options?.forceConcurrentConflictOnFirstFind && findUniqueCalls === 2) {
            // Simulate a concurrent request racing past findUnique before the winner commits.
            return null;
          }
          const s = getTarget();
          const args = rawArgs as { where: { deliveryId: string } };
          return s.deliveries.get(args.where.deliveryId) ?? null;
        },
        async update(rawArgs: unknown) {
          const s = getTarget();
          const args = rawArgs as {
            where: { deliveryId: string };
            data: Partial<WebhookDeliveryRecord>;
          };
          const existing = s.deliveries.get(args.where.deliveryId);
          if (!existing) throw new Error("Delivery not found");
          const updated: WebhookDeliveryRecord = { ...existing, ...args.data };
          s.deliveries.set(args.where.deliveryId, updated);
          return updated;
        }
      },
      reviewJob: {
        async create(rawArgs: unknown) {
          const s = getTarget();
          const args = rawArgs as { data: Partial<ReviewJobRecord> };
          const jobId = args.data.jobId!;
          if (s.jobs.has(jobId)) {
            throw Object.assign(new Error("Unique constraint failed on jobId"), {
              code: "P2002"
            });
          }
          const id = nextId("job");
          const seq = getTarget().seq;
          const now = new Date(1_700_000_000_000 + seq * 1000);
          const rec: ReviewJobRecord = {
            id,
            sequence: seq,
            jobId,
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
          s.jobs.set(jobId, rec);
          return rec;
        },
        async findUnique(rawArgs: unknown) {
          const s = getTarget();
          const args = rawArgs as { where: { jobId: string } };
          return s.jobs.get(args.where.jobId) ?? null;
        },
        async findFirst(rawArgs: unknown) {
          const s = getTarget();
          const args = rawArgs as {
            where: {
              installationId: number;
              repositoryId: number;
              pullRequestNumber: number;
            };
          };
          const matches = [...s.jobs.values()]
            .filter(
              (j) =>
                j.installationId === args.where.installationId &&
                j.repositoryId === args.where.repositoryId &&
                j.pullRequestNumber === args.where.pullRequestNumber
            )
            .sort((a, b) => compareReviewJobOrder(b, a));
          return matches[0] ?? null;
        },
        async findMany() {
          return [...getTarget().jobs.values()];
        },
        async update(rawArgs: unknown) {
          const s = getTarget();
          const args = rawArgs as {
            where: { jobId: string };
            data: Partial<ReviewJobRecord>;
          };
          const existing = s.jobs.get(args.where.jobId);
          if (!existing) throw new Error("ReviewJob not found");
          const updated: ReviewJobRecord = {
            ...existing,
            ...args.data,
            updatedAt: new Date()
          };
          s.jobs.set(args.where.jobId, updated);
          return updated;
        },
        async updateMany(rawArgs: unknown) {
          const s = getTarget();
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
          for (const [key, job] of s.jobs.entries()) {
            if (
              job.installationId === args.where.installationId &&
              job.repositoryId === args.where.repositoryId &&
              job.pullRequestNumber === args.where.pullRequestNumber &&
              job.jobId !== args.where.jobId?.not &&
              (!args.where.status?.in ||
                args.where.status.in.includes(job.status))
            ) {
              s.jobs.set(key, { ...job, ...args.data, updatedAt: new Date() });
              count += 1;
            }
          }
          return { count };
        }
      },
      outboxEvent: {
        async create(rawArgs: unknown) {
          const s = getTarget();
          if (options?.failOutbox) {
            throw new Error("Simulated outbox insert failure");
          }
          const args = rawArgs as {
            data: {
              eventType: string;
              aggregateId: string;
              payload: unknown;
              reviewJobId?: string | null;
            };
          };
          const rec: OutboxEventRecord = {
            id: nextId("outbox"),
            eventType: args.data.eventType,
            aggregateId: args.data.aggregateId,
            payload: args.data.payload,
            status: "PENDING",
            attempts: 0,
            createdAt: new Date(),
            processedAt: null,
            lastError: null,
            reviewJobId: args.data.reviewJobId ?? null
          };
          s.outbox.push(rec);
          return rec;
        },
        async findMany(rawArgs: unknown) {
          const s = getTarget();
          const args = rawArgs as { where?: { status?: string }; take?: number };
          return s.outbox
            .filter((o) => !args.where?.status || o.status === args.where.status)
            .slice(0, args.take ?? 50);
        },
        async update(rawArgs: unknown) {
          const s = getTarget();
          const args = rawArgs as {
            where: { id: string };
            data: Partial<OutboxEventRecord>;
          };
          const idx = s.outbox.findIndex((o) => o.id === args.where.id);
          if (idx === -1) throw new Error("Outbox not found");
          s.outbox[idx] = { ...s.outbox[idx]!, ...args.data };
          return s.outbox[idx]!;
        }
      }
    };
  }

  return {
    getState: () => state,
    isDisconnected: () => disconnected,
    getCounters: () => ({ createCalls, createManyCalls, findUniqueCalls }),
    prisma: makeDelegates()
  };
}

function makePrEvent(
  headSha: string,
  deliveryId: string,
  action: "opened" | "synchronize" = "opened"
): Extract<NormalizedWebhookEvent, { event: "pull_request" }> {
  return {
    event: "pull_request",
    action,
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
      number: 42,
      title: "Add Prisma persistence",
      state: "open",
      draft: false,
      baseSha: "1111111111111111111111111111111111111111",
      baseRef: "main",
      headSha,
      headRef: "feat/prisma"
    }
  };
}

describe("PostgreSQL + Prisma persistence layer (mocked Prisma)", () => {
  it("validates database configuration, redacts DB credentials, and supports client init/close", async () => {
    expect(loadDatabaseConfigFromEnv({} as NodeJS.ProcessEnv)).toBeNull();

    expect(() =>
      validateDatabaseConfig({
        databaseUrl: "mysql://admin:secret@localhost:3306/db"
      })
    ).toThrow(/Invalid database configuration/);

    let errMsg = "";
    try {
      validateDatabaseConfig({
        databaseUrl: "mysql://admin:superSecretDbPass@localhost:3306/db"
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).not.toContain("superSecretDbPass");
    expect(
      redactDatabaseUrl("postgresql://postgres:mySecret@db.local:5432/app")
    ).toBe("postgresql://%5BREDACTED%5D:%5BREDACTED%5D@db.local:5432/app");

    const mock = createTransactionalMockPrisma();
    const cfg = validateDatabaseConfig({
      databaseUrl: "postgresql://postgres:pass@127.0.0.1:5432/reviewpilot"
    });
    const client = createPrismaClient(cfg, () => mock.prisma);
    await verifyDatabaseConnection(client);
    await closeDatabaseConnection(client);
    expect(mock.isDisconnected()).toBe(true);
  });

  it("persists webhook deliveries, review jobs, and outbox events atomically and handles duplicates", async () => {
    const mock = createTransactionalMockPrisma();
    const unit = createPersistenceUnit(mock.prisma);
    const shaA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    const first = await unit.recordWebhookDeliveryWithOutbox(
      makePrEvent(shaA, "deliv-db-1")
    );
    expect(first.duplicateDelivery).toBe(false);
    expect(first.duplicateJob).toBe(false);
    expect(first.outboxEventId).toBeTruthy();
    expect(first.reviewJobStatus).toBe("PENDING");

    expect(mock.getState().deliveries.get("deliv-db-1")?.status).toBe(
      "PROCESSED"
    );
    expect(mock.getState().outbox).toHaveLength(1);
    expect(mock.getState().outbox[0]!.status).toBe("PENDING");

    // Same deliveryId -> duplicateDelivery, zero new jobs or outbox events
    const dupDeliv = await unit.recordWebhookDeliveryWithOutbox(
      makePrEvent(shaA, "deliv-db-1")
    );
    expect(dupDeliv.duplicateDelivery).toBe(true);
    expect(mock.getState().jobs.size).toBe(1);
    expect(mock.getState().outbox).toHaveLength(1);

    // Different deliveryId for SAME PR and SAME headSha -> idempotent job (no duplicate ReviewJob/Outbox)
    const sameSha = await unit.recordWebhookDeliveryWithOutbox(
      makePrEvent(shaA, "deliv-db-2", "synchronize")
    );
    expect(sameSha.duplicateDelivery).toBe(false);
    expect(sameSha.duplicateJob).toBe(true);
    expect(sameSha.jobId).toBe(first.jobId);
    expect(mock.getState().jobs.size).toBe(1);
    expect(mock.getState().outbox).toHaveLength(1);

    // Different headSha -> creates new ReviewJob, supersedes older PENDING job, adds new OutboxEvent
    const shaB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const newer = await unit.recordWebhookDeliveryWithOutbox(
      makePrEvent(shaB, "deliv-db-3", "synchronize")
    );
    expect(newer.duplicateDelivery).toBe(false);
    expect(newer.duplicateJob).toBe(false);
    expect(newer.jobId).not.toBe(first.jobId);
    expect(mock.getState().jobs.size).toBe(2);
    expect(mock.getState().jobs.get(first.jobId!)?.status).toBe("SUPERSEDED");
    expect(mock.getState().jobs.get(newer.jobId!)?.status).toBe("PENDING");
    expect((await unit.listPendingOutboxEvents()).length).toBe(2);
  });

  it("rolls back entire transaction if outbox insert fails and propagates database unavailability safely", async () => {
    const rollbackMock = createTransactionalMockPrisma({ failOutbox: true });
    const unit = createPersistenceUnit(rollbackMock.prisma);

    await expect(
      unit.recordWebhookDeliveryWithOutbox(
        makePrEvent("cccccccccccccccccccccccccccccccccccccccc", "deliv-rb-1")
      )
    ).rejects.toThrow(DatabaseUnavailableError);

    // Delivery and ReviewJob were rolled back atomically
    expect(rollbackMock.getState().deliveries.size).toBe(0);
    expect(rollbackMock.getState().jobs.size).toBe(0);
    expect(rollbackMock.getState().outbox).toHaveLength(0);

    const dbDownMock = createTransactionalMockPrisma({ failDb: true });
    let errText = "";
    try {
      await verifyDatabaseConnection(dbDownMock.prisma);
    } catch (err) {
      errText = err instanceof Error ? err.message : String(err);
    }
    expect(errText).not.toContain("secretpass");
  });

  it("persists installation lifecycle states and enforces valid job state transitions", async () => {
    const mock = createTransactionalMockPrisma();
    const unit = createPersistenceUnit(mock.prisma);

    await unit.recordWebhookDeliveryWithOutbox({
      event: "installation",
      action: "created",
      deliveryId: "inst-d1",
      installationId: 700,
      account: { login: "Chandana-2024", type: "User" },
      repositories: []
    });
    expect(mock.getState().installations.get(700)?.status).toBe("ACTIVE");

    await unit.recordWebhookDeliveryWithOutbox({
      event: "installation",
      action: "suspend",
      deliveryId: "inst-d2",
      installationId: 700,
      account: { login: "Chandana-2024", type: "User" },
      repositories: []
    });
    expect(mock.getState().installations.get(700)?.status).toBe("SUSPENDED");

    await unit.recordWebhookDeliveryWithOutbox({
      event: "installation",
      action: "deleted",
      deliveryId: "inst-d3",
      installationId: 700,
      account: { login: "Chandana-2024", type: "User" },
      repositories: []
    });
    const deleted = mock.getState().installations.get(700)!;
    expect(deleted.status).toBe("DELETED");
    expect(deleted.deletedAt).toBeInstanceOf(Date);

    // Job lifecycle transitions + retry without duplicate row + stale protection
    const sha1 = "1111111111111111111111111111111111111111";
    const sha2 = "2222222222222222222222222222222222222222";
    const job1 = await unit.recordWebhookDeliveryWithOutbox(
      makePrEvent(sha1, "j-d1")
    );
    await unit.reviewJobs.transitionStatus(job1.jobId!, "QUEUED");
    await unit.reviewJobs.transitionStatus(job1.jobId!, "PROCESSING");
    await unit.reviewJobs.transitionStatus(job1.jobId!, "FAILED", {
      errorCode: "RATE_LIMITED"
    });
    // Retry FAILED -> PENDING increments attempts without creating duplicate job
    const retried = await unit.reviewJobs.retryJob(job1.jobId!);
    expect(retried.status).toBe("PENDING");
    expect(retried.attempts).toBe(1);

    await unit.reviewJobs.transitionStatus(job1.jobId!, "QUEUED");
    await unit.reviewJobs.transitionStatus(job1.jobId!, "PROCESSING");
    await unit.reviewJobs.transitionStatus(job1.jobId!, "COMPLETED");

    // Invalid transition COMPLETED -> PROCESSING is rejected
    await expect(
      unit.reviewJobs.transitionStatus(job1.jobId!, "PROCESSING")
    ).rejects.toThrow(InvalidJobStateTransitionError);

    // Stale FAILED older job cannot resurrect once newer headSha exists
    const olderJobId = buildPrReviewJobId({
      installationId: 700,
      repositoryId: 800,
      pullRequestNumber: 99,
      headSha: sha1
    });
    const jobOlder = await unit.reviewJobs.create({
      jobId: olderJobId,
      installationId: 700,
      repositoryId: 800,
      repositoryOwner: "Chandana-2024",
      repositoryName: "reviewpilot",
      pullRequestNumber: 99,
      baseSha: sha1,
      headSha: sha1,
      status: "FAILED"
    });
    await unit.recordWebhookDeliveryWithOutbox({
      ...makePrEvent(sha2, "j-d2"),
      pullRequest: {
        ...makePrEvent(sha2, "j-d2").pullRequest!,
        number: 99,
        headSha: sha2
      }
    } as NormalizedWebhookEvent);

    const staleAttempt = await unit.recordWebhookDeliveryWithOutbox({
      ...makePrEvent(sha1, "j-d3"),
      pullRequest: {
        ...makePrEvent(sha1, "j-d3").pullRequest!,
        number: 99,
        headSha: sha1
      }
    } as NormalizedWebhookEvent);
    expect(staleAttempt.outboxEventId).toBeNull();
    expect(staleAttempt.duplicateJob).toBe(true);
    expect(staleAttempt.reviewJobStatus).toBe("SUPERSEDED");
    expect((await unit.reviewJobs.findByJobId(jobOlder.jobId))?.status).toBe(
      "SUPERSEDED"
    );
  });

  it("checks existing deliveryId before inserting and handles concurrent duplicates cleanly without throwing", async () => {
    const shaA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    // 1. Sequential redelivery is caught by findByDeliveryId without attempting insert.
    const seqMock = createTransactionalMockPrisma({ supportCreateMany: true });
    const seqUnit = createPersistenceUnit(seqMock.prisma);

    const first = await seqUnit.recordWebhookDeliveryWithOutbox(
      makePrEvent(shaA, "seq-deliv-1")
    );
    expect(first.duplicateDelivery).toBe(false);
    expect(seqMock.getCounters().createManyCalls).toBe(1);

    const second = await seqUnit.recordWebhookDeliveryWithOutbox(
      makePrEvent(shaA, "seq-deliv-1")
    );
    expect(second).toMatchObject({
      duplicateDelivery: true,
      duplicateJob: false,
      deliveryId: "seq-deliv-1",
      jobId: null,
      outboxEventId: null,
      reviewJobStatus: null
    });
    expect(seqMock.getCounters().createManyCalls).toBe(1);
    expect(seqMock.getCounters().createCalls).toBe(0);

    // 2. Concurrent race: 2nd request slips past findUnique, hits skipDuplicates ON CONFLICT DO NOTHING.
    const raceMock = createTransactionalMockPrisma({
      supportCreateMany: true,
      forceConcurrentConflictOnFirstFind: true
    });
    const raceUnit = createPersistenceUnit(raceMock.prisma);

    const winner = await raceUnit.recordWebhookDeliveryWithOutbox(
      makePrEvent(shaA, "race-deliv-1")
    );
    expect(winner.duplicateDelivery).toBe(false);

    const loser = await raceUnit.recordWebhookDeliveryWithOutbox(
      makePrEvent(shaA, "race-deliv-1")
    );
    expect(loser).toMatchObject({
      duplicateDelivery: true,
      duplicateJob: false,
      deliveryId: "race-deliv-1",
      jobId: null,
      outboxEventId: null,
      reviewJobStatus: null
    });
    expect(raceMock.getState().outbox).toHaveLength(1);
    expect(raceMock.getState().jobs.size).toBe(1);

    // 3. Concurrent race on mock without createMany still falls back safely to P2002 catch.
    const fallbackMock = createTransactionalMockPrisma({
      supportCreateMany: false,
      forceConcurrentConflictOnFirstFind: true
    });
    const fallbackUnit = createPersistenceUnit(fallbackMock.prisma);

    const fbWinner = await fallbackUnit.recordWebhookDeliveryWithOutbox(
      makePrEvent(shaA, "race-fallback-1")
    );
    expect(fbWinner.duplicateDelivery).toBe(false);

    const fbLoser = await fallbackUnit.recordWebhookDeliveryWithOutbox(
      makePrEvent(shaA, "race-fallback-1")
    );
    expect(fbLoser.duplicateDelivery).toBe(true);
    expect(fallbackMock.getState().outbox).toHaveLength(1);
  });
});

describe("Webhook + PostgreSQL persistence HTTP integration", () => {
  const secret = "db_webhook_secret_456";
  let app: FastifyInstance | undefined;

  function makeSignedPrRequest(headSha: string, deliveryId: string) {
    const body = JSON.stringify({
      action: "opened",
      installation: { id: 700 },
      repository: {
        id: 800,
        name: "reviewpilot",
        full_name: "Chandana-2024/reviewpilot",
        owner: { login: "Chandana-2024" }
      },
      pull_request: {
        id: 900,
        number: 42,
        title: "Persist PR",
        state: "open",
        base: { sha: "1111111111111111111111111111111111111111", ref: "main" },
        head: { sha: headSha, ref: "feat/db" }
      }
    });
    const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    return { body, sig, deliveryId };
  }

  beforeEach(() => {
    vi.stubEnv("GITHUB_WEBHOOK_SECRET", secret);
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("REDIS_URL", "");
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.unstubAllEnvs();
  });

  it("persists valid webhooks via transactional outbox, returns 202, and rejects duplicate deliveries via DB constraint", async () => {
    const mock = createTransactionalMockPrisma();
    const persistence = createPersistenceUnit(mock.prisma);
    app = await buildApp({ persistence });

    const req = makeSignedPrRequest(
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "http-db-1"
    );

    const res1 = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": req.sig,
        "x-github-event": "pull_request",
        "x-github-delivery": req.deliveryId
      },
      payload: req.body
    });

    expect(res1.statusCode).toBe(202);
    expect(res1.json()).toMatchObject({
      accepted: true,
      status: "accepted",
      persisted: true
    });
    expect(res1.json().outboxEventId).toBeTruthy();

    // Repeated deliveryId hits DB unique constraint (in-memory dedup disabled when persistence active)
    const resDup = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": req.sig,
        "x-github-event": "pull_request",
        "x-github-delivery": req.deliveryId
      },
      payload: req.body
    });
    expect(resDup.statusCode).toBe(202);
    expect(resDup.json()).toMatchObject({
      accepted: false,
      status: "duplicate",
      duplicate: true
    });
  });

  it("returns 503 when PostgreSQL transaction fails without acknowledging the delivery", async () => {
    const downMock = createTransactionalMockPrisma({ failDb: true });
    const persistence = createPersistenceUnit(downMock.prisma);
    app = await buildApp({ persistence });

    const req = makeSignedPrRequest(
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "http-db-fail-1"
    );

    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": req.sig,
        "x-github-event": "pull_request",
        "x-github-delivery": req.deliveryId
      },
      payload: req.body
    });

    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("DATABASE_UNAVAILABLE");
  });
});

// Separate optional live PostgreSQL integration suite (runs only when DATABASE_LIVE_TEST_URL is set).
const liveDbUrl = process.env.DATABASE_LIVE_TEST_URL?.trim();
describe.skipIf(!liveDbUrl)("Live PostgreSQL + Prisma integration", () => {
  it("connects to PostgreSQL and executes SELECT 1", async () => {
    const cfg = validateDatabaseConfig({ databaseUrl: liveDbUrl! });
    const client = createPrismaClient(cfg);
    await verifyDatabaseConnection(client);
    await closeDatabaseConnection(client);
  });

  it("handles sequential and concurrent duplicate deliveryId cleanly without aborting PostgreSQL transactions", async () => {
    const cfg = validateDatabaseConfig({ databaseUrl: liveDbUrl! });
    const client = createPrismaClient(cfg);
    const unit = createPersistenceUnit(client);
    const uniqueSuffix = Date.now();
    const deliveryId = `live-dup-${uniqueSuffix}`;
    const sha = "dddddddddddddddddddddddddddddddddddddddd";
    const event = makePrEvent(sha, deliveryId);

    try {
      const first = await unit.recordWebhookDeliveryWithOutbox(event);
      expect(first.duplicateDelivery).toBe(false);
      expect(first.outboxEventId).toBeTruthy();

      const second = await unit.recordWebhookDeliveryWithOutbox(event);
      expect(second.duplicateDelivery).toBe(true);
      expect(second.outboxEventId).toBeNull();

      const concurrentDeliveryId = `live-conc-${uniqueSuffix}`;
      const concEvent = makePrEvent(sha, concurrentDeliveryId);
      const [resA, resB] = await Promise.all([
        unit.recordWebhookDeliveryWithOutbox(concEvent),
        unit.recordWebhookDeliveryWithOutbox(concEvent)
      ]);
      const acceptedCount = [resA, resB].filter((r) => !r.duplicateDelivery).length;
      const duplicateCount = [resA, resB].filter((r) => r.duplicateDelivery).length;
      expect(acceptedCount).toBe(1);
      expect(duplicateCount).toBe(1);
    } finally {
      const rawClient = client as unknown as {
        $executeRawUnsafe?(q: string, ...v: unknown[]): Promise<unknown>;
      };
      if (rawClient.$executeRawUnsafe) {
        await rawClient
          .$executeRawUnsafe(
            `DELETE FROM "WebhookDelivery" WHERE "deliveryId" IN ($1, $2)`,
            deliveryId,
            `live-conc-${uniqueSuffix}`
          )
          .catch(() => {});
        await rawClient
          .$executeRawUnsafe(
            `DELETE FROM "ReviewJob" WHERE "installationId" = 700 AND "repositoryId" = 800 AND "pullRequestNumber" = 42 AND "headSha" = $1`,
            sha
          )
          .catch(() => {});
      }
      await closeDatabaseConnection(client);
    }
  });
});
