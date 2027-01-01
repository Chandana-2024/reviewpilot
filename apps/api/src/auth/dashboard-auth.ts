import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import {
  clearCookie,
  createDashboardSessionToken,
  createOAuthState,
  DASHBOARD_CSRF_COOKIE,
  DASHBOARD_SESSION_COOKIE,
  DASHBOARD_SESSION_TTL_SECONDS,
  hashDashboardSessionToken,
  readCookie,
  resolveDashboardSession,
  safeEquals,
  serializeCookie,
  type DashboardSessionRepository
} from "./dashboard-session.js";
import { resolveRuntimeMode } from "./security-config.js";

const GitHubUserSchema = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1).max(100)
});
const GitHubInstallationsSchema = z.object({
  installations: z.array(
    z.object({ id: z.number().int().positive() }).passthrough()
  )
});
const OAuthTokenSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional()
});

export interface DashboardAuthOptions {
  sessionRepository: DashboardSessionRepository;
  fetcher?: typeof fetch | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

function secureCookies(env: NodeJS.ProcessEnv): boolean {
  return resolveRuntimeMode(env) === "production";
}

function getOAuthConfig(env: NodeJS.ProcessEnv) {
  const clientId = env.GITHUB_CLIENT_ID?.trim();
  const clientSecret = env.GITHUB_CLIENT_SECRET?.trim();
  const callbackUrl = env.GITHUB_OAUTH_CALLBACK_URL?.trim();
  if (!clientId || !clientSecret || !callbackUrl) return null;

  let parsedCallback: URL;
  try {
    parsedCallback = new URL(callbackUrl);
  } catch {
    throw new Error("GITHUB_OAUTH_CALLBACK_URL must be a valid URL.");
  }
  if (
    resolveRuntimeMode(env) === "production" &&
    parsedCallback.protocol !== "https:"
  ) {
    throw new Error("GitHub OAuth callback URL must use HTTPS in production.");
  }
  return { clientId, clientSecret, callbackUrl, parsedCallback };
}

function appInstallUrl(env: NodeJS.ProcessEnv): string | null {
  const slug = env.GITHUB_APP_SLUG?.trim();
  if (!slug || !/^[a-z0-9-]{1,100}$/i.test(slug)) return null;
  return `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;
}

async function fetchGitHubJson(
  fetcher: typeof fetch,
  url: string,
  accessToken: string
): Promise<unknown> {
  const response = await fetcher(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${accessToken}`,
      "X-GitHub-Api-Version": "2022-11-28"
    },
    signal: AbortSignal.timeout(10_000)
  });
  if (!response.ok) {
    throw new Error(`GitHub API returned HTTP ${response.status}.`);
  }
  return response.json();
}

function appendSetCookies(
  reply: FastifyReply,
  cookies: string[]
): void {
  reply.header("Set-Cookie", cookies);
}

