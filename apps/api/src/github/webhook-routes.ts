import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import {
  createDefaultWebhookHandler,
  createInMemoryDeliveryStore,
  type DeliveryDeduplicationStore,
  type WebhookEventHandler
} from "./webhook-handler.js";
import { redactGitHubSecrets } from "./github-types.js";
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
  /** Injectable bounded delivery deduplication store. */
  dedupStore?: DeliveryDeduplicationStore | undefined;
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
    options.eventHandler ?? createDefaultWebhookHandler();
  const dedupStore =
    options.dedupStore ?? createInMemoryDeliveryStore();

  // Preserve original raw bytes without re-serializing JSON.
  // Scoped strictly to this Fastify plugin encapsulation context.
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

    // 5. Process-local bounded duplicate delivery check.
    const isDuplicate = dedupStore.markAndCheckDuplicate(
      headerResult.deliveryId
    );
    if (isDuplicate) {
      return reply.code(202).send({
        accepted: false,
        status: "duplicate",
        duplicate: true,
        event: headerResult.event,
        deliveryId: headerResult.deliveryId
      });
    }

    // 6. Hand off normalized event to injectable handler and acknowledge quickly.
    // Note: Durable Redis/BullMQ queuing belongs to Milestone 4.
    try {
      await eventHandler.handle(validation.normalized);
    } catch (error) {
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
        error: "Failed to process accepted webhook event.",
        code: "HANDLER_ERROR"
      });
    }

    return reply.code(202).send({
      accepted: true,
      status: "accepted",
      deliveryId: headerResult.deliveryId,
      event: validation.normalized.event,
      action: validation.normalized.action,
      durableQueue: false
    });
  });
};
