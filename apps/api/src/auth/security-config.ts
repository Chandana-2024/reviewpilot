import { loadDatabaseConfigFromEnv } from "../db/db-config.js";

export type ApiRuntimeMode = "development" | "test" | "production";

export interface ApiSecurityConfig {
  mode: ApiRuntimeMode;
  isProduction: boolean;
  requireManualReviewAuth: boolean;
  secureCookies: boolean;
  corsOrigin: string;
}

export interface ResolveApiSecurityConfigOptions {
  hasSessionRepository?: boolean | undefined;
}

const DEFAULT_DEV_CORS_ORIGIN = "http://localhost:5173";

/**
 * Strictly resolve runtime mode from NODE_ENV (fail-closed).
 * - Unset / blank NODE_ENV defaults to "production" so missing env vars never disable security.
 * - Unrecognized, miscased, or padded values throw a configuration error.
 */
export function resolveRuntimeMode(
  env: NodeJS.ProcessEnv = process.env
): ApiRuntimeMode {
  const raw = env.NODE_ENV;
  if (raw === undefined || raw.trim() === "") {
    return "production";
  }
  if (raw === "development" || raw === "test" || raw === "production") {
    return raw;
  }
  throw new Error(
    `Invalid NODE_ENV configuration: expected "production", "development", or "test".`
  );
}

function parseOptionalEnvBoolean(
  env: NodeJS.ProcessEnv,
  name: string
): boolean | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new Error(
    `Invalid ${name} configuration: expected "true" or "false".`
  );
}

function validateOriginUrl(
  raw: string,
  name: string,
  options: { requireHttps: boolean }
): { origin?: string; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { error: `${name} is required.` };
  }
  if (trimmed === "*") {
    return { error: `${name} must not be wildcard "*" in production.` };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: `${name} must be a valid URL.` };
  }
  if (parsed.username || parsed.password) {
    return { error: `${name} must not contain URL credentials.` };
  }
  if (options.requireHttps) {
    if (parsed.protocol !== "https:") {
      return { error: `${name} must use HTTPS in production.` };
    }
  } else if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { error: `${name} must use http:// or https://.` };
  }
  return { origin: parsed.origin };
}

/**
 * Validate required API session, OAuth, CORS, and manual-review authentication settings at startup.
 * Production (including missing/blank NODE_ENV) fails closed if any security requirement is missing or unsafe.
 */
export function resolveApiSecurityConfig(
  env: NodeJS.ProcessEnv = process.env,
  options?: ResolveApiSecurityConfigOptions
): ApiSecurityConfig {
  const mode = resolveRuntimeMode(env);
  const isProduction = mode === "production";
  const explicitAuthRequired = parseOptionalEnvBoolean(
    env,
    "REVIEW_AUTH_REQUIRED"
  );

  if (isProduction) {
    if (explicitAuthRequired === false) {
      throw new Error(
        "Invalid production security configuration: REVIEW_AUTH_REQUIRED cannot be disabled (false) in production."
      );
    }

    const issues: string[] = [];

    let hasValidDatabaseUrl = false;
    try {
      hasValidDatabaseUrl = Boolean(loadDatabaseConfigFromEnv(env));
    } catch (error) {
      issues.push(
        error instanceof Error
          ? error.message
          : "DATABASE_URL is invalid."
      );
    }
    if (!options?.hasSessionRepository && !hasValidDatabaseUrl) {
      issues.push(
        "Session storage is required in production (set DATABASE_URL or provide dashboardSessionRepository)."
      );
    }

    const clientId = env.GITHUB_CLIENT_ID?.trim();
    if (!clientId) {
      issues.push("GITHUB_CLIENT_ID is required in production.");
    }
    const clientSecret = env.GITHUB_CLIENT_SECRET?.trim();
    if (!clientSecret) {
      issues.push("GITHUB_CLIENT_SECRET is required in production.");
    }

    const rawCallback = env.GITHUB_OAUTH_CALLBACK_URL?.trim();
    if (!rawCallback) {
      issues.push("GITHUB_OAUTH_CALLBACK_URL is required in production.");
    } else {
      const cb = validateOriginUrl(rawCallback, "GITHUB_OAUTH_CALLBACK_URL", {
        requireHttps: true
      });
      if (cb.error) {
        issues.push(cb.error);
      }
    }

    let corsOrigin = "";
    const rawWebOrigin = env.WEB_ORIGIN?.trim();
    if (!rawWebOrigin) {
      issues.push(
        "WEB_ORIGIN is required in production (refusing to inherit localhost default)."
      );
    } else {
      const originCheck = validateOriginUrl(rawWebOrigin, "WEB_ORIGIN", {
        requireHttps: true
      });
      if (originCheck.error || !originCheck.origin) {
        issues.push(originCheck.error ?? "WEB_ORIGIN is invalid.");
      } else {
        corsOrigin = originCheck.origin;
      }
    }

    if (
      env.GITHUB_WEBHOOK_SECRET !== undefined &&
      env.GITHUB_WEBHOOK_SECRET.trim() === ""
    ) {
      issues.push("GITHUB_WEBHOOK_SECRET must not be blank when configured.");
    }

    if (issues.length > 0) {
      throw new Error(
        `Production API startup failed due to invalid security configuration: ${issues.join("; ")}`
      );
    }

    return {
      mode,
      isProduction: true,
      requireManualReviewAuth: true,
      secureCookies: true,
      corsOrigin
    };
  }

  // Development or test mode: preserve convenient local workflow unless REVIEW_AUTH_REQUIRED=true.
  const requireManualReviewAuth = explicitAuthRequired === true;
  if (requireManualReviewAuth) {
    const dbConfig = loadDatabaseConfigFromEnv(env);
    if (!options?.hasSessionRepository && !dbConfig) {
      throw new Error(
        "Manual review authentication is enabled (REVIEW_AUTH_REQUIRED=true), but session storage is missing. Configure DATABASE_URL or provide dashboardSessionRepository."
      );
    }
  }

  const rawWebOrigin = env.WEB_ORIGIN?.trim();
  let corsOrigin = DEFAULT_DEV_CORS_ORIGIN;
  if (rawWebOrigin) {
    const originCheck = validateOriginUrl(rawWebOrigin, "WEB_ORIGIN", {
      requireHttps: false
    });
    if (originCheck.error || !originCheck.origin) {
      throw new Error(
        `Invalid WEB_ORIGIN configuration: ${originCheck.error ?? "WEB_ORIGIN is invalid."}`
      );
    }
    corsOrigin = originCheck.origin;
  }

  return {
    mode,
    isProduction: false,
    requireManualReviewAuth,
    secureCookies: false,
    corsOrigin
  };
}
