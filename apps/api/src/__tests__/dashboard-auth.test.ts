import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import {
  DASHBOARD_CSRF_COOKIE,
  DASHBOARD_SESSION_COOKIE,
  hashDashboardSessionToken,
  type DashboardSessionRecord,
  type DashboardSessionRepository
} from "../auth/dashboard-session.js";
import { registerDashboardAuthRoutes } from "../auth/dashboard-auth.js";

function createSessionRepository() {
  const records: DashboardSessionRecord[] = [];
  const repository: DashboardSessionRepository = {
    async create(record) {
      records.push(record);
    },
    async findByTokenHash(tokenHash) {
      return records.find((record) => record.sessionTokenHash === tokenHash) ?? null;
    },
    async deleteByTokenHash(tokenHash) {
      const index = records.findIndex(
        (record) => record.sessionTokenHash === tokenHash
      );
      if (index >= 0) records.splice(index, 1);
    }
  };
  return { repository, records };
}

function cookieValue(cookies: string | string[] | undefined, name: string): string {
  const values = Array.isArray(cookies) ? cookies : cookies ? [cookies] : [];
  const cookie = values.find((value) => value.startsWith(`${name}=`));
  if (!cookie) throw new Error(`Missing ${name} cookie.`);
  return decodeURIComponent(cookie.split(";", 1)[0]!.slice(name.length + 1));
}

const oauthEnv = {
  NODE_ENV: "test",
  GITHUB_CLIENT_ID: "client-id",
  GITHUB_CLIENT_SECRET: "client-secret",
  GITHUB_OAUTH_CALLBACK_URL:
    "http://localhost:8080/api/auth/github/callback",
  GITHUB_APP_SLUG: "reviewpilot",
  WEB_ORIGIN: "http://localhost:8080"
};

describe("GitHub dashboard authentication", () => {
  it("rejects an OAuth state mismatch before contacting GitHub", async () => {
    const { repository, records } = createSessionRepository();
    const fetcher = vi.fn<typeof fetch>();
    const app = Fastify();
    await registerDashboardAuthRoutes(app, {
      sessionRepository: repository,
      env: oauthEnv,
      fetcher
    });

    const authorization = await app.inject({
      method: "GET",
      url: "/api/auth/github"
    });
    const state = cookieValue(
      authorization.headers["set-cookie"],
      "reviewpilot_oauth_state"
    );
    const response = await app.inject({
      method: "GET",
      url: `/api/auth/github/callback?code=oauth-code&state=${state}-mismatch`,
      headers: { cookie: `reviewpilot_oauth_state=${state}` }
    });

    expect(response.statusCode).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
    expect(records).toHaveLength(0);
    await app.close();
  });

  it("stores only a session-token hash and the user's App installations", async () => {
    const { repository, records } = createSessionRepository();
    const fetcher: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "temporary-token" }), {
          status: 200
        });
      }
      if (url.endsWith("/user")) {
        return new Response(JSON.stringify({ id: 42, login: "octocat" }), {
          status: 200
        });
      }
      return new Response(
        JSON.stringify({ installations: [{ id: 101 }, { id: 202 }] }),
        { status: 200 }
      );
    }) as typeof fetch;
    const app = Fastify();
    await registerDashboardAuthRoutes(app, {
      sessionRepository: repository,
      env: oauthEnv,
      fetcher
    });

    const authorization = await app.inject({
      method: "GET",
      url: "/api/auth/github"
    });
    const state = cookieValue(
      authorization.headers["set-cookie"],
      "reviewpilot_oauth_state"
    );
    const callback = await app.inject({
      method: "GET",
      url: `/api/auth/github/callback?code=oauth-code&state=${state}`,
      headers: { cookie: `reviewpilot_oauth_state=${state}` }
    });
    const sessionToken = cookieValue(
      callback.headers["set-cookie"],
      DASHBOARD_SESSION_COOKIE
    );

    expect(callback.statusCode).toBe(302);
    expect(callback.headers.location).toBe(oauthEnv.WEB_ORIGIN);
    expect(records).toHaveLength(1);
    expect(records[0]?.sessionTokenHash).toBe(
      hashDashboardSessionToken(sessionToken)
    );
    expect(records[0]?.sessionTokenHash).not.toBe(sessionToken);
    expect(records[0]?.installationIds).toEqual([101, 202]);
    expect(records[0]?.githubLogin).toBe("octocat");
    expect(callback.headers["set-cookie"]).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`${DASHBOARD_SESSION_COOKIE}=`),
        expect.stringContaining(`${DASHBOARD_CSRF_COOKIE}=`)
      ])
    );
    await app.close();
  });

  it("requires a matching CSRF token before deleting a dashboard session", async () => {
    const { repository, records } = createSessionRepository();
    const sessionToken = "a".repeat(43);
    const csrfToken = "csrf-token";
    await repository.create({
      sessionTokenHash: hashDashboardSessionToken(sessionToken),
      githubUserId: "42",
      githubLogin: "octocat",
      installationIds: [101],
      expiresAt: new Date(Date.now() + 60_000)
    });
    const app = Fastify();
    await registerDashboardAuthRoutes(app, {
      sessionRepository: repository,
      env: oauthEnv
    });

    const rejected = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: {
        cookie: `${DASHBOARD_SESSION_COOKIE}=${sessionToken}; ${DASHBOARD_CSRF_COOKIE}=${csrfToken}`
      }
    });
    expect(rejected.statusCode).toBe(403);
    expect(records).toHaveLength(1);

    const accepted = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: {
        cookie: `${DASHBOARD_SESSION_COOKIE}=${sessionToken}; ${DASHBOARD_CSRF_COOKIE}=${csrfToken}`,
        "x-csrf-token": csrfToken
      }
    });
    expect(accepted.statusCode).toBe(204);
    expect(records).toHaveLength(0);
    await app.close();
  });
});
