import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../app.js";
import {
  createInMemoryDeliveryStore,
  verifyWebhookSignature,
  type NormalizedWebhookEvent
} from "../github/index.js";

function signRawBody(rawBody: string | Buffer, secret: string): string {
  const hex = createHmac("sha256", secret).update(rawBody).digest("hex");
  return `sha256=${hex}`;
}

function makePullRequestPayload(overrides: Record<string, unknown> = {}) {
  return {
    action: "opened",
    installation: { id: 1001 },
    repository: {
      id: 2002,
      name: "reviewpilot",
      full_name: "Chandana-2024/reviewpilot",
      default_branch: "main",
      private: false,
      owner: { login: "Chandana-2024" }
    },
    pull_request: {
      id: 3003,
      number: 18,
      title: "Add webhook endpoint",
      state: "open",
      draft: false,
      base: {
        sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ref: "main"
      },
      head: {
        sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        ref: "feature/webhook"
      }
    },
    sender: {
      id: 4004,
      login: "Chandana-2024"
    },
    ...overrides
  };
}

describe("GitHub webhook signature & route verification", () => {
  const secret = "test_webhook_secret_12345";
  let app: FastifyInstance | undefined;

  beforeEach(() => {
    vi.stubEnv("GITHUB_WEBHOOK_SECRET", secret);
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.unstubAllEnvs();
  });

  it("verifies valid signatures and rejects missing, malformed, wrong-length, invalid, or unconfigured signatures", () => {
    const raw = Buffer.from('{"action":"opened"}', "utf8");
    const validSig = signRawBody(raw, secret);

    expect(
      verifyWebhookSignature({ rawBody: raw, signatureHeader: validSig, secret })
    ).toEqual({ valid: true });

    expect(
      verifyWebhookSignature({ rawBody: raw, signatureHeader: validSig, secret: "" })
    ).toMatchObject({ valid: false, status: 500, code: "WEBHOOK_SECRET_NOT_CONFIGURED" });

    expect(
      verifyWebhookSignature({ rawBody: raw, signatureHeader: undefined, secret })
    ).toMatchObject({ valid: false, status: 401, code: "MISSING_SIGNATURE" });

    expect(
      verifyWebhookSignature({ rawBody: raw, signatureHeader: "md5=abcd", secret })
    ).toMatchObject({ valid: false, status: 401, code: "INVALID_SIGNATURE" });

    expect(
      verifyWebhookSignature({ rawBody: raw, signatureHeader: "sha256=deadbeef", secret })
    ).toMatchObject({ valid: false, status: 401, code: "INVALID_SIGNATURE" });

    const wrongSig = `sha256=${"0".repeat(64)}`;
    expect(
      verifyWebhookSignature({ rawBody: raw, signatureHeader: wrongSig, secret })
    ).toMatchObject({ valid: false, status: 401, code: "INVALID_SIGNATURE" });
  });

  it("verifies exact raw-body bytes and rejects whitespace/formatting or payload mutations", async () => {
    const handler = vi.fn();
    app = await buildApp({
      webhookOptions: { eventHandler: { handle: handler } }
    });

    const payloadObj = makePullRequestPayload();
    const compactRaw = JSON.stringify(payloadObj);
    const spacedRaw = JSON.stringify(payloadObj, null, 2); // semantically identical JSON, different raw bytes!

    // Signature computed over compactRaw must FAIL when spacedRaw is sent
    const compactSig = signRawBody(compactRaw, secret);
    const badWhitespaceRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": compactSig,
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-whitespace-1"
      },
      payload: spacedRaw
    });
    expect(badWhitespaceRes.statusCode).toBe(401);
    expect(handler).not.toHaveBeenCalled();

    // Signature computed over exact spacedRaw bytes MUST PASS
    const spacedSig = signRawBody(spacedRaw, secret);
    const validRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": spacedSig,
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-whitespace-2"
      },
      payload: spacedRaw
    });
    expect(validRes.statusCode).toBe(202);
    expect(handler).toHaveBeenCalledTimes(1);

    // Mutated payload signed with original signature fails
    const mutatedRaw = JSON.stringify(
      makePullRequestPayload({ action: "closed" })
    );
    const mutatedRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": compactSig,
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-mutated-1"
      },
      payload: mutatedRaw
    });
    expect(mutatedRes.statusCode).toBe(401);
  });

  it("rejects missing event header, missing delivery ID, and invalid JSON", async () => {
    app = await buildApp();
    const raw = JSON.stringify(makePullRequestPayload());
    const sig = signRawBody(raw, secret);

    const noEvent = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sig,
        "x-github-delivery": "deliv-1"
      },
      payload: raw
    });
    expect(noEvent.statusCode).toBe(400);
    expect(noEvent.json().code).toBe("MISSING_EVENT");

    const noDelivery = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sig,
        "x-github-event": "pull_request"
      },
      payload: raw
    });
    expect(noDelivery.statusCode).toBe(400);
    expect(noDelivery.json().code).toBe("MISSING_DELIVERY_ID");

    const badJson = "{ not-valid-json";
    const badJsonRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signRawBody(badJson, secret),
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-bad-json"
      },
      payload: badJson
    });
    expect(badJsonRes.statusCode).toBe(400);
    expect(badJsonRes.json().code).toBe("INVALID_JSON");
  });

  it("ignores unsupported events/actions safely without calling the event handler", async () => {
    const handler = vi.fn();
    app = await buildApp({
      webhookOptions: { eventHandler: { handle: handler } }
    });

    const pingRaw = JSON.stringify({ zen: "Keep it logically awesome." });
    const pingRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signRawBody(pingRaw, secret),
        "x-github-event": "ping",
        "x-github-delivery": "deliv-ping-1"
      },
      payload: pingRaw
    });
    expect(pingRes.statusCode).toBe(202);
    expect(pingRes.json().accepted).toBe(false);
    expect(pingRes.json().status).toBe("ignored");
    expect(handler).not.toHaveBeenCalled();

    const labeledRaw = JSON.stringify(
      makePullRequestPayload({ action: "labeled" })
    );
    const labeledRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signRawBody(labeledRaw, secret),
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-labeled-1"
      },
      payload: labeledRaw
    });
    expect(labeledRes.statusCode).toBe(202);
    expect(labeledRes.json().accepted).toBe(false);
    expect(handler).not.toHaveBeenCalled();
  });

  it("rejects malformed supported payloads (including unsafe repo/owner strings)", async () => {
    app = await buildApp();
    const badPr = JSON.stringify(
      makePullRequestPayload({
        repository: {
          id: 2002,
          name: "..",
          full_name: "../evil",
          owner: { login: ".." }
        }
      })
    );

    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signRawBody(badPr, secret),
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-bad-repo"
      },
      payload: badPr
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("INVALID_PAYLOAD");
  });

  it("accepts supported pull_request, installation, and installation_repositories events with 202 and deduplicates deliveries", async () => {
    const received: NormalizedWebhookEvent[] = [];
    app = await buildApp({
      webhookOptions: {
        eventHandler: {
          handle: (evt) => {
            received.push(evt);
          }
        }
      }
    });

    const prRaw = JSON.stringify(
      makePullRequestPayload({ action: "synchronize" })
    );
    const prSig = signRawBody(prRaw, secret);

    const first = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": prSig,
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-pr-1"
      },
      payload: prRaw
    });
    expect(first.statusCode).toBe(202);
    expect(first.json()).toMatchObject({
      accepted: true,
      status: "accepted",
      event: "pull_request",
      action: "synchronize",
      durableQueue: false
    });
    expect(received).toHaveLength(1);

    // Repeated delivery ID must be deduplicated
    const duplicate = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": prSig,
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-pr-1"
      },
      payload: prRaw
    });
    expect(duplicate.statusCode).toBe(202);
    expect(duplicate.json()).toMatchObject({
      accepted: false,
      status: "duplicate",
      duplicate: true
    });
    expect(received).toHaveLength(1);

    // installation event
    const instRaw = JSON.stringify({
      action: "created",
      installation: {
        id: 1001,
        account: { login: "Chandana-2024", type: "User" }
      },
      repositories: [
        { id: 2002, name: "reviewpilot", full_name: "Chandana-2024/reviewpilot" }
      ]
    });
    const instRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signRawBody(instRaw, secret),
        "x-github-event": "installation",
        "x-github-delivery": "deliv-inst-1"
      },
      payload: instRaw
    });
    expect(instRes.statusCode).toBe(202);
    expect(instRes.json().accepted).toBe(true);

    // installation_repositories event
    const instRepoRaw = JSON.stringify({
      action: "added",
      installation: { id: 1001 },
      repositories_added: [
        { id: 2003, name: "demo", full_name: "Chandana-2024/demo" }
      ]
    });
    const instRepoRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signRawBody(instRepoRaw, secret),
        "x-github-event": "installation_repositories",
        "x-github-delivery": "deliv-inst-repo-1"
      },
      payload: instRepoRaw
    });
    expect(instRepoRes.statusCode).toBe(202);
    expect(instRepoRes.json().accepted).toBe(true);
    expect(received).toHaveLength(3);
  });

  it("rejects oversized webhook payloads with 413 and keeps existing API routes functional", async () => {
    app = await buildApp({
      webhookOptions: { maxBodyBytes: 2048 }
    });

    const oversized = JSON.stringify({
      ...makePullRequestPayload(),
      padding: "x".repeat(4096)
    });

    const bigRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signRawBody(oversized, secret),
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-big-1"
      },
      payload: oversized
    });
    expect(bigRes.statusCode).toBe(413);

    // Existing routes still parse standard JSON properly
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: "ok" });

    const singleReview = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: { filename: "src/a.js", code: "eval(x);" }
    });
    expect(singleReview.statusCode).toBe(200);
    expect(singleReview.json().findings.length).toBeGreaterThan(0);
  });

  it("bounds in-memory delivery deduplication by capacity and TTL", () => {
    let nowMs = 1_000_000;
    const store = createInMemoryDeliveryStore({
      maxEntries: 2,
      ttlMs: 5000,
      now: () => nowMs
    });

    expect(store.markAndCheckDuplicate("d1")).toBe(false);
    expect(store.markAndCheckDuplicate("d1")).toBe(true);
    expect(store.markAndCheckDuplicate("d2")).toBe(false);
    expect(store.size()).toBe(2);

    // Adding d3 evicts oldest (d1)
    expect(store.markAndCheckDuplicate("d3")).toBe(false);
    expect(store.size()).toBe(2);
    expect(store.markAndCheckDuplicate("d1")).toBe(false);

    // Advancing past TTL expires entries
    nowMs += 6000;
    expect(store.size()).toBe(0);
  });

  it("accepts and normalizes pull_request review_requested webhook events", async () => {
    const handler = vi.fn().mockResolvedValue({
      queued: true,
      persisted: true,
      jobId: "pr-review__inst-1001"
    });
    app = await buildApp({
      webhookOptions: { eventHandler: { handle: handler } }
    });

    const body = JSON.stringify(
      makePullRequestPayload({
        action: "review_requested",
        requested_reviewer: { id: 99, login: "reviewer-bot" }
      })
    );

    const res = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": signRawBody(body, secret),
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-review-requested-1"
      },
      payload: body
    });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({
      accepted: true,
      status: "accepted",
      event: "pull_request",
      action: "review_requested"
    });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]![0]).toMatchObject({
      event: "pull_request",
      action: "review_requested",
      deliveryId: "deliv-review-requested-1"
    });
  });

  it("accepts all supported installation, installation_repositories, and pull_request lifecycle actions", async () => {
    const received: NormalizedWebhookEvent[] = [];
    app = await buildApp({
      webhookOptions: {
        eventHandler: {
          handle: (evt) => {
            received.push(evt);
          }
        }
      }
    });

    const cases: Array<{
      event: string;
      deliveryId: string;
      payload: Record<string, unknown>;
    }> = [
      ...(["reopened", "ready_for_review", "closed"] as const).map(
        (action) => ({
          event: "pull_request",
          deliveryId: `deliv-pr-${action}`,
          payload: makePullRequestPayload({ action })
        })
      ),
      ...(["deleted", "suspend", "unsuspend", "new_permissions_accepted"] as const).map(
        (action) => ({
          event: "installation",
          deliveryId: `deliv-inst-${action}`,
          payload: {
            action,
            installation: {
              id: 1001,
              account: { login: "Chandana-2024", type: "User" }
            }
          }
        })
      ),
      {
        event: "installation_repositories",
        deliveryId: "deliv-inst-repo-removed",
        payload: {
          action: "removed",
          installation: { id: 1001 },
          repositories_removed: [
            { id: 2003, name: "demo", full_name: "Chandana-2024/demo" }
          ]
        }
      }
    ];

    for (const c of cases) {
      const raw = JSON.stringify(c.payload);
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": signRawBody(raw, secret),
          "x-github-event": c.event,
          "x-github-delivery": c.deliveryId
        },
        payload: raw
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({
        accepted: true,
        status: "accepted",
        event: c.event,
        deliveryId: c.deliveryId
      });
    }

    expect(received).toHaveLength(cases.length);
  });
});
