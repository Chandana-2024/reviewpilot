import { createHmac } from "node:crypto";
import { Redis } from "ioredis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { UnrecoverableError } from "bullmq";
import { buildApp } from "../app.js";
import type { NormalizedWebhookEvent } from "../github/index.js";
import {
  buildPrReviewJobId,
  createReviewQueueManager,
  loadQueueConfigFromEnv,
  PermanentJobError,
  QueueUnavailableError,
  redactRedisUrl,
  validateQueueConfig,
  type BullJobLike,
  type BullQueueLike,
  type BullWorkerLike,
  type RedisLike,
  type ReviewPilotJobPayload
} from "../queue/index.js";

function createMockRedis(options?: { failPing?: boolean }): {
  clients: RedisLike[];
  factory: () => RedisLike;
} {
  const clients: RedisLike[] = [];
  const factory = (): RedisLike => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const client: RedisLike = {
      status: "wait",
      async connect() {
        if (options?.failPing) {
          throw new Error("ECONNREFUSED redis://:supersecret@127.0.0.1:6379");
        }
        client.status = "ready";
      },
      async ping() {
        if (options?.failPing) {
          throw new Error("ECONNREFUSED");
        }
        return "PONG";
      },
      async quit() {
        client.status = "end";
        return "OK";
      },
      disconnect() {
        client.status = "end";
      },
      on(event, listener) {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return client;
      }
    };
    clients.push(client);
    return client;
  };
  return { clients, factory };
}

function createInMemoryMockQueues(options?: { failAdd?: boolean }) {
  const stores = new Map<string, Map<string, BullJobLike<ReviewPilotJobPayload>>>();
  const capturedJobOpts: Array<{ name: string; opts: unknown }> = [];
  const closedQueues: string[] = [];

  const queueFactory = <T = ReviewPilotJobPayload>(
    queueName: string
  ): BullQueueLike<T> => {
    const map = new Map<string, BullJobLike<ReviewPilotJobPayload>>();
    stores.set(queueName, map);

    return {
      name: queueName,
      async getJob(jobId: string) {
        return (map.get(jobId) as BullJobLike<T> | undefined) ?? null;
      },
      async add(name, data, opts) {
        if (options?.failAdd) {
          throw new Error("Redis write failure redis://:secretpass@localhost:6379");
        }
        capturedJobOpts.push({ name, opts });
        const id = opts?.jobId ?? `${name}-${map.size + 1}`;
        const job: BullJobLike<ReviewPilotJobPayload> = {
          id,
          name,
          data: data as unknown as ReviewPilotJobPayload,
          attemptsMade: 0
        };
        map.set(id, job);
        return job as unknown as BullJobLike<T>;
      },
      async getFailed() {
        return [];
      },
      async getJobCounts() {
        return { waiting: map.size, active: 0, completed: 0, failed: 0, delayed: 0 };
      },
      async close() {
        closedQueues.push(queueName);
      }
    };
  };

  return { stores, capturedJobOpts, closedQueues, queueFactory };
}

function makePrEvent(
  headSha: string,
  deliveryId = "deliv-1"
): NormalizedWebhookEvent {
  return {
    event: "pull_request",
    action: "synchronize",
    deliveryId,
    installationId: 101,
    repository: {
      id: 202,
      owner: "Chandana-2024",
      name: "reviewpilot",
      fullName: "Chandana-2024/reviewpilot",
      defaultBranch: "main",
      isPrivate: false
    },
    pullRequest: {
      id: 303,
      number: 19,
      title: "Add BullMQ queue",
      state: "open",
      draft: false,
      baseSha: "1111111111111111111111111111111111111111",
      baseRef: "main",
      headSha,
      headRef: "feat/queue"
    }
  };
}

