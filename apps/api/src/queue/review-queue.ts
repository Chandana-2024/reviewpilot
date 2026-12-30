import {
  Queue,
  UnrecoverableError,
  Worker,
  type JobsOptions,
  type Processor
} from "bullmq";
import type { NormalizedWebhookEvent } from "../github/webhook-validator.js";
import {
  closeRedisConnection,
  createRedisConnection,
  verifyRedisConnection,
  type RedisClientFactory,
  type RedisLike
} from "./connection.js";
import {
  normalizeWebhookToJobPayload,
  PermanentJobError,
  QueueUnavailableError,
  type EnqueueResult,
  type InstallationLifecycleJobPayload,
  type PrReviewJobPayload,
  type ReviewJobProcessor,
  type ReviewPilotJobPayload
} from "./job-types.js";
import { redactRedisUrl, type QueueConfig } from "./queue-config.js";

export interface BullJobLike<T = ReviewPilotJobPayload> {
  id?: string | undefined;
  name: string;
  data: T;
  attemptsMade?: number | undefined;
  failedReason?: string | undefined;
  getState?: () => Promise<string>;
  retry?: (
    state?: "completed" | "failed",
    opts?: {
      resetAttemptsMade?: boolean;
      resetAttemptsStarted?: boolean;
    }
  ) => Promise<void>;
}

export interface BullQueueLike<T = ReviewPilotJobPayload> {
  readonly name: string;
  add(
    name: string,
    data: T,
    opts?: JobsOptions
  ): Promise<BullJobLike<T>>;
  getJob(jobId: string): Promise<BullJobLike<T> | undefined | null>;
  getFailed?(start?: number, end?: number): Promise<BullJobLike<T>[]>;
  getJobCounts?(
    ...types: string[]
  ): Promise<Record<string, number>>;
  close(): Promise<void>;
}

