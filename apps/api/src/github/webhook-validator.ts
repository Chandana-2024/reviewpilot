import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const SIGNATURE_HEADER_REGEX = /^sha256=([0-9a-f]{64})$/i;
const EVENT_HEADER_REGEX = /^[a-z0-9_]{1,64}$/;
const DELIVERY_ID_REGEX = /^[a-zA-Z0-9._-]{1,128}$/;
const SAFE_OWNER_OR_REPO_REGEX = /^[a-zA-Z0-9._-]{1,100}$/;
const SHA_REGEX = /^[a-fA-F0-9]{7,64}$/;

export const SUPPORTED_WEBHOOK_EVENTS = [
  "pull_request",
  "installation",
  "installation_repositories"
] as const;

export type SupportedWebhookEventName =
  (typeof SUPPORTED_WEBHOOK_EVENTS)[number];

export const SUPPORTED_PR_ACTIONS = [
  "opened",
  "synchronize",
  "reopened",
  "ready_for_review",
  "review_requested",
  "closed"
] as const;

export const SUPPORTED_INSTALLATION_ACTIONS = [
  "created",
  "deleted",
  "suspend",
  "unsuspend",
  "new_permissions_accepted"
] as const;

export const SUPPORTED_INSTALLATION_REPO_ACTIONS = [
  "added",
  "removed"
] as const;

const SafeOwnerLoginSchema = z
  .string()
  .trim()
  .regex(SAFE_OWNER_OR_REPO_REGEX, "Invalid GitHub owner login")
  .refine((v) => v !== "." && v !== "..", "Invalid GitHub owner login");

const SafeRepoNameSchema = z
  .string()
  .trim()
  .regex(SAFE_OWNER_OR_REPO_REGEX, "Invalid GitHub repository name")
  .refine((v) => v !== "." && v !== "..", "Invalid GitHub repository name");

const SafeRepoFullNameSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9._-]{1,100}\/[a-zA-Z0-9._-]{1,100}$/)
  .refine((v) => {
    const [owner, name] = v.split("/");
    return owner !== ".." && name !== ".." && owner !== "." && name !== ".";
  }, "Invalid repository full_name");

const GitHubRepositoryPayloadSchema = z.object({
  id: z.number().int().positive(),
  name: SafeRepoNameSchema,
  full_name: SafeRepoFullNameSchema,
  default_branch: z.string().trim().min(1).max(200).optional(),
  private: z.boolean().optional(),
  owner: z.object({
    id: z.number().int().positive().optional(),
    login: SafeOwnerLoginSchema
  })
});

const GitHubInstallationRefSchema = z.object({
  id: z.number().int().positive(),
  account: z
    .object({
      id: z.number().int().positive().optional(),
      login: SafeOwnerLoginSchema,
      type: z.string().trim().min(1).max(60).optional()
    })
    .optional()
});

export const PullRequestWebhookPayloadSchema = z.object({
  action: z.enum(SUPPORTED_PR_ACTIONS),
  number: z.number().int().positive().optional(),
  installation: z.object({
    id: z.number().int().positive()
  }),
  repository: GitHubRepositoryPayloadSchema,
  pull_request: z.object({
    id: z.number().int().positive(),
    number: z.number().int().positive(),
    title: z.string().max(1000),
    state: z.enum(["open", "closed"]),
    draft: z.boolean().optional(),
    base: z.object({
      sha: z.string().trim().regex(SHA_REGEX, "Invalid base commit SHA"),
      ref: z.string().trim().min(1).max(255)
    }),
    head: z.object({
      sha: z.string().trim().regex(SHA_REGEX, "Invalid head commit SHA"),
      ref: z.string().trim().min(1).max(255)
    })
  }),
  sender: z
    .object({
      id: z.number().int().positive(),
      login: SafeOwnerLoginSchema
    })
    .optional()
});

const RepoSummarySchema = z.object({
  id: z.number().int().positive(),
  name: SafeRepoNameSchema,
  full_name: SafeRepoFullNameSchema,
  private: z.boolean().optional()
});

export const InstallationWebhookPayloadSchema = z.object({
  action: z.enum(SUPPORTED_INSTALLATION_ACTIONS),
  installation: GitHubInstallationRefSchema.extend({
    account: z.object({
      id: z.number().int().positive().optional(),
      login: SafeOwnerLoginSchema,
      type: z.string().trim().min(1).max(60).optional()
    })
  }),
  repositories: z.array(RepoSummarySchema).optional(),
  sender: z
    .object({
      id: z.number().int().positive(),
      login: SafeOwnerLoginSchema
    })
    .optional()
});

export const InstallationRepositoriesWebhookPayloadSchema = z.object({
  action: z.enum(SUPPORTED_INSTALLATION_REPO_ACTIONS),
  installation: GitHubInstallationRefSchema,
  repository_selection: z.enum(["all", "selected"]).optional(),
  repositories_added: z.array(RepoSummarySchema).optional(),
  repositories_removed: z.array(RepoSummarySchema).optional(),
  sender: z
    .object({
      id: z.number().int().positive(),
      login: SafeOwnerLoginSchema
    })
    .optional()
});

