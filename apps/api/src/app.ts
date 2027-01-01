import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyRequest
} from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { z } from "zod";
import {
  collectDeterministicFindings,
  DiffParseError,
  finalizeReview,
  isUnsafeRepoPath,
  reviewRepositoryDiff,
  ReviewRequestSchema,
  type ReviewOptions
} from "@review-bot/review-engine";
import {
  createPersistedWebhookHandler,
  createQueueWebhookHandler,
  githubWebhookPlugin,
  createGitHubAppAuth,
  createGitHubClientFactory,
  loadGitHubAppConfigFromEnv,
  type GitHubWebhookPluginOptions
} from "./github/index.js";
import {
  createPersistenceUnit,
  createPrismaClient,
  createDashboardSessionRepository,
  loadDatabaseConfigFromEnv,
  type PrismaClientLike,
  type PersistenceUnit
} from "./db/index.js";
import {
  createReviewQueueManager,
  loadQueueConfigFromEnv,
  type ReviewQueueManager
} from "./queue/index.js";
import {
  registerDashboardAuthRoutes
} from "./auth/dashboard-auth.js";
import {
  hasValidDashboardCsrfToken,
  resolveDashboardSession,
  type DashboardSessionRepository
} from "./auth/dashboard-session.js";
import {
  registerDashboardRoutes,
  type DashboardGitHubClientFactory
} from "./auth/dashboard-routes.js";
import { resolveApiSecurityConfig } from "./auth/security-config.js";

export interface BuildAppOptions {
  env?: NodeJS.ProcessEnv | undefined;
  reviewOptions?: ReviewOptions | undefined;
  webhookOptions?: GitHubWebhookPluginOptions | undefined;
  persistence?: PersistenceUnit | undefined;
  queueManager?: ReviewQueueManager | undefined;
  dashboardSessionRepository?: DashboardSessionRepository | undefined;
  githubClientFactory?: DashboardGitHubClientFactory | undefined;
}

const MANUAL_REVIEW_PATHS = new Set(["/api/review", "/api/review/diff"]);

function isManualReviewRequest(request: FastifyRequest): boolean {
  const routePattern = request.routeOptions?.url;
  if (routePattern && MANUAL_REVIEW_PATHS.has(routePattern)) {
    return true;
  }
  const rawPath = (request.url.split("?")[0] ?? "").split("#")[0] ?? "";
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return false;
  }
  const normalized = decoded.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  return MANUAL_REVIEW_PATHS.has(normalized);
}

const MAX_DIFF_FILES = 200;
const MAX_DIFF_SNAPSHOT_BYTES = 900 * 1024;
const FILE_LINE_LIMIT_ERROR_REGEX = /^File has \d+ lines; maximum is \d+\.$/;