export interface BullWorkerLike {
  close(force?: boolean): Promise<void>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export type QueueFactory = <T = ReviewPilotJobPayload>(
  queueName: string,
  connection: RedisLike,
  defaultJobOptions: JobsOptions
) => BullQueueLike<T>;

export type WorkerFactory = (
  queueName: string,
  processor: Processor<ReviewPilotJobPayload, void, string>,
  options: {
    connection: RedisLike;
    concurrency: number;
    lockDuration: number;
  }
) => BullWorkerLike;

export interface ReviewQueueManagerOptions {
  redisClientFactory?: RedisClientFactory | undefined;
  queueFactory?: QueueFactory | undefined;
  workerFactory?: WorkerFactory | undefined;
  onRedisError?: ((safeMessage: string) => void) | undefined;
}

export interface ReviewQueueManager {
  readonly config: QueueConfig;
  readonly defaultJobOptions: JobsOptions;
  verifyReady(): Promise<void>;
  enqueueJobPayload(
    jobId: string,
    payload: ReviewPilotJobPayload
  ): Promise<EnqueueResult>;
  enqueueWebhookEvent(event: NormalizedWebhookEvent): Promise<EnqueueResult>;
  getFailedReviewJobs(limit?: number): Promise<
    Array<{
      jobId: string;
      name: string;
      failedReason: string;
      attemptsMade: number;
      data: PrReviewJobPayload;
    }>
  >;
  retryFailedReviewJob(jobId: string): Promise<boolean>;
  getQueueCounts(): Promise<{
    review: Record<string, number>;
    lifecycle: Record<string, number>;
  }>;
  createWorker(
    processor: ReviewJobProcessor,
    options?: { concurrency?: number | undefined }
  ): {
    reviewWorker: BullWorkerLike;
    lifecycleWorker: BullWorkerLike;
    close: () => Promise<void>;
  };
  close(): Promise<void>;
}

export function buildDefaultJobOptions(config: QueueConfig): JobsOptions {
  return {
    attempts: config.attempts,
    backoff: {
      type: "exponential",
      delay: config.backoffDelayMs
    },
    removeOnComplete: {
      count: config.completedJobCount,
      age: config.completedJobAgeSeconds
    },
    removeOnFail: {
      count: config.failedJobCount
    }
  };
}

/**
 * Create a Redis-backed BullMQ queue manager for PR review jobs and installation
 * lifecycle jobs, supporting deterministic job IDs, retry/backoff policies,
 * failed-job inspection/replay, and graceful shutdown.
 */
export function createReviewQueueManager(
  config: QueueConfig,
  options?: ReviewQueueManagerOptions
): ReviewQueueManager {
  const connection = createRedisConnection(config, {
    lazyConnect: true,
    clientFactory: options?.redisClientFactory,
    onError: options?.onRedisError
  });

  const defaultJobOptions = buildDefaultJobOptions(config);

  const queueFactory: QueueFactory =
    options?.queueFactory ??
    ((queueName, conn, jobOpts) =>
      new Queue(queueName, {
        connection: conn as unknown as never,
        defaultJobOptions: jobOpts
      }) as unknown as BullQueueLike<never>);

  const workerFactory: WorkerFactory =
    options?.workerFactory ??
    ((queueName, processor, opts) =>
      new Worker(queueName, processor, {
        connection: opts.connection as unknown as never,
        concurrency: opts.concurrency,
        lockDuration: opts.lockDuration
      }) as unknown as BullWorkerLike);

  const reviewQueue = queueFactory<PrReviewJobPayload>(
    config.reviewQueueName,
    connection,
    defaultJobOptions
  );

  const lifecycleQueue = queueFactory<InstallationLifecycleJobPayload>(
    config.lifecycleQueueName,
    connection,
    defaultJobOptions
  );

  const activeWorkers: Array<{ close: () => Promise<void> }> = [];
  let closed = false;

  async function enqueueJobPayload(
    jobId: string,
    payload: ReviewPilotJobPayload
  ): Promise<EnqueueResult> {
    if (closed) {
      throw new QueueUnavailableError(
        "Queue manager is closed.",
        "QUEUE_UNAVAILABLE"
      );
    }

    try {
      if (payload.jobType === "pull_request_review") {
        const existing = await reviewQueue.getJob(jobId);
        if (existing) {
          const state = existing.getState ? await existing.getState() : undefined;
          if (state === "failed" && existing.retry) {
            await existing.retry("failed", {
              resetAttemptsMade: true,
              resetAttemptsStarted: true
            });
            return {
              enqueued: true,
              duplicateJob: false,
              queueName: reviewQueue.name,
              jobId,
              jobType: payload.jobType
            };
          }
          return {
            enqueued: false,
            duplicateJob: true,
            queueName: reviewQueue.name,
            jobId,
            jobType: payload.jobType
          };
        }

        const added = await reviewQueue.add("pull-request-review", payload, {
          ...defaultJobOptions,
          jobId
        });

        return {
          enqueued: true,
          duplicateJob: false,
          queueName: reviewQueue.name,
          jobId: added.id ?? jobId,
          jobType: payload.jobType
        };
      }

      const existing = await lifecycleQueue.getJob(jobId);
      if (existing) {
        return {
          enqueued: false,
          duplicateJob: true,
          queueName: lifecycleQueue.name,
          jobId,
          jobType: payload.jobType
        };
      }

      const added = await lifecycleQueue.add(
        "installation-lifecycle",
        payload,
        {
          ...defaultJobOptions,
          jobId
        }
      );

      return {
        enqueued: true,
        duplicateJob: false,
        queueName: lifecycleQueue.name,
        jobId: added.id ?? jobId,
        jobType: payload.jobType
      };
    } catch (error) {
      if (error instanceof QueueUnavailableError) {
        throw error;
      }
      const raw = error instanceof Error ? error.message : String(error);
      throw new QueueUnavailableError(
        `Failed to enqueue job "${jobId}": ${redactRedisUrl(raw)}`,
        "QUEUE_UNAVAILABLE"
      );
    }
  }

  return {
    config,
    defaultJobOptions,

    async verifyReady(): Promise<void> {
      if (closed) {
        throw new QueueUnavailableError(
          "Queue manager is closed.",
          "QUEUE_UNAVAILABLE"
        );
      }
      await verifyRedisConnection(connection);
    },

    enqueueJobPayload,

    async enqueueWebhookEvent(
      event: NormalizedWebhookEvent
    ): Promise<EnqueueResult> {
      const { jobId, payload } = normalizeWebhookToJobPayload(event);
      return enqueueJobPayload(jobId, payload);
    },

    async getFailedReviewJobs(limit = 50) {
      if (!reviewQueue.getFailed) return [];
      const jobs = await reviewQueue.getFailed(0, Math.max(0, limit - 1));
      return jobs.map((job) => ({
        jobId: job.id ?? "",
        name: job.name,
        failedReason: job.failedReason ?? "Unknown failure",
        attemptsMade: job.attemptsMade ?? 0,
        data: job.data
      }));
    },

    async retryFailedReviewJob(jobId: string): Promise<boolean> {
      const job = await reviewQueue.getJob(jobId);
      if (!job || !job.retry) {
        return false;
      }
      await job.retry();
      return true;
    },

    async getQueueCounts() {
      const types = ["waiting", "active", "completed", "failed", "delayed"];
      const [review, lifecycle] = await Promise.all([
        reviewQueue.getJobCounts ? reviewQueue.getJobCounts(...types) : {},
        lifecycleQueue.getJobCounts
          ? lifecycleQueue.getJobCounts(...types)
          : {}
      ]);
      return { review, lifecycle };
    },

    createWorker(
      processor: ReviewJobProcessor,
      workerOptions?: { concurrency?: number | undefined }
    ) {
      const concurrency = Math.max(1, workerOptions?.concurrency ?? 2);
      const workerConnReview = createRedisConnection(config, {
        lazyConnect: true,
        clientFactory: options?.redisClientFactory,
        onError: options?.onRedisError
      });
      const workerConnLifecycle = createRedisConnection(config, {
        lazyConnect: true,
        clientFactory: options?.redisClientFactory,
        onError: options?.onRedisError
      });

      const reviewWorker = workerFactory(
        config.reviewQueueName,
        async (job) => {
          try {
            await processor.processPullRequestReview(
              job.data as PrReviewJobPayload,
              {
                jobId: job.id ?? "",
                attemptsMade: job.attemptsMade
              }
            );
          } catch (error) {
            if (error instanceof PermanentJobError) {
              throw new UnrecoverableError(error.message);
            }
            throw error;
          }
        },
        {
          connection: workerConnReview,
          concurrency,
          lockDuration: config.jobTimeoutMs
        }
      );

      const lifecycleWorker = workerFactory(
        config.lifecycleQueueName,
        async (job) => {
          try {
            if (processor.processInstallationLifecycle) {
              await processor.processInstallationLifecycle(
                job.data as InstallationLifecycleJobPayload,
                {
                  jobId: job.id ?? "",
                  attemptsMade: job.attemptsMade
                }
              );
            }
          } catch (error) {
            if (error instanceof PermanentJobError) {
              throw new UnrecoverableError(error.message);
            }
            throw error;
          }
        },
        {
          connection: workerConnLifecycle,
          concurrency: 1,
          lockDuration: config.jobTimeoutMs
        }
      );

      const handle = {
        reviewWorker,
        lifecycleWorker,
        async close() {
          await Promise.allSettled([
            reviewWorker.close(),
            lifecycleWorker.close()
          ]);
          await Promise.allSettled([
            closeRedisConnection(workerConnReview),
            closeRedisConnection(workerConnLifecycle)
          ]);
        }
      };

      activeWorkers.push(handle);
      return handle;
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;

      await Promise.allSettled(activeWorkers.map((w) => w.close()));
      await Promise.allSettled([
        reviewQueue.close(),
        lifecycleQueue.close()
      ]);
      await closeRedisConnection(connection);
    }
  };
}
