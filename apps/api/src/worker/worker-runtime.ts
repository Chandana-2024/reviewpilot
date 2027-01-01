import {
  createPersistenceUnit,
  createPrismaClient,
  loadDatabaseConfigFromEnv,
  type PersistenceUnit
} from "../db/index.js";
import {
  createGitHubAppAuth,
  createGitHubClientFactory,
  loadGitHubAppConfigFromEnv
} from "../github/index.js";
import {
  createOutboxDispatcher,
  loadOutboxDispatcherConfigFromEnv,
  type OutboxDispatcher
} from "../outbox/index.js";
import {
  createReviewQueueManager,
  loadQueueConfigFromEnv,
  type BullWorkerLike,
  type ReviewQueueManager
} from "../queue/index.js";
import {
  createReviewWorkerProcessor,
  type GitHubClientFactoryLike
} from "./review-processor.js";
import {
  loadWorkerAnalyzersConfigFromEnv,
  redactWorkerSecrets,
  validateWorkerAnalyzersConfig,
  type AiFileReviewer,
  type WorkerAnalyzersConfig,
  type WorkerLogger,
  type WorkerReviewOptions
} from "./worker-types.js";

export interface WorkerRuntimeHandle {
  readonly outboxDispatcher: OutboxDispatcher;
  readonly workers: {
    reviewWorker: BullWorkerLike;
    lifecycleWorker: BullWorkerLike;
    close: () => Promise<void>;
  };
  shutdown(signal?: string): Promise<void>;
}

export interface StartWorkerRuntimeOptions {
  env?: NodeJS.ProcessEnv | undefined;
  persistence?: PersistenceUnit | undefined;
  queueManager?: ReviewQueueManager | undefined;
  githubClientFactory?: GitHubClientFactoryLike | undefined;
  outboxDispatcher?: OutboxDispatcher | undefined;
  aiReviewer?: AiFileReviewer | null | undefined;
  reviewOptions?: WorkerReviewOptions | undefined;
  concurrency?: number | undefined;
  logger?: WorkerLogger | undefined;
  registerSignalHandlers?: boolean | undefined;
  processRef?: Pick<NodeJS.Process, "on" | "off"> | undefined;
}

function defaultLogger(): WorkerLogger {
  return {
    info(meta, message) {
      console.log(JSON.stringify({ level: "info", ...meta, msg: message }));
    },
    warn(meta, message) {
      console.warn(JSON.stringify({ level: "warn", ...meta, msg: message }));
    },
    error(meta, message) {
      console.error(JSON.stringify({ level: "error", ...meta, msg: message }));
    }
  };
}

/**
 * Start the standalone background worker process runtime:
 * - Connects PostgreSQL (Prisma) and Redis (BullMQ)
 * - Runs the OutboxDispatcher polling PostgreSQL and enqueuing deterministic BullMQ jobs
 * - Runs BullMQ Workers executing PR reviews via the Phase 2 pipeline
 * - Registers SIGINT/SIGTERM graceful shutdown handlers
 */
