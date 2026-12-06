import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import {
  collectDeterministicFindings,
  finalizeReview,
  ReviewRequestSchema,
  type ReviewOptions
} from "@review-bot/review-engine";

export interface BuildAppOptions {
  reviewOptions?: ReviewOptions | undefined;
}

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
  const app = Fastify({
    logger: { level: process.env.NODE_ENV === "production" ? "info" : "warn" },
    bodyLimit: 256 * 1024,
    disableRequestLogging: true
  });

  await app.register(cors, {
    origin: process.env.WEB_ORIGIN ?? "http://localhost:5173",
    methods: ["GET", "POST"],
    credentials: false
  });

  await app.register(rateLimit, {
    max: 30,
    timeWindow: "1 minute"
  });

  app.get("/health", async () => ({ status: "ok" }));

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
        // AI review with evidence validation and verification integration
        const { reviewWithAi } = await import("./ai-review.js");
        const { validateAiEvidence } = await import(
          "./ai-evidence-validator.js"
        );
        const { verifyAiFindings } = await import("./ai-verifier.js");

        // Step 1: Generate AI findings
        const aiFindings = await reviewWithAi(
          parsed.data.filename,
          parsed.data.code
        );

        // Step 2: Validate evidence
        const validationResult = validateAiEvidence(
          aiFindings,
          parsed.data.code
        );
        const acceptedFindings = validationResult.accepted;

        // Step 3: Verify accepted findings (if any)
        let verifiedFindings: typeof acceptedFindings = [];
        if (acceptedFindings.length > 0) {
          const verified = await verifyAiFindings(
            acceptedFindings,
            parsed.data.code
          );
          // Keep only explicitly verified findings
          verifiedFindings = verified.filter(
            (f) => f.verificationStatus === "verified"
          );
        }

        // Step 4: Merge, deduplicate, filter by confidence, rank, score, calculate final PR risk, and cap presentation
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

        return reply.code(200).send({
          ...finalized,
          aiReviewStatus: "completed",
          aiReviewMessage: `AI review completed. Added ${aiAddedCount} verified finding(s).`
        });
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);

        const safeMessage = errorMessage.replace(
          /gsk_[A-Za-z0-9_-]+/g,
          "[REDACTED]"
        );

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
      return reply.code(400).send({ error: message });
    }
  });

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

    request.log.warn({ err: message }, "Request failed");

    if (statusCode === 413) {
      return reply.code(413).send({
        error: "Request too large. Maximum request body is 256 KiB."
      });
    }

    const isClientError = statusCode >= 400 && statusCode < 500;

    return reply.code(isClientError ? statusCode : 500).send({
      error: isClientError ? message : "Internal server error"
    });
  });

  return app;
}