describe("Redis + BullMQ queue configuration and manager", () => {
  it("validates Redis queue configuration and redacts passwords from URLs and errors", () => {
    expect(loadQueueConfigFromEnv({} as NodeJS.ProcessEnv)).toBeNull();

    expect(() =>
      validateQueueConfig({
        redisUrl: "http://:mysecretpassword@localhost:6379"
      })
    ).toThrow(/Invalid Redis queue configuration/);

    let errorMsg = "";
    try {
      validateQueueConfig({
        redisUrl: "http://user:topsecret@localhost:6379"
      });
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errorMsg).not.toContain("topsecret");
    expect(
      redactRedisUrl("redis://default:s3cr3tPass@redis.example.com:6379")
    ).toBe("redis://%5BREDACTED%5D:%5BREDACTED%5D@redis.example.com:6379");

    const valid = validateQueueConfig({
      redisUrl: "redis://127.0.0.1:6379",
      attempts: 4,
      backoffDelayMs: 1500
    });
    expect(valid.attempts).toBe(4);
    expect(valid.backoffDelayMs).toBe(1500);
  });

  it("enqueues normalized PR jobs with deterministic IDs, prevents duplicate head SHA jobs, and separates new SHAs", async () => {
    const mockRedis = createMockRedis();
    const mockQueues = createInMemoryMockQueues();
    const cfg = validateQueueConfig({ redisUrl: "redis://127.0.0.1:6379" });

    const manager = createReviewQueueManager(cfg, {
      redisClientFactory: mockRedis.factory,
      queueFactory: mockQueues.queueFactory
    });

    await manager.verifyReady();
    expect(manager.defaultJobOptions).toMatchObject({
      attempts: 3,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: { count: 100, age: 86400 },
      removeOnFail: { count: 500 }
    });

    const shaA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const shaB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    const first = await manager.enqueueWebhookEvent(makePrEvent(shaA, "d-1"));
    expect(first.enqueued).toBe(true);
    expect(first.duplicateJob).toBe(false);
    expect(first.jobId).toBe(
      buildPrReviewJobId({
        installationId: 101,
        repositoryId: 202,
        pullRequestNumber: 19,
        headSha: shaA
      })
    );
    expect(first.jobId).not.toContain(":");

    // Duplicate delivery for same headSha -> prevented
    const dup = await manager.enqueueWebhookEvent(makePrEvent(shaA, "d-2"));
    expect(dup.enqueued).toBe(false);
    expect(dup.duplicateJob).toBe(true);
    expect(dup.jobId).toBe(first.jobId);

    // Different headSha -> distinct review job
    const newer = await manager.enqueueWebhookEvent(makePrEvent(shaB, "d-3"));
    expect(newer.enqueued).toBe(true);
    expect(newer.jobId).not.toBe(first.jobId);

    // Lifecycle event routes to separate lifecycle queue
    const lifecycle = await manager.enqueueWebhookEvent({
      event: "installation",
      action: "created",
      deliveryId: "d-inst-1",
      installationId: 101,
      account: { login: "Chandana-2024", type: "User" },
      repositories: [
        { id: 202, name: "reviewpilot", fullName: "Chandana-2024/reviewpilot" }
      ]
    });
    expect(lifecycle.enqueued).toBe(true);
    expect(lifecycle.queueName).toBe(cfg.lifecycleQueueName);

    const counts = await manager.getQueueCounts();
    expect(counts.review.waiting).toBe(2);
    expect(counts.lifecycle.waiting).toBe(1);

    await manager.close();
    expect(mockQueues.closedQueues).toContain(cfg.reviewQueueName);
    expect(mockQueues.closedQueues).toContain(cfg.lifecycleQueueName);
    expect(mockRedis.clients[0]!.status).toBe("end");
  });

  it("handles Redis unavailability and failed queue insertions without leaking credentials", async () => {
    const downRedis = createMockRedis({ failPing: true });
    const failingQueues = createInMemoryMockQueues({ failAdd: true });
    const cfg = validateQueueConfig({
      redisUrl: "redis://default:hiddenpass@127.0.0.1:6379"
    });

    const manager = createReviewQueueManager(cfg, {
      redisClientFactory: downRedis.factory,
      queueFactory: failingQueues.queueFactory
    });

    await expect(manager.verifyReady()).rejects.toThrow(QueueUnavailableError);

    let errText = "";
    try {
      await manager.enqueueWebhookEvent(
        makePrEvent("cccccccccccccccccccccccccccccccccccccccc")
      );
    } catch (err) {
      errText = err instanceof Error ? err.message : String(err);
    }
    expect(errText).toContain("Failed to enqueue job");
    expect(errText).not.toContain("secretpass");
    expect(errText).not.toContain("hiddenpass");

    await manager.close();
  });

  it("supports minimal worker consumption, PermanentJobError unrecoverable wrapping, and graceful shutdown", async () => {
    const mockRedis = createMockRedis();
    const mockQueues = createInMemoryMockQueues();
    const cfg = validateQueueConfig({ redisUrl: "redis://127.0.0.1:6379" });

    const registeredProcessors = new Map<
      string,
      (job: {
        id?: string | undefined;
        data: ReviewPilotJobPayload;
        attemptsMade: number;
      }) => Promise<void>
    >();
    const closedWorkers: string[] = [];

    const manager = createReviewQueueManager(cfg, {
      redisClientFactory: mockRedis.factory,
      queueFactory: mockQueues.queueFactory,
      workerFactory: (queueName, processor) => {
        registeredProcessors.set(queueName, processor as never);
        const worker: BullWorkerLike = {
          async close() {
            closedWorkers.push(queueName);
          },
          on() {
            return worker;
          }
        };
        return worker;
      }
    });

    const processedPrs: string[] = [];
    const workerHandle = manager.createWorker(
      {
        async processPullRequestReview(payload) {
          if (payload.headSha.startsWith("dead")) {
            throw new PermanentJobError("Repository deleted", "REPO_NOT_FOUND");
          }
          processedPrs.push(payload.headSha);
        }
      },
      { concurrency: 3 }
    );

    const reviewProc = registeredProcessors.get(cfg.reviewQueueName)!;
    const validJob = makePrEvent("1111111111111111111111111111111111111111");
    await manager.enqueueWebhookEvent(validJob);
    const stored = mockQueues.stores
      .get(cfg.reviewQueueName)!
      .values()
      .next().value!;

    await reviewProc({
      id: stored.id,
      data: stored.data,
      attemptsMade: 0
    });
    expect(processedPrs).toEqual(["1111111111111111111111111111111111111111"]);

    // PermanentJobError turns into BullMQ UnrecoverableError so retries stop immediately
    await expect(
      reviewProc({
        id: "perm-1",
        data: {
          ...(stored.data as Extract<ReviewPilotJobPayload, { jobType: "pull_request_review" }>),
          headSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
        },
        attemptsMade: 0
      })
    ).rejects.toThrow(UnrecoverableError);

    await workerHandle.close();
    await manager.close();
    expect(closedWorkers).toContain(cfg.reviewQueueName);
    expect(closedWorkers).toContain(cfg.lifecycleQueueName);
  });
});

