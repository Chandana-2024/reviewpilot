import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createHmac } from "node:crypto";
import { buildApp } from "../app.js";
import {
  DASHBOARD_CSRF_COOKIE,
  DASHBOARD_SESSION_COOKIE,
  hashDashboardSessionToken,
  type DashboardSessionRecord,
  type DashboardSessionRepository
} from "../auth/dashboard-session.js";
import {
  resolveApiSecurityConfig,
  resolveRuntimeMode
} from "../auth/security-config.js";

function createInMemorySessionRepo() {
  const records: DashboardSessionRecord[] = [];
  const repository: DashboardSessionRepository = {
    async create(record) {
      records.push(record);
    },
    async findByTokenHash(tokenHash) {
      return records.find((r) => r.sessionTokenHash === tokenHash) ?? null;
    },
    async deleteByTokenHash(tokenHash) {
      const idx = records.findIndex((r) => r.sessionTokenHash === tokenHash);
      if (idx >= 0) records.splice(idx, 1);
    }
  };
  return { repository, records };
}

const VALID_PROD_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://user:pass@db.example.com:5432/reviewpilot",
  GITHUB_CLIENT_ID: "prod-client-id",
  GITHUB_CLIENT_SECRET: "prod-client-secret",
  GITHUB_OAUTH_CALLBACK_URL:
    "https://reviewpilot.example.com/api/auth/github/callback",
  WEB_ORIGIN: "https://reviewpilot.example.com",
  GITHUB_WEBHOOK_SECRET: "prod-webhook-secret"
};