export type SignatureVerificationResult =
  | { valid: true }
  | {
      valid: false;
      status: 401 | 500;
      code:
        | "WEBHOOK_SECRET_NOT_CONFIGURED"
        | "MISSING_SIGNATURE"
        | "INVALID_SIGNATURE";
      message: string;
    };

export type HeaderValidationResult =
  | {
      valid: true;
      event: string;
      deliveryId: string;
    }
  | {
      valid: false;
      status: 400;
      code: "MISSING_EVENT" | "INVALID_EVENT" | "MISSING_DELIVERY_ID" | "INVALID_DELIVERY_ID";
      message: string;
    };

export type NormalizedWebhookEvent =
  | {
      event: "pull_request";
      action: (typeof SUPPORTED_PR_ACTIONS)[number];
      deliveryId: string;
      installationId: number;
      repository: {
        id: number;
        owner: string;
        name: string;
        fullName: string;
        defaultBranch: string;
        isPrivate: boolean;
      };
      pullRequest: {
        id: number;
        number: number;
        title: string;
        state: "open" | "closed";
        draft: boolean;
        baseSha: string;
        baseRef: string;
        headSha: string;
        headRef: string;
      };
      sender?: { id: number; login: string } | undefined;
    }
  | {
      event: "installation";
      action: (typeof SUPPORTED_INSTALLATION_ACTIONS)[number];
      deliveryId: string;
      installationId: number;
      account: {
        login: string;
        type: string;
      };
      repositories: Array<{
        id: number;
        name: string;
        fullName: string;
      }>;
    }
  | {
      event: "installation_repositories";
      action: (typeof SUPPORTED_INSTALLATION_REPO_ACTIONS)[number];
      deliveryId: string;
      installationId: number;
      repositoriesAdded: Array<{ id: number; name: string; fullName: string }>;
      repositoriesRemoved: Array<{ id: number; name: string; fullName: string }>;
    };

export type WebhookPayloadValidationResult =
  | {
      status: "accepted";
      normalized: NormalizedWebhookEvent;
    }
  | {
      status: "ignored";
      reason: string;
    }
  | {
      status: "invalid";
      message: string;
    };

/**
 * Verify GitHub's X-Hub-Signature-256 header against the exact raw request body bytes
 * using HMAC-SHA256 and constant-time comparison (`crypto.timingSafeEqual`).
 */
export function verifyWebhookSignature(params: {
  rawBody: Buffer;
  signatureHeader: string | string[] | undefined;
  secret: string | undefined;
}): SignatureVerificationResult {
  const secret = params.secret?.trim();
  if (!secret) {
    return {
      valid: false,
      status: 500,
      code: "WEBHOOK_SECRET_NOT_CONFIGURED",
      message: "GitHub webhook secret is not configured."
    };
  }

  if (
    params.signatureHeader === undefined ||
    Array.isArray(params.signatureHeader) ||
    params.signatureHeader.trim().length === 0
  ) {
    return {
      valid: false,
      status: 401,
      code: "MISSING_SIGNATURE",
      message: "Missing X-Hub-Signature-256 header."
    };
  }

  const match = SIGNATURE_HEADER_REGEX.exec(params.signatureHeader.trim());
  if (!match) {
    return {
      valid: false,
      status: 401,
      code: "INVALID_SIGNATURE",
      message: "Malformed or invalid webhook signature."
    };
  }

  const providedDigest = Buffer.from(match[1]!, "hex");
  const expectedHex = createHmac("sha256", secret)
    .update(params.rawBody)
    .digest("hex");
  const expectedDigest = Buffer.from(expectedHex, "hex");

  if (
    providedDigest.length !== expectedDigest.length ||
    !timingSafeEqual(providedDigest, expectedDigest)
  ) {
    return {
      valid: false,
      status: 401,
      code: "INVALID_SIGNATURE",
      message: "Invalid webhook signature."
    };
  }

  return { valid: true };
}

/**
 * Validate required GitHub webhook delivery and event headers.
 */
