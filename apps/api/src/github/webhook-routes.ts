import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import { DatabaseUnavailableError } from "../db/index.js";
import { QueueUnavailableError } from "../queue/index.js";
import { redactGitHubSecrets } from "./github-types.js";
import {
  createInMemoryDeliveryStore,
  createUnavailableQueueHandler,
  type DeliveryDeduplicationStore,
  type WebhookEventHandler
} from "./webhook-handler.js";
import {
  validateAndNormalizeWebhookPayload,
  validateWebhookHeaders,
  verifyWebhookSignature
} from "./webhook-validator.js";

export const DEFAULT_MAX_WEBHOOK_BODY_BYTES = 1024 * 1024; // 1 MiB

export interface GitHubWebhookPluginOptions {
  /** Override webhook secret (defaults to reading process.env.GITHUB_WEBHOOK_SECRET dynamically). */
  webhookSecret?: string | undefined;
  /** Maximum webhook body size in bytes (default: 1 MiB). */
  maxBodyBytes?: number | undefined;
  /** Injectable event handler invoked for validated, non-duplicate events. */
  eventHandler?: WebhookEventHandler | undefined;
  /** Injectable delivery deduplication store (secondary when DB unique constraint is active). */
  dedupStore?: DeliveryDeduplicationStore | undefined;
  /** Set false to always consult DB unique constraint instead of skipping via process-local cache. */
  useInMemoryDedup?: boolean | undefined;
}

/**
 * Encapsulated Fastify plugin for `POST /api/webhooks/github`.
 * Preserves the exact raw request body Buffer ONLY within this plugin scope so
 * HMAC-SHA256 verification uses original bytes without affecting other routes.
 */
export const githubWebhookPlugin: FastifyPluginAsync<
  GitHubWebhookPluginOptions