describe("API production authentication & security configuration", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("treats missing/blank NODE_ENV as production (fail-closed) and rejects malformed NODE_ENV values", () => {
    expect(resolveRuntimeMode({})).toBe("production");
    expect(resolveRuntimeMode({ NODE_ENV: "" })).toBe("production");
    expect(resolveRuntimeMode({ NODE_ENV: "   " })).toBe("production");
    expect(resolveRuntimeMode({ NODE_ENV: "production" })).toBe("production");
    expect(resolveRuntimeMode({ NODE_ENV: "development" })).toBe("development");
    expect(resolveRuntimeMode({ NODE_ENV: "test" })).toBe("test");

    for (const invalid of [
      "PRODUCTION",
      "prod",
      "staging",
      "dev",
      "local",
      " production "
    ]) {
      expect(() => resolveRuntimeMode({ NODE_ENV: invalid })).toThrow(
        /Invalid NODE_ENV/i
      );
    }
  });

  it("rejects production startup when auth is disabled, session storage is missing, or security vars are missing/insecure", () => {
    expect(() =>
      resolveApiSecurityConfig({
        ...VALID_PROD_ENV,
        REVIEW_AUTH_REQUIRED: "false"
      })
    ).toThrow(/cannot be disabled/i);

    expect(() =>
      resolveApiSecurityConfig({
        ...VALID_PROD_ENV,
        REVIEW_AUTH_REQUIRED: "maybe"
      })
    ).toThrow(/Invalid REVIEW_AUTH_REQUIRED/i);

    // Missing NODE_ENV must still enforce full production requirements
    expect(() => resolveApiSecurityConfig({})).toThrow(
      /Production API startup failed/i
    );

    // Missing DATABASE_URL without injected sessionRepository
    expect(() =>
      resolveApiSecurityConfig({
        ...VALID_PROD_ENV,
        DATABASE_URL: ""
      })
    ).toThrow(/Session storage is required/i);

    // Malformed DATABASE_URL must not leak password
    expect(() =>
      resolveApiSecurityConfig({
        ...VALID_PROD_ENV,
        DATABASE_URL: "mysql://admin:supersecret@db.example.com/app"
      })
    ).toThrow(/Invalid database configuration/i);

    try {
      resolveApiSecurityConfig({
        ...VALID_PROD_ENV,
        DATABASE_URL: "mysql://admin:supersecret@db.example.com/app"
      });
    } catch (err) {
      expect((err as Error).message).not.toContain("supersecret");
    }

    // Missing OAuth config
    expect(() =>
      resolveApiSecurityConfig({
        ...VALID_PROD_ENV,
        GITHUB_CLIENT_ID: "",
        GITHUB_CLIENT_SECRET: "  "
      })
    ).toThrow(/GITHUB_CLIENT_ID.*GITHUB_CLIENT_SECRET/i);

    // Non-HTTPS callback URL in production
    expect(() =>
      resolveApiSecurityConfig({
        ...VALID_PROD_ENV,
        GITHUB_OAUTH_CALLBACK_URL:
          "http://reviewpilot.example.com/api/auth/github/callback"
      })
    ).toThrow(/GITHUB_OAUTH_CALLBACK_URL must use HTTPS/i);

    // Missing, HTTP, or wildcard WEB_ORIGIN in production
    expect(() =>
      resolveApiSecurityConfig({
        ...VALID_PROD_ENV,
        WEB_ORIGIN: ""
      })
    ).toThrow(/WEB_ORIGIN is required/i);

    expect(() =>
      resolveApiSecurityConfig({
        ...VALID_PROD_ENV,
        WEB_ORIGIN: "*"
      })
    ).toThrow(/wildcard/i);

    expect(() =>
      resolveApiSecurityConfig({
        ...VALID_PROD_ENV,
        WEB_ORIGIN: "http://localhost:8080"
      })
    ).toThrow(/WEB_ORIGIN must use HTTPS/i);

    // Blank webhook secret when explicitly set
    expect(() =>
      resolveApiSecurityConfig({
        ...VALID_PROD_ENV,
        GITHUB_WEBHOOK_SECRET: "   "
      })
    ).toThrow(/GITHUB_WEBHOOK_SECRET/i);
  });

  it("refuses to start buildApp in production or with unset NODE_ENV when security requirements are missing", async () => {
    await expect(
      buildApp({
        env: { NODE_ENV: "production" }
      })
    ).rejects.toThrow(/Production API startup failed/i);

    await expect(
      buildApp({
        env: {}
      })
    ).rejects.toThrow(/Production API startup failed/i);

    await expect(
      buildApp({
        env: { NODE_ENV: "PRODUCTION" }
      })
    ).rejects.toThrow(/Invalid NODE_ENV/i);
  });

  it("enforces session + CSRF auth on manual review routes in production while preserving /health and GitHub webhook auth", async () => {
    const { repository } = createInMemorySessionRepo();
    const sessionToken = "s".repeat(43);
    const csrfToken = "c".repeat(32);
    await repository.create({
      sessionTokenHash: hashDashboardSessionToken(sessionToken),
      githubUserId: "42",
      githubLogin: "octocat",
      installationIds: [101],
      expiresAt: new Date(Date.now() + 60_000)
    });

    const prodEnvWithoutDb: NodeJS.ProcessEnv = {
      ...VALID_PROD_ENV,
      DATABASE_URL: ""
    };
    app = await buildApp({
      env: prodEnvWithoutDb,
      dashboardSessionRepository: repository,
      webhookOptions: { webhookSecret: "prod-webhook-secret" }
    });

    // Unauthenticated requests to manual review routes (including query / trailing slash) return 401
    for (const url of [
      "/api/review",
      "/api/review?foo=1",
      "/api/review/diff",
      "/api/review/diff?bar=1"
    ]) {
      const res = await app.inject({
        method: "POST",
        url,
        payload: { filename: "src/a.ts", code: "eval(x);" }
      });
      expect(res.statusCode).toBe(401);
    }

    // Authenticated without CSRF header returns 403
    const noCsrf = await app.inject({
      method: "POST",
      url: "/api/review",
      headers: {
        cookie: `${DASHBOARD_SESSION_COOKIE}=${sessionToken}; ${DASHBOARD_CSRF_COOKIE}=${csrfToken}`
      },
      payload: { filename: "src/a.ts", code: "eval(x);" }
    });
    expect(noCsrf.statusCode).toBe(403);

    // Authenticated with matching CSRF token succeeds
    const okReview = await app.inject({
      method: "POST",
      url: "/api/review",
      headers: {
        cookie: `${DASHBOARD_SESSION_COOKIE}=${sessionToken}; ${DASHBOARD_CSRF_COOKIE}=${csrfToken}`,
        "x-csrf-token": csrfToken
      },
      payload: { filename: "src/a.ts", code: "eval(x);" }
    });
    expect(okReview.statusCode).toBe(200);

    // /health remains accessible
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);

    // GitHub webhook uses HMAC signature auth (not blocked by session auth)
    const rawWebhook = JSON.stringify({ action: "opened" });
    const badSig = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": "sha256=deadbeef",
        "x-github-event": "ping",
        "x-github-delivery": "sec-cfg-test-1"
      },
      payload: rawWebhook
    });
    expect(badSig.statusCode).toBe(401);

    const goodSig =
      "sha256=" +
      createHmac("sha256", "prod-webhook-secret")
        .update(rawWebhook)
        .digest("hex");
    const okWebhook = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": goodSig,
        "x-github-event": "ping",
        "x-github-delivery": "sec-cfg-test-2"
      },
      payload: rawWebhook
    });
    expect(okWebhook.statusCode).toBe(202);
  });

  it("preserves convenient local development mode and supports opting into auth locally via REVIEW_AUTH_REQUIRED=true", async () => {
    const devCfg = resolveApiSecurityConfig({ NODE_ENV: "development" });
    expect(devCfg).toEqual({
      mode: "development",
      isProduction: false,
      requireManualReviewAuth: false,
      secureCookies: false,
      corsOrigin: "http://localhost:5173"
    });

    // Local dev allows unauthenticated manual review by default
    app = await buildApp({ env: { NODE_ENV: "development" } });
    const devRes = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: { filename: "src/a.ts", code: "eval(x);" }
    });
    expect(devRes.statusCode).toBe(200);
    await app.close();

    // Opting into auth in dev without session store fails fast
    expect(() =>
      resolveApiSecurityConfig({
        NODE_ENV: "development",
        REVIEW_AUTH_REQUIRED: "true"
      })
    ).toThrow(/session storage is missing/i);

    // Opting into auth in dev with session store enforces 401
    const { repository } = createInMemorySessionRepo();
    app = await buildApp({
      env: { NODE_ENV: "development", REVIEW_AUTH_REQUIRED: "true" },
      dashboardSessionRepository: repository
    });
    const protectedRes = await app.inject({
      method: "POST",
      url: "/api/review",
      payload: { filename: "src/a.ts", code: "eval(x);" }
    });
    expect(protectedRes.statusCode).toBe(401);
  });

  it("reports readiness on /ready without leaking dependency credentials", async () => {
    const okPersistence = {
      verifyReady: async () => undefined
    };
    const okQueue = {
      verifyReady: async () => undefined,
      getQueueCounts: async () => ({
        review: { waiting: 1, active: 0, completed: 4, failed: 0, delayed: 0 },
        lifecycle: { waiting: 0, active: 0, completed: 1, failed: 0, delayed: 0 }
      })
    };
    app = await buildApp({
      env: { NODE_ENV: "test" },
      persistence: okPersistence as never,
      queueManager: okQueue as never
    });
    const okRes = await app.inject({ method: "GET", url: "/ready" });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json()).toEqual({
      status: "ready",
      checks: { database: "ok", redis: "ok" },
      queues: {
        review: { waiting: 1, active: 0, completed: 4, failed: 0, delayed: 0 },
        lifecycle: { waiting: 0, active: 0, completed: 1, failed: 0, delayed: 0 }
      }
    });
    await app.close();

    const failingPersistence = {
      verifyReady: async () => {
        throw new Error("postgresql://admin:supersecret@db:5432/prod refused");
      }
    };
    app = await buildApp({
      env: { NODE_ENV: "test" },
      persistence: failingPersistence as never,
      queueManager: okQueue as never
    });
    const failRes = await app.inject({ method: "GET", url: "/ready" });
    expect(failRes.statusCode).toBe(503);
    expect(failRes.json()).toEqual({
      status: "not_ready",
      checks: { database: "error", redis: "ok" },
      queues: {
        review: { waiting: 1, active: 0, completed: 4, failed: 0, delayed: 0 },
        lifecycle: { waiting: 0, active: 0, completed: 1, failed: 0, delayed: 0 }
      }
    });
    expect(failRes.body).not.toContain("supersecret");
  });
});