export function validateWebhookHeaders(headers: {
  "x-github-event"?: string | string[] | undefined;
  "x-github-delivery"?: string | string[] | undefined;
}): HeaderValidationResult {
  const rawEvent = headers["x-github-event"];
  if (rawEvent === undefined || Array.isArray(rawEvent) || !rawEvent.trim()) {
    return {
      valid: false,
      status: 400,
      code: "MISSING_EVENT",
      message: "Missing X-GitHub-Event header."
    };
  }
  const event = rawEvent.trim();
  if (!EVENT_HEADER_REGEX.test(event)) {
    return {
      valid: false,
      status: 400,
      code: "INVALID_EVENT",
      message: "Malformed X-GitHub-Event header."
    };
  }

  const rawDelivery = headers["x-github-delivery"];
  if (
    rawDelivery === undefined ||
    Array.isArray(rawDelivery) ||
    !rawDelivery.trim()
  ) {
    return {
      valid: false,
      status: 400,
      code: "MISSING_DELIVERY_ID",
      message: "Missing X-GitHub-Delivery header."
    };
  }
  const deliveryId = rawDelivery.trim();
  if (!DELIVERY_ID_REGEX.test(deliveryId)) {
    return {
      valid: false,
      status: 400,
      code: "INVALID_DELIVERY_ID",
      message: "Malformed X-GitHub-Delivery header."
    };
  }

  return {
    valid: true,
    event,
    deliveryId
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate webhook payload structure with Zod and accept only supported event/action pairs.
 */
export function validateAndNormalizeWebhookPayload(params: {
  event: string;
  deliveryId: string;
  payload: unknown;
}): WebhookPayloadValidationResult {
  const { event, deliveryId, payload } = params;

  if (!isRecord(payload)) {
    return {
      status: "invalid",
      message: "Webhook payload must be a JSON object."
    };
  }

  if (
    event !== "pull_request" &&
    event !== "installation" &&
    event !== "installation_repositories"
  ) {
    return {
      status: "ignored",
      reason: `Event "${event}" is not subscribed for processing.`
    };
  }

  const rawAction = payload.action;
  if (typeof rawAction !== "string" || !rawAction.trim()) {
    return {
      status: "invalid",
      message: `Webhook payload for "${event}" is missing a valid action.`
    };
  }

  if (event === "pull_request") {
    if (
      !SUPPORTED_PR_ACTIONS.includes(
        rawAction as (typeof SUPPORTED_PR_ACTIONS)[number]
      )
    ) {
      return {
        status: "ignored",
        reason: `Pull request action "${rawAction}" is ignored.`
      };
    }

    const parsed = PullRequestWebhookPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      return {
        status: "invalid",
        message: "Malformed pull_request webhook payload."
      };
    }

    const data = parsed.data;
    return {
      status: "accepted",
      normalized: {
        event: "pull_request",
        action: data.action,
        deliveryId,
        installationId: data.installation.id,
        repository: {
          id: data.repository.id,
          owner: data.repository.owner.login,
          name: data.repository.name,
          fullName: data.repository.full_name,
          defaultBranch: data.repository.default_branch ?? "main",
          isPrivate: Boolean(data.repository.private)
        },
        pullRequest: {
          id: data.pull_request.id,
          number: data.pull_request.number,
          title: data.pull_request.title,
          state: data.pull_request.state,
          draft: Boolean(data.pull_request.draft),
          baseSha: data.pull_request.base.sha,
          baseRef: data.pull_request.base.ref,
          headSha: data.pull_request.head.sha,
          headRef: data.pull_request.head.ref
        },
        ...(data.sender ? { sender: data.sender } : {})
      }
    };
  }

  if (event === "installation") {
    if (
      !SUPPORTED_INSTALLATION_ACTIONS.includes(
        rawAction as (typeof SUPPORTED_INSTALLATION_ACTIONS)[number]
      )
    ) {
      return {
        status: "ignored",
        reason: `Installation action "${rawAction}" is ignored.`
      };
    }

    const parsed = InstallationWebhookPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      return {
        status: "invalid",
        message: "Malformed installation webhook payload."
      };
    }

    const data = parsed.data;
    return {
      status: "accepted",
      normalized: {
        event: "installation",
        action: data.action,
        deliveryId,
        installationId: data.installation.id,
        account: {
          login: data.installation.account.login,
          type: data.installation.account.type ?? "User"
        },
        repositories: (data.repositories ?? []).map((r) => ({
          id: r.id,
          name: r.name,
          fullName: r.full_name
        }))
      }
    };
  }

  // installation_repositories
  if (
    !SUPPORTED_INSTALLATION_REPO_ACTIONS.includes(
      rawAction as (typeof SUPPORTED_INSTALLATION_REPO_ACTIONS)[number]
    )
  ) {
    return {
      status: "ignored",
      reason: `Installation repositories action "${rawAction}" is ignored.`
    };
  }

  const parsed = InstallationRepositoriesWebhookPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    return {
      status: "invalid",
      message: "Malformed installation_repositories webhook payload."
    };
  }

  const data = parsed.data;
  return {
    status: "accepted",
    normalized: {
      event: "installation_repositories",
      action: data.action,
      deliveryId,
      installationId: data.installation.id,
      repositoriesAdded: (data.repositories_added ?? []).map((r) => ({
        id: r.id,
        name: r.name,
        fullName: r.full_name
      })),
      repositoriesRemoved: (data.repositories_removed ?? []).map((r) => ({
        id: r.id,
        name: r.name,
        fullName: r.full_name
      }))
    }
  };
}