> = async (fastify: FastifyInstance, options) => {
  const rawBodyByRequest = new WeakMap<FastifyRequest, Buffer>();
  const maxBodyBytes = Math.max(
    1024,
    options.maxBodyBytes ?? DEFAULT_MAX_WEBHOOK_BODY_BYTES
  );
  const eventHandler =
    options.eventHandler ?? createUnavailableQueueHandler();
  const dedupStore =
    options.dedupStore ?? createInMemoryDeliveryStore();
  const useInMemoryDedup = options.useInMemoryDedup ?? true;

  fastify.addContentTypeParser(
    "application/json",
    { parseAs: "buffer", bodyLimit: maxBodyBytes },
    (request, body, done) => {
      const bufferBody = Buffer.isBuffer(body) ? body : Buffer.from(body);
      rawBodyByRequest.set(request, bufferBody);
      done(null, bufferBody);
    }
  );

  fastify.post("/api/webhooks/github", async (request, reply) => {
    const rawBody =
      rawBodyByRequest.get(request) ??
      (Buffer.isBuffer(request.body) ? request.body : undefined);

    if (!rawBody) {
      return reply.code(400).send({
        error: "Missing raw webhook body.",
        code: "MISSING_BODY"
      });
    }

    // 1. Verify HMAC-SHA256 signature against exact raw body bytes first.
    const secret =
      options.webhookSecret !== undefined
        ? options.webhookSecret
        : process.env.GITHUB_WEBHOOK_SECRET;

    const sigResult = verifyWebhookSignature({
      rawBody,
      signatureHeader: request.headers["x-hub-signature-256"],
      secret
    });

    if (!sigResult.valid) {
      request.log.warn(
        { code: sigResult.code },
        "Rejected GitHub webhook signature check."
      );
      return reply.code(sigResult.status).send({
        error: sigResult.message,
        code: sigResult.code
      });
    }

    // 2. Parse JSON only after signature verification passes.
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return reply.code(400).send({
        error: "Invalid JSON webhook payload.",
        code: "INVALID_JSON"
      });
    }

    // 3. Validate X-GitHub-Event and X-GitHub-Delivery headers.
    const headerResult = validateWebhookHeaders({
      "x-github-event": request.headers["x-github-event"],
      "x-github-delivery": request.headers["x-github-delivery"]
    });

    if (!headerResult.valid) {
      return reply.code(headerResult.status).send({
        error: headerResult.message,
        code: headerResult.code
      });
    }

    // 4. Validate payload structure with Zod and filter supported event/action pairs.
    const validation = validateAndNormalizeWebhookPayload({
      event: headerResult.event,
      deliveryId: headerResult.deliveryId,
      payload: parsedJson
    });

    if (validation.status === "invalid") {
      return reply.code(400).send({
        error: validation.message,
        code: "INVALID_PAYLOAD"
      });
    }

    if (validation.status === "ignored") {
      return reply.code(202).send({
        accepted: false,
        status: "ignored",
        event: headerResult.event,
        deliveryId: headerResult.deliveryId,
        reason: validation.reason
      });
    }

    // 5. Optional fast-path process-local check (DB unique constraint remains authoritative when enabled).
    if (useInMemoryDedup && dedupStore.hasSeen(headerResult.deliveryId)) {
      return reply.code(202).send({
        accepted: false,
        status: "duplicate",
        duplicate: true,
        event: headerResult.event,
        deliveryId: headerResult.deliveryId
      });
    }

    // 6. Persist via transactional outbox (or queue) and return 202 ONLY after commit/enqueue succeeds.
    try {
      const handleResult = await eventHandler.handle(validation.normalized);

      if (handleResult?.duplicate) {
        if (useInMemoryDedup) {
          dedupStore.markSeen(headerResult.deliveryId);
        }
        return reply.code(202).send({
          accepted: false,
          status: "duplicate",
          duplicate: true,
          event: headerResult.event,
          deliveryId: headerResult.deliveryId
        });
      }

      if (useInMemoryDedup) {
        dedupStore.markSeen(headerResult.deliveryId);
      }

      return reply.code(202).send({
        accepted: true,
        status: "accepted",
        deliveryId: headerResult.deliveryId,
        event: validation.normalized.event,
        action: validation.normalized.action,
        queued: handleResult ? handleResult.queued : false,
        durableQueue: handleResult ? handleResult.queued : false,
        persisted: handleResult?.persisted ?? false,
        ...(handleResult?.jobId ? { jobId: handleResult.jobId } : {}),
        ...(handleResult?.outboxEventId
          ? { outboxEventId: handleResult.outboxEventId }
          : {}),
        ...(handleResult?.queueName
          ? { queueName: handleResult.queueName }
          : {}),
        ...(handleResult?.duplicateJob !== undefined
          ? { duplicateJob: handleResult.duplicateJob }
          : {})
      });
    } catch (error) {
      if (error instanceof DatabaseUnavailableError) {
        request.log.warn(
          {
            deliveryId: headerResult.deliveryId,
            event: headerResult.event,
            code: error.code
          },
          "PostgreSQL persistence unavailable; webhook not acknowledged so GitHub can retry."
        );
        return reply.code(503).send({
          error: "Database persistence is currently unavailable; please retry.",
          code: error.code
        });
      }

      if (error instanceof QueueUnavailableError) {
        request.log.warn(
          {
            deliveryId: headerResult.deliveryId,
            event: headerResult.event,
            code: error.code
          },
          "Review queue unavailable; webhook not marked delivered so GitHub can retry."
        );
        return reply.code(503).send({
          error: "Review queue is currently unavailable; please retry.",
          code: error.code
        });
      }

      const msg = error instanceof Error ? error.message : String(error);
      request.log.warn(
        {
          deliveryId: headerResult.deliveryId,
          event: headerResult.event,
          err: redactGitHubSecrets(msg)
        },
        "Webhook event handler failed."
      );
      return reply.code(500).send({
        error: "Failed to persist or enqueue webhook event.",
        code: "HANDLER_ERROR"
      });
    }
  });
};