describe("Webhook + BullMQ queue HTTP integration", () => {
  const secret = "webhook_queue_secret_987";
  let app: FastifyInstance | undefined;

  function makeSignedPrRequest(headSha: string, deliveryId: string) {
    const body = JSON.stringify({
      action: "opened",
      installation: { id: 101 },
      repository: {
        id: 202,
        name: "reviewpilot",
        full_name: "Chandana-2024/reviewpilot",
        owner: { login: "Chandana-2024" }
      },
      pull_request: {
        id: 303,
        number: 25,
        title: "Queue PR",
        state: "open",
        base: { sha: "1111111111111111111111111111111111111111", ref: "main" },
        head: { sha: headSha, ref: "feat/q" }
      }
    });
    const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    return { body, sig, deliveryId };
  }

  beforeEach(() => {
    vi.stubEnv("GITHUB_WEBHOOK_SECRET", secret);
    vi.stubEnv("REDIS_URL", "");
    vi.stubEnv("DATABASE_URL", "");
  });
  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.unstubAllEnvs();
  });

  it("returns 202 after successful BullMQ enqueue and deduplicates subsequent repeated deliveries", async () => {
    const mockRedis = createMockRedis();
    const mockQueues = createInMemoryMockQueues();
    const queueManager = createReviewQueueManager(
      validateQueueConfig({ redisUrl: "redis://127.0.0.1:6379" }),
      {
        redisClientFactory: mockRedis.factory,
        queueFactory: mockQueues.queueFactory
      }
    );

    app = await buildApp({ queueManager });

    const req1 = makeSignedPrRequest(
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "deliv-http-1"
    );

    const res1 = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": req1.sig,
        "x-github-event": "pull_request",
        "x-github-delivery": req1.deliveryId
      },
      payload: req1.body
    });

    expect(res1.statusCode).toBe(202);
    expect(res1.json()).toMatchObject({
      accepted: true,
      status: "accepted",
      queued: true,
      durableQueue: true
    });
    expect(res1.json().jobId).toContain("pr-review__");

    // Repeated delivery ID returns duplicate without adding a second job
    const resDup = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": req1.sig,
        "x-github-event": "pull_request",
        "x-github-delivery": req1.deliveryId
      },
      payload: req1.body
    });
    expect(resDup.statusCode).toBe(202);
    expect(resDup.json()).toMatchObject({
      accepted: false,
      status: "duplicate",
      duplicate: true
    });

    await queueManager.close();
  });

  it("returns 503 when enqueue fails and does NOT mark deliveryId as seen so GitHub retry succeeds", async () => {
    let shouldFail = true;
    const mockRedis = createMockRedis();
    const cfg = validateQueueConfig({ redisUrl: "redis://127.0.0.1:6379" });

    const flakyQueueFactory = <T = ReviewPilotJobPayload>(
      queueName: string
    ): BullQueueLike<T> => {
      const map = new Map<string, BullJobLike<ReviewPilotJobPayload>>();
      return {
        name: queueName,
        async getJob(id) {
          if (shouldFail) throw new Error("Redis connection lost");
          return (map.get(id) as BullJobLike<T> | undefined) ?? null;
        },
        async add(name, data, opts) {
          if (shouldFail) throw new Error("Redis connection lost");
          const id = opts?.jobId ?? "job-1";
          const job = { id, name, data: data as unknown as ReviewPilotJobPayload };
          map.set(id, job);
          return job as unknown as BullJobLike<T>;
        },
        async close() {}
      };
    };

    const queueManager = createReviewQueueManager(cfg, {
      redisClientFactory: mockRedis.factory,
      queueFactory: flakyQueueFactory
    });

    app = await buildApp({ queueManager });

    const req = makeSignedPrRequest(
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "deliv-retry-1"
    );

    // 1st attempt fails because Redis is down -> 503
    const failRes = await app.inject({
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
    expect(failRes.statusCode).toBe(503);
    expect(failRes.json().code).toBe("QUEUE_UNAVAILABLE");

    // 2nd attempt (same deliveryId!) succeeds once Redis recovers -> 202 accepted
    shouldFail = false;
    const retryRes = await app.inject({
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
    expect(retryRes.statusCode).toBe(202);
    expect(retryRes.json()).toMatchObject({
      accepted: true,
      status: "accepted",
      queued: true
    });

    await queueManager.close();
  });

  it("returns 503 when REDIS_URL is unconfigured rather than pretending events are queued", async () => {
    app = await buildApp();
    const req = makeSignedPrRequest(
      "cccccccccccccccccccccccccccccccccccccccc",
      "deliv-no-redis"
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
    expect(res.json().code).toBe("QUEUE_NOT_CONFIGURED");
  });
});

// Optional live Redis integration suite (runs only when REDIS_LIVE_TEST_URL is provided).
const liveRedisUrl = process.env.REDIS_LIVE_TEST_URL?.trim();
describe.skipIf(!liveRedisUrl)("Live Redis + BullMQ integration", () => {
  it("connects to live Redis, enqueues a job, and closes cleanly", async () => {
    const cfg = validateQueueConfig({ redisUrl: liveRedisUrl! });
    const manager = createReviewQueueManager(cfg);
    await manager.verifyReady();
    const res = await manager.enqueueWebhookEvent(
      makePrEvent("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", `live-${Date.now()}`)
    );
    expect(res.jobId).toContain("pr-review__");
    await manager.close();
  });

  it("processes jobs with real BullMQ worker, retries transient failures with backoff, stops on PermanentJobError, and prevents duplicates", async () => {
    const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const reviewQueueName = `reviewpilot-live-test-review-${suffix}`;
    const lifecycleQueueName = `reviewpilot-live-test-life-${suffix}`;

    const cfg = validateQueueConfig({
      redisUrl: liveRedisUrl!,
      reviewQueueName,
      lifecycleQueueName,
      attempts: 3,
      backoffDelayMs: 150
    });
    const manager = createReviewQueueManager(cfg);
    await manager.verifyReady();

    const transientSha = "1212121212121212121212121212121212121212";
    const permSha = "3434343434343434343434343434343434343434";
    const attemptCounts = new Map<string, number>();

    let resolveTransientDone!: () => void;
    const transientDone = new Promise<void>((r) => {
      resolveTransientDone = r;
    });

    const workerHandle = manager.createWorker(
      {
        async processPullRequestReview(payload) {
          const count = (attemptCounts.get(payload.headSha) ?? 0) + 1;
          attemptCounts.set(payload.headSha, count);
          if (payload.headSha === permSha) {
            throw new PermanentJobError("Invalid PR", "PERMANENT_TEST");
          }
          if (payload.headSha === transientSha && count === 1) {
            throw new Error("Simulated transient network error");
          }
          if (payload.headSha === transientSha && count >= 2) {
            resolveTransientDone();
          }
        }
      },
      { concurrency: 1 }
    );

    try {
      const firstEnqueue = await manager.enqueueWebhookEvent(
        makePrEvent(transientSha, `live-retry-${suffix}`)
      );
      expect(firstEnqueue.enqueued).toBe(true);
      expect(firstEnqueue.duplicateJob).toBe(false);

      // Duplicate job for same headSha is prevented
      const dupEnqueue = await manager.enqueueWebhookEvent(
        makePrEvent(transientSha, `live-dup-${suffix}`)
      );
      expect(dupEnqueue.enqueued).toBe(false);
      expect(dupEnqueue.duplicateJob).toBe(true);
      expect(dupEnqueue.jobId).toBe(firstEnqueue.jobId);

      // Permanent error stops after 1 attempt without retrying
      await manager.enqueueWebhookEvent(
        makePrEvent(permSha, `live-perm-${suffix}`)
      );

      await Promise.race([
        transientDone,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("Timed out waiting for BullMQ retry")),
            15_000
          )
        )
      ]);

      // Wait briefly for permanent failure state to settle in Redis
      for (let i = 0; i < 20; i += 1) {
        const failed = await manager.getFailedReviewJobs(10);
        if (failed.some((j) => j.data.headSha === permSha)) {
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }

      expect(attemptCounts.get(transientSha)).toBe(2);
      expect(attemptCounts.get(permSha)).toBe(1);
      const failedJobs = await manager.getFailedReviewJobs(10);
      expect(failedJobs.some((j) => j.data.headSha === permSha)).toBe(true);
    } finally {
      await workerHandle.close();
      await manager.close();
      const cleanupRedis = new Redis(liveRedisUrl!);
      try {
        for (const prefix of [
          `bull:${reviewQueueName}:*`,
          `bull:${lifecycleQueueName}:*`
        ]) {
          const keys = await cleanupRedis.keys(prefix);
          if (keys.length > 0) {
            await cleanupRedis.del(...keys);
          }
        }
      } finally {
        await cleanupRedis.quit();
      }
    }
  });
});