export async function startWorkerRuntime(
  options?: StartWorkerRuntimeOptions
): Promise<WorkerRuntimeHandle> {
  const env = options?.env ?? process.env;
  const logger = options?.logger ?? defaultLogger();

  let ownedPersistence = false;
  let persistence = options?.persistence;
  if (!persistence) {
    const dbConfig = loadDatabaseConfigFromEnv(env);
    if (!dbConfig) {
      throw new Error(
        "DATABASE_URL is required to start the ReviewPilot background worker."
      );
    }
    const prisma = createPrismaClient(dbConfig);
    persistence = createPersistenceUnit(prisma);
    ownedPersistence = true;
  }

  let ownedQueueManager = false;
  let queueManager = options?.queueManager;
  if (!queueManager) {
    const queueConfig = loadQueueConfigFromEnv(env);
    if (!queueConfig) {
      if (ownedPersistence) {
        await persistence.close();
      }
      throw new Error(
        "REDIS_URL is required to start the ReviewPilot background worker."
      );
    }
    queueManager = createReviewQueueManager(queueConfig, {
      onRedisError: (safeMessage) => {
        logger.warn?.({ redisError: safeMessage }, "Redis queue error");
      }
    });
    ownedQueueManager = true;
  }

  let githubClientFactory = options?.githubClientFactory;
  if (!githubClientFactory) {
    try {
      const ghConfig = loadGitHubAppConfigFromEnv(env);
      const appAuth = createGitHubAppAuth(ghConfig);
      githubClientFactory = createGitHubClientFactory(appAuth);
    } catch (error) {
      if (ownedQueueManager) {
        await queueManager.close();
      }
      if (ownedPersistence) {
        await persistence.close();
      }
      throw error;
    }
  }

  try {
    await persistence.verifyReady();
    await queueManager.verifyReady();
  } catch (error) {
    if (ownedQueueManager) {
      await queueManager.close();
    }
    if (ownedPersistence) {
      await persistence.close();
    }
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Worker startup dependency check failed: ${redactWorkerSecrets(msg)}`
    );
  }

  const resolvedPersistence = persistence;
  const resolvedQueueManager = queueManager;

  const outboxDispatcher =
    options?.outboxDispatcher ??
    createOutboxDispatcher({
      persistence: resolvedPersistence,
      queueTarget: resolvedQueueManager,
      config: loadOutboxDispatcherConfigFromEnv(env),
      logger
    });

  const concurrencyRaw = Number(env.WORKER_CONCURRENCY ?? options?.concurrency ?? 2);
  const concurrency =
    Number.isInteger(concurrencyRaw) && concurrencyRaw > 0 ? concurrencyRaw : 2;

  const envAnalyzers = loadWorkerAnalyzersConfigFromEnv(env);
  const overrideAnalyzers = validateWorkerAnalyzersConfig(
    options?.reviewOptions?.analyzers
  );
  const mergedAnalyzers: WorkerAnalyzersConfig = {
    semgrep: { ...envAnalyzers.semgrep, ...overrideAnalyzers?.semgrep },
    gitleaks: { ...envAnalyzers.gitleaks, ...overrideAnalyzers?.gitleaks },
    npmAudit: { ...envAnalyzers.npmAudit, ...overrideAnalyzers?.npmAudit },
    osvScanner: {
      ...envAnalyzers.osvScanner,
      ...overrideAnalyzers?.osvScanner
    }
  };

  const parseOptPosInt = (raw?: string): number | undefined => {
    if (raw === undefined || raw.trim() === "") return undefined;
    const n = Number(raw.trim());
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  const parseOptBool = (raw?: string): boolean | undefined => {
    if (raw === undefined || raw.trim() === "") return undefined;
    const norm = raw.trim().toLowerCase();
    if (norm === "true" || norm === "1") return true;
    if (norm === "false" || norm === "0") return false;
    return undefined;
  };

  const processor = createReviewWorkerProcessor({
    persistence: resolvedPersistence,
    githubClientFactory,
    aiReviewer: options?.aiReviewer,
    maxAttempts: resolvedQueueManager.config.attempts,
    workerId: outboxDispatcher.workerId,
    logger,
    reviewOptions: {
      minConfidence: env.REVIEW_MIN_CONFIDENCE,
      maxComments: env.REVIEW_MAX_COMMENTS,
      maxSourceSnapshotBytes: parseOptPosInt(env.REVIEW_MAX_SOURCE_BYTES),
      maxLockfileSnapshotBytes: parseOptPosInt(env.REVIEW_MAX_LOCKFILE_BYTES),
      maxContextFiles: parseOptPosInt(env.REVIEW_MAX_CONTEXT_FILES),
      maxContextBytes: parseOptPosInt(env.REVIEW_MAX_CONTEXT_BYTES),
      includeUnchangedContext: parseOptBool(env.REVIEW_INCLUDE_UNCHANGED_CONTEXT),
      ...options?.reviewOptions,
      analyzers: mergedAnalyzers
    }
  });

  const workers = resolvedQueueManager.createWorker(processor, { concurrency });

  outboxDispatcher.start();
  // Perform an initial non-blocking poll immediately on startup.
  void outboxDispatcher.dispatchOnce().catch((error) => {
    logger.warn?.(
      { error: redactWorkerSecrets(String(error)) },
      "Initial outbox dispatch pass failed."
    );
  });

  logger.info?.(
    {
      dispatcherId: outboxDispatcher.workerId,
      concurrency,
      reviewQueue: resolvedQueueManager.config.reviewQueueName,
      lifecycleQueue: resolvedQueueManager.config.lifecycleQueueName
    },
    "ReviewPilot background worker started."
  );

  let shutdownPromise: Promise<void> | null = null;
  const processRef = options?.processRef ?? process;
  const registerSignals = options?.registerSignalHandlers ?? true;

  const onSigInt = () => {
    void shutdown("SIGINT");
  };
  const onSigTerm = () => {
    void shutdown("SIGTERM");
  };

  async function shutdown(signal?: string): Promise<void> {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      try {
        logger.info?.(
          { signal: signal ?? "manual" },
          "Shutting down ReviewPilot background worker gracefully."
        );

        if (registerSignals) {
          processRef.off("SIGINT", onSigInt);
          processRef.off("SIGTERM", onSigTerm);
        }

        await outboxDispatcher.stop();
        await workers.close();
        if (ownedQueueManager) {
          await resolvedQueueManager.close();
        }
        if (ownedPersistence) {
          await resolvedPersistence.close();
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.error?.(
          { signal: signal ?? "manual", error: redactWorkerSecrets(msg) },
          "Error during ReviewPilot background worker shutdown."
        );
        process.exitCode = 1;
      }
    })();

    return shutdownPromise;
  }

  if (registerSignals) {
    processRef.on("SIGINT", onSigInt);
    processRef.on("SIGTERM", onSigTerm);
  }

  return {
    outboxDispatcher,
    workers,
    shutdown
  };
}