function redactAiError(message: string): string {
  return message
    .replace(/gsk_[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/gh[pousr]_[A-Za-z0-9]{10,}/g, "[REDACTED]")
    .replace(/github_pat_[A-Za-z0-9_]{10,}/g, "[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/(postgres(?:ql)?:\/\/[^:/?#\s]+:)[^@/?#\s]+@/gi, "$1[REDACTED]@")
    .replace(/(redis(?:s)?:\/\/[^@/?#\s]*:)[^@/?#\s]+@/gi, "$1[REDACTED]@");
}

function summarizeVerificationResults<
  T extends { verificationStatus?: string | undefined; rejectionReason?: string | undefined }
>(verified: readonly T[]): {
  verifiedFindings: T[];
  uncertainCount: number;
  unavailableCount: number;
  firstUnavailableReason?: string | undefined;
} {
  const verifiedFindings: T[] = [];
  let uncertainCount = 0;
  let unavailableCount = 0;
  let firstUnavailableReason: string | undefined;

  for (const finding of verified) {
    if (finding.verificationStatus === "unavailable") {
      unavailableCount += 1;
      if (!firstUnavailableReason && finding.rejectionReason) {
        firstUnavailableReason = redactAiError(finding.rejectionReason);
      }
      continue;
    }
    if (finding.verificationStatus === "uncertain") {
      uncertainCount += 1;
      continue;
    }
    if (finding.verificationStatus === "verified") {
      verifiedFindings.push(finding);
    }
  }

  return {
    verifiedFindings,
    uncertainCount,
    unavailableCount,
    ...(firstUnavailableReason ? { firstUnavailableReason } : {})
  };
}

const SafeRepoPathKeySchema = z
  .string()
  .min(1)
  .max(240)
  .refine((p) => !isUnsafeRepoPath(p).unsafe, {
    message:
      "Unsafe repository path (path traversal, drive letters, and absolute paths are forbidden)"
  });

export const DiffReviewRequestSchema = z
  .object({
    repositoryId: z.string().trim().min(1).max(160).optional(),
    pullRequestId: z
      .union([z.string().trim().min(1).max(64), z.number().int().positive()])
      .optional(),
    baseSha: z
      .string()
      .trim()
      .regex(/^[a-fA-F0-9]{4,64}$/, "baseSha must be a valid hex commit SHA")
      .optional(),
    headSha: z
      .string()
      .trim()
      .regex(/^[a-fA-F0-9]{4,64}$/, "headSha must be a valid hex commit SHA")
      .optional(),
    diff: z.string().min(1).max(512 * 1024),
    files: z.record(SafeRepoPathKeySchema, z.string().max(256 * 1024)),
    config: z
      .object({
        reviewMode: z
          .enum(["changed-lines", "full-file", "hybrid"])
          .optional(),
        minConfidence: z.number().min(0).max(1).optional(),
        maxComments: z.number().int().min(0).max(500).optional(),
        tokenBudget: z.number().int().min(100).max(32000).optional(),
        ignorePatterns: z.array(z.string().min(1).max(160)).max(50).optional(),
        includePatterns: z.array(z.string().min(1).max(160)).max(50).optional(),
        enableTypeCheck: z.boolean().optional(),
        enableAstContext: z.boolean().optional(),
        analyzers: z
          .object({
            semgrep: z.object({ enabled: z.boolean().optional() }).optional(),
            gitleaks: z.object({ enabled: z.boolean().optional() }).optional(),
            npmAudit: z.object({ enabled: z.boolean().optional() }).optional(),
            osvScanner: z.object({ enabled: z.boolean().optional() }).optional()
          })
          .strict()
          .optional()
      })
      .strict()
      .optional()
  })
  .strict();

function getEffectiveReviewOptions(
  overrides?: ReviewOptions
): ReviewOptions {
  const envMinConf = process.env.REVIEW_MIN_CONFIDENCE;
  const envMaxComments = process.env.REVIEW_MAX_COMMENTS;

  return {
    ...(envMinConf !== undefined ? { minConfidence: envMinConf } : {}),
    ...(envMaxComments !== undefined ? { maxComments: envMaxComments } : {}),
    ...overrides
  };
}

export async function buildApp(
  options?: BuildAppOptions
): Promise<FastifyInstance> {
  const env = options?.env ?? process.env;
  const securityConfig = resolveApiSecurityConfig(env, {
    hasSessionRepository: Boolean(options?.dashboardSessionRepository)
  });

  const app = Fastify({
    logger: { level: securityConfig.isProduction ? "info" : "warn" },
    bodyLimit: 256 * 1024,
    logController: new LogController({ disableRequestLogging: true })
  });

  await app.register(cors, {
    origin: securityConfig.corsOrigin,
    methods: ["GET", "POST", "PUT"],
    credentials: true
  });

  await app.register(rateLimit, {
    max: 30,
    timeWindow: "1 minute"
  });

  app.get("/health", async () => ({ status: "ok" }));

  let ownedPersistence: PersistenceUnit | undefined;
  let ownedSessionPrisma: PrismaClientLike | undefined;
  let ownedQueueManager: ReviewQueueManager | undefined;
  let persistence = options?.persistence;
  let sessionRepository = options?.dashboardSessionRepository;
  const dbConfig = loadDatabaseConfigFromEnv(env);

  if (dbConfig && (!persistence || !sessionRepository)) {
    const prisma = createPrismaClient(dbConfig);
    if (!persistence) {
      ownedPersistence = createPersistenceUnit(prisma);
      persistence = ownedPersistence;
    } else {
      ownedSessionPrisma = prisma;
    }
    if (!sessionRepository) {
      sessionRepository = createDashboardSessionRepository(prisma);
    }
  }

  if (securityConfig.requireManualReviewAuth && !sessionRepository) {
    await ownedPersistence?.close();
    await ownedSessionPrisma?.$disconnect();
    await app.close();
    throw new Error(
      "Manual review authentication is required, but session storage could not be initialized."
    );
  }

  let githubClientFactory = options?.githubClientFactory;
  const hasGitHubAppConfig = Boolean(
    env.GITHUB_APP_ID?.trim() ||
      env.GITHUB_PRIVATE_KEY?.trim()
  );
  if (!githubClientFactory && hasGitHubAppConfig) {
    const appConfig = loadGitHubAppConfigFromEnv(env);
    githubClientFactory = createGitHubClientFactory(
      createGitHubAppAuth(appConfig)
    );
  }

  let webhookOptions: GitHubWebhookPluginOptions =
    options?.webhookOptions ?? {};

  if (!webhookOptions.eventHandler) {
    if (persistence) {
      webhookOptions = {
        ...webhookOptions,
        useInMemoryDedup: false,
        eventHandler: createPersistedWebhookHandler(persistence)
      };
    } else {
      if (options?.queueManager) {
        webhookOptions = {
          ...webhookOptions,
          eventHandler: createQueueWebhookHandler(options.queueManager)
        };
      } else {
        const queueConfig = loadQueueConfigFromEnv(env);
        if (queueConfig) {
          ownedQueueManager = createReviewQueueManager(queueConfig, {
            onRedisError: (safeMessage) => {
              app.log.warn({ redisError: safeMessage }, "Redis queue error");
            }
          });
          webhookOptions = {
            ...webhookOptions,
            eventHandler: createQueueWebhookHandler(ownedQueueManager)
          };
        }
      }
    }
  }

  const readinessQueueManager = options?.queueManager ?? ownedQueueManager;

  // Readiness probe verifies configured PostgreSQL and Redis dependencies
  // without exposing secrets, URLs, or internal stack traces.
  app.get(
    "/ready",
    { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (_request, reply) => {
      const checks: {
        database: "ok" | "error" | "not_configured";
        redis: "ok" | "error" | "not_configured";
      } = {
        database: "not_configured",
        redis: "not_configured"
      };
      let queueCounts: {
        review: Record<string, number>;
        lifecycle: Record<string, number>;
      } | null = null;
      let ready = true;

      if (persistence) {
        try {
          await persistence.verifyReady();
          checks.database = "ok";
        } catch {
          checks.database = "error";
          ready = false;
        }
      }

      if (readinessQueueManager) {
        try {
          await readinessQueueManager.verifyReady();
          checks.redis = "ok";
          try {
            queueCounts = await readinessQueueManager.getQueueCounts();
          } catch {
            // Queue count telemetry failure does not flip readiness if ping succeeded.
          }
        } catch {
          checks.redis = "error";
          ready = false;
        }
      }

      return reply.code(ready ? 200 : 503).send({
        status: ready ? "ready" : "not_ready",
        checks,
        ...(queueCounts ? { queues: queueCounts } : {})
      });
    }
  );

  if (ownedPersistence || ownedSessionPrisma || ownedQueueManager) {
    app.addHook("onClose", async () => {
      await ownedPersistence?.close();
      await ownedSessionPrisma?.$disconnect();
      await ownedQueueManager?.close();
    });
  }

  await app.register(githubWebhookPlugin, webhookOptions);

  if (sessionRepository) {
    await registerDashboardAuthRoutes(app, { sessionRepository, env });
    if (persistence && githubClientFactory) {
      await registerDashboardRoutes(app, {
        sessionRepository,
        persistence,
        githubClientFactory
      });
    } else {
      app.all("/api/dashboard/*", async (_request, reply) =>
        reply.code(503).send({
          error:
            "Dashboard data is unavailable until PostgreSQL and GitHub App credentials are configured."
        })
      );
    }
  } else {
    app.get("/api/auth/me", async (_request, reply) =>
      reply.code(401).send({ authenticated: false })
    );
    app.get("/api/auth/github", async (_request, reply) =>
      reply.code(503).send({
        error: "Dashboard login requires DATABASE_URL and OAuth configuration."
      })
    );
    app.get("/api/auth/github/callback", async (_request, reply) =>
      reply.code(503).send({
        error: "Dashboard login requires DATABASE_URL and OAuth configuration."
      })
    );
    app.post("/api/auth/logout", async (_request, reply) =>
      reply.code(401).send({ error: "Authentication required." })
    );
  }

  app.addHook("preHandler", async (request, reply) => {
    if (
      !securityConfig.requireManualReviewAuth ||
      !isManualReviewRequest(request)
    ) {
      return;
    }
    if (!sessionRepository) {
      return reply.code(401).send({ error: "Authentication required." });
    }
    const session = await resolveDashboardSession(request, sessionRepository);
    if (!session) {
      return reply.code(401).send({ error: "Authentication required." });
    }
    if (
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      !hasValidDashboardCsrfToken(request)
    ) {
      return reply.code(403).send({ error: "Invalid CSRF token." });
    }
  });

  app.post("/api/review", async (request, reply) => {
    const parsed = ReviewRequestSchema.safeParse(request.body);

    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid review request",
        details: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message
        }))
      });
    }

    if (
      !/\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/.test(parsed.data.filename)
    ) {
      return reply.code(400).send({
        error:
          "Unsupported file extension. Use a JavaScript or TypeScript file."
      });
    }

    try {
      const deterministic = collectDeterministicFindings(parsed.data);
      const reviewOptions = getEffectiveReviewOptions(options?.reviewOptions);
      const apiKey = process.env.GROQ_API_KEY?.trim();

      if (!apiKey) {
        const { aiAddedCount: _ignored, ...finalized } = finalizeReview(
          {
            filename: parsed.data.filename,
            linesReviewed: deterministic.linesReviewed,
            limitations: deterministic.limitations,
            deterministicFindings: deterministic.findings,
            aiFindings: []
          },
          reviewOptions
        );

        return reply.code(200).send({
          ...finalized,
          aiReviewStatus: "skipped",
          aiReviewMessage:
            "Groq API key is not configured. Deterministic review only."
        });
      }

      try {
        const { reviewWithAi } = await import("./ai-review.js");
        const { validateAiEvidence } = await import(
          "./ai-evidence-validator.js"
        );
        const { verifyAiFindings } = await import("./ai-verifier.js");

        const aiFindings = await reviewWithAi(
          parsed.data.filename,
          parsed.data.code
        );

        const validationResult = validateAiEvidence(
          aiFindings,
          parsed.data.code
        );
        const acceptedFindings = validationResult.accepted;

        let verifiedFindings: typeof acceptedFindings = [];
        let verificationUncertainCount = 0;
        let verificationUnavailableCount = 0;
        let verificationUnavailableReason: string | undefined;
        if (acceptedFindings.length > 0) {
          const verified = await verifyAiFindings(
            acceptedFindings,
            parsed.data.code
          );
          const summary = summarizeVerificationResults(verified);
          verifiedFindings = summary.verifiedFindings;
          verificationUncertainCount = summary.uncertainCount;
          verificationUnavailableCount = summary.unavailableCount;
          verificationUnavailableReason = summary.firstUnavailableReason;
        }

        const { aiAddedCount, ...finalized } = finalizeReview(
          {
            filename: parsed.data.filename,
            linesReviewed: deterministic.linesReviewed,
            limitations: deterministic.limitations,
            deterministicFindings: deterministic.findings,
            aiFindings: verifiedFindings
          },
          reviewOptions
        );

        if (verificationUnavailableCount > 0) {
          request.log.warn(
            {
              unavailableCount: verificationUnavailableCount,
              ...(verificationUnavailableReason
                ? { aiError: verificationUnavailableReason }
                : {})
            },
            "AI verification unavailable for one or more findings."
          );

          const message =
            verifiedFindings.length > 0
              ? `AI verification was unavailable for ${verificationUnavailableCount} finding(s). Added ${aiAddedCount} verified finding(s).`
              : "AI verification could not complete. Showing deterministic findings only.";

          return reply.code(200).send({
            ...finalized,
            aiReviewStatus: "unavailable",
            aiReviewMessage: message
          });
        }

        return reply.code(200).send({
          ...finalized,
          aiReviewStatus: "completed",
          aiReviewMessage:
            verificationUncertainCount > 0
              ? `AI review completed. Added ${aiAddedCount} verified finding(s); ${verificationUncertainCount} uncertain finding(s) withheld.`
              : `AI review completed. Added ${aiAddedCount} verified finding(s).`
        });
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);

        const safeMessage = redactAiError(errorMessage);

        request.log.warn(
          { aiError: safeMessage },
          "AI review unavailable; returning deterministic findings."
        );

        const { aiAddedCount: _ignored, ...finalized } = finalizeReview(
          {
            filename: parsed.data.filename,
            linesReviewed: deterministic.linesReviewed,
            limitations: deterministic.limitations,
            deterministicFindings: deterministic.findings,
            aiFindings: []
          },
          reviewOptions
        );

        return reply.code(200).send({
          ...finalized,
          aiReviewStatus: "unavailable",
          aiReviewMessage:
            "AI review could not complete. Showing deterministic findings only."
        });
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Review failed";
      if (FILE_LINE_LIMIT_ERROR_REGEX.test(message)) {
        return reply.code(400).send({ error: message });
      }
      request.log.error(
        { err: redactAiError(message) },
        "Unexpected error during single-file review."
      );
      return reply.code(500).send({ error: "Internal server error" });
    }
  });

  app.post(
    "/api/review/diff",
    { bodyLimit: 1024 * 1024 },
    async (request, reply) => {
      const parsed = DiffReviewRequestSchema.safeParse(request.body);

      if (!parsed.success) {
        return reply.code(400).send({
          error: "Invalid PR diff review request",
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message
          }))
        });
      }

      const fileEntries = Object.entries(parsed.data.files);
      if (fileEntries.length > MAX_DIFF_FILES) {
        return reply.code(400).send({
          error: `Too many files in snapshot (${fileEntries.length}); maximum is ${MAX_DIFF_FILES}.`
        });
      }

      let totalBytes = 0;
      for (const [, content] of fileEntries) {
        totalBytes += Buffer.byteLength(content, "utf8");
        if (totalBytes > MAX_DIFF_SNAPSHOT_BYTES) {
          return reply.code(413).send({
            error: `Repository snapshot exceeds maximum size (${MAX_DIFF_SNAPSHOT_BYTES} bytes).`
          });
        }
      }

      const effectivePhase1Opts = getEffectiveReviewOptions(
        options?.reviewOptions
      );
      const apiKey = process.env.GROQ_API_KEY?.trim();

      try {
        const result = await reviewRepositoryDiff(
          {
            repositoryId: parsed.data.repositoryId,
            pullRequestId: parsed.data.pullRequestId,
            baseSha: parsed.data.baseSha,
            headSha: parsed.data.headSha,
            diff: parsed.data.diff,
            files: parsed.data.files,
            config: {
              reviewMode: parsed.data.config?.reviewMode,
              minConfidence:
                parsed.data.config?.minConfidence ??
                effectivePhase1Opts.minConfidence,
              maxComments:
                parsed.data.config?.maxComments ??
                effectivePhase1Opts.maxComments,
              tokenBudget: parsed.data.config?.tokenBudget,
              ignorePatterns: parsed.data.config?.ignorePatterns,
              includePatterns: parsed.data.config?.includePatterns,
              enableTypeCheck: parsed.data.config?.enableTypeCheck,
              enableAstContext: parsed.data.config?.enableAstContext,
              analyzers: parsed.data.config?.analyzers
            }
          },
          apiKey
            ? {
                aiReviewer: async ({ filename, code, contextPackage }) => {
                  try {
                    const { reviewWithAi } = await import("./ai-review.js");
                    const { validateAiEvidence } = await import(
                      "./ai-evidence-validator.js"
                    );
                    const { verifyAiFindings } = await import(
                      "./ai-verifier.js"
                    );

                    const rawAi = await reviewWithAi(filename, code, {
                      contextPackage
                    });
                    const validated = validateAiEvidence(rawAi, code);
                    if (validated.accepted.length === 0) {
                      return {
                        status: "completed",
                        findings: [],
                        message: "No AI findings passed evidence validation."
                      };
                    }
                    const verified = await verifyAiFindings(
                      validated.accepted,
                      code
                    );
                    const verificationSummary =
                      summarizeVerificationResults(verified);
                    if (verificationSummary.unavailableCount > 0) {
                      const safeReason =
                        verificationSummary.firstUnavailableReason ??
                        `AI verification was unavailable for ${verificationSummary.unavailableCount} finding(s).`;
                      request.log.warn(
                        {
                          filename,
                          unavailableCount:
                            verificationSummary.unavailableCount,
                          aiError: safeReason
                        },
                        "AI verification unavailable for PR diff file; continuing with deterministic/other analyzers."
                      );
                      return {
                        status: "unavailable",
                        findings: [],
                        message: safeReason
                      };
                    }
                    const kept = verificationSummary.verifiedFindings;
                    return {
                      status: "completed",
                      findings: kept,
                      message:
                        verificationSummary.uncertainCount > 0
                          ? `Verified ${kept.length} AI finding(s); ${verificationSummary.uncertainCount} uncertain finding(s) withheld.`
                          : `Verified ${kept.length} AI finding(s).`
                    };
                  } catch (error) {
                    const msg =
                      error instanceof Error ? error.message : String(error);
                    const safeMsg = redactAiError(msg);
                    request.log.warn(
                      { aiError: safeMsg, filename },
                      "AI diff review unavailable for file; continuing with deterministic/other analyzers."
                    );
                    return {
                      status: "unavailable",
                      findings: [],
                      message: safeMsg
                    };
                  }
                }
              }
            : undefined
        );

        return reply.code(200).send(result);
      } catch (error) {
        if (error instanceof DiffParseError) {
          return reply.code(400).send({
            error: "Malformed unified diff",
            message: error.message
          });
        }
        const message =
          error instanceof Error ? error.message : "PR diff review failed";
        request.log.error(
          { err: redactAiError(message) },
          "Unexpected error during PR diff review."
        );
        return reply.code(500).send({ error: "Internal server error" });
      }
    }
  );

  app.setErrorHandler((error, request, reply) => {
    const statusCode =
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      typeof error.statusCode === "number"
        ? error.statusCode
        : 500;

    const message =
      error instanceof Error ? error.message : "Request failed";

    request.log.warn({ err: redactAiError(message) }, "Request failed");

    if (statusCode === 413) {
      return reply.code(413).send({
        error: "Request too large."
      });
    }

    const isClientError = statusCode >= 400 && statusCode < 500;

    return reply.code(isClientError ? statusCode : 500).send({
      error: isClientError ? message : "Internal server error"
    });
  });

  return app;
}