export async function registerDashboardAuthRoutes(
  app: FastifyInstance,
  options: DashboardAuthOptions
): Promise<void> {
  const env = options.env ?? process.env;
  const fetcher = options.fetcher ?? fetch;
  const apiBaseUrl = (env.GITHUB_API_URL?.trim() || "https://api.github.com")
    .replace(/\/+$/, "");
  const secure = secureCookies(env);
  const stateCookie = "reviewpilot_oauth_state";

  app.get("/api/auth/github", async (_request, reply) => {
    const config = getOAuthConfig(env);
    if (!config) {
      return reply.code(503).send({
        error:
          "GitHub OAuth is not configured. Set GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, and GITHUB_OAUTH_CALLBACK_URL."
      });
    }

    const state = createOAuthState();
    const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
    authorizeUrl.searchParams.set("client_id", config.clientId);
    authorizeUrl.searchParams.set("redirect_uri", config.callbackUrl);
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("allow_signup", "false");
    appendSetCookies(reply, [
      serializeCookie(stateCookie, state, {
        maxAge: 5 * 60,
        httpOnly: true,
        secure
      })
    ]);
    return reply.redirect(authorizeUrl.toString());
  });

  app.get<{
    Querystring: { code?: string; state?: string; error?: string };
  }>("/api/auth/github/callback", async (request, reply) => {
    const config = getOAuthConfig(env);
    if (!config) {
      return reply.code(503).send({ error: "GitHub OAuth is not configured." });
    }

    const state = readCookie(request, stateCookie);
    const queryState = request.query.state;
    const code = request.query.code;
    const stateCookies = clearCookie(stateCookie, { httpOnly: true, secure });
    if (
      request.query.error ||
      !state ||
      !queryState ||
      !safeEquals(state, queryState) ||
      !code ||
      code.length > 512
    ) {
      appendSetCookies(reply, [stateCookies]);
      return reply.code(400).send({ error: "GitHub login was not completed." });
    }

    try {
      const tokenResponse = await fetcher(
        "https://github.com/login/oauth/access_token",
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            client_id: config.clientId,
            client_secret: config.clientSecret,
            code,
            redirect_uri: config.callbackUrl,
            state
          }),
          signal: AbortSignal.timeout(10_000)
        }
      );
      if (!tokenResponse.ok) {
        throw new Error(`GitHub OAuth returned HTTP ${tokenResponse.status}.`);
      }
      const tokenData = OAuthTokenSchema.safeParse(await tokenResponse.json());
      if (!tokenData.success) {
        throw new Error("GitHub OAuth did not return a valid access token.");
      }
      const accessToken = tokenData.data.access_token;

      const userData = GitHubUserSchema.parse(
        await fetchGitHubJson(fetcher, `${apiBaseUrl}/user`, accessToken)
      );
      const installationIds: number[] = [];
      for (let page = 1; page <= 10; page += 1) {
        const rawInstallations = await fetchGitHubJson(
          fetcher,
          `${apiBaseUrl}/user/installations?per_page=100&page=${page}`,
          accessToken
        );
        const parsed = GitHubInstallationsSchema.parse(rawInstallations);
        installationIds.push(...parsed.installations.map(({ id }) => id));
        if (parsed.installations.length < 100) break;
        if (page === 10) {
          throw new Error("GitHub account has too many installations to authorize.");
        }
      }

      const sessionToken = createDashboardSessionToken();
      const csrfToken = randomBytes(32).toString("base64url");
      const expiresAt = new Date(
        Date.now() + DASHBOARD_SESSION_TTL_SECONDS * 1000
      );
      await options.sessionRepository.create({
        sessionTokenHash: hashDashboardSessionToken(sessionToken),
        githubUserId: String(userData.id),
        githubLogin: userData.login,
        installationIds: [...new Set(installationIds)],
        expiresAt
      });

      appendSetCookies(reply, [
        stateCookies,
        serializeCookie(DASHBOARD_SESSION_COOKIE, sessionToken, {
          maxAge: DASHBOARD_SESSION_TTL_SECONDS,
          httpOnly: true,
          secure
        }),
        serializeCookie(DASHBOARD_CSRF_COOKIE, csrfToken, {
          maxAge: DASHBOARD_SESSION_TTL_SECONDS,
          httpOnly: false,
          secure
        })
      ]);
      return reply.redirect(
        env.WEB_ORIGIN?.trim() || config.parsedCallback.origin
      );
    } catch (error) {
      request.log.warn(
        {
          errorName:
            error instanceof Error ? error.name : "UnknownOAuthError"
        },
        "GitHub OAuth callback failed."
      );
      appendSetCookies(reply, [stateCookies]);
      return reply.code(502).send({
        error: "GitHub login could not be completed. Please try again."
      });
    }
  });

  app.get("/api/auth/me", async (request, reply) => {
    const session = await resolveDashboardSession(
      request,
      options.sessionRepository
    );
    if (!session) {
      return reply.code(401).send({ authenticated: false });
    }
    return {
      authenticated: true,
      user: {
        id: session.githubUserId,
        login: session.githubLogin,
        installationCount: session.installationIds.length,
        installUrl: appInstallUrl(env)
      }
    };
  });

  app.post("/api/auth/logout", async (request, reply) => {
    const csrfCookie = readCookie(request, DASHBOARD_CSRF_COOKIE);
    const csrfHeader = request.headers["x-csrf-token"];
    if (
      !csrfCookie ||
      typeof csrfHeader !== "string" ||
      !safeEquals(csrfCookie, csrfHeader)
    ) {
      return reply.code(403).send({ error: "Invalid CSRF token." });
    }

    const sessionToken = readCookie(request, DASHBOARD_SESSION_COOKIE);
    if (sessionToken && /^[A-Za-z0-9_-]{40,}$/.test(sessionToken)) {
      await options.sessionRepository.deleteByTokenHash(
        hashDashboardSessionToken(sessionToken)
      );
    }
    appendSetCookies(reply, [
      clearCookie(DASHBOARD_SESSION_COOKIE, { httpOnly: true, secure }),
      clearCookie(DASHBOARD_CSRF_COOKIE, { httpOnly: false, secure })
    ]);
    return reply.code(204).send();
  });
}
