import { createAppAuth } from "@octokit/auth-app";
import {
  GitHubAppConfigSchema,
  redactGitHubSecrets,
  type GitHubAppConfig,
  type InstallationToken,
  type InstallationTokenMetadata
} from "./github-types.js";

const PEM_KEY_PATTERN =
  /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----[\r\n]+[\s\S]+?[\r\n]+-----END (?:RSA |EC )?PRIVATE KEY-----/;

export interface AuthStrategyLike {
  (options: {
    type: "app" | "installation";
    installationId?: number;
  }): Promise<{
    token: string;
    expiresAt?: string;
    permissions?: Record<string, string>;
  }>;
}

export type AppAuthFactory = (options: {
  appId: number;
  privateKey: string;
  clientId?: string;
  clientSecret?: string;
}) => AuthStrategyLike;

export interface GitHubAppAuthOptions {
  /** Refresh cached installation tokens this many ms before expiration (default: 60s). */
  refreshBufferMs?: number | undefined;
  /** Clock provider for deterministic testing. */
  now?: (() => number) | undefined;
  /** Optional custom auth factory (defaults to @octokit/auth-app createAppAuth). */
  authFactory?: AppAuthFactory | undefined;
}

export interface GitHubAppAuth {
  readonly config: Readonly<Omit<GitHubAppConfig, "privateKey" | "webhookSecret" | "clientSecret">>;
  getAppJwt(): Promise<string>;
  getInstallationToken(installationId: number): Promise<InstallationToken>;
  invalidateInstallationToken(installationId: number): void;
  clearTokenCache(): void;
  getCacheSnapshot(): InstallationTokenMetadata[];
}

/**
 * Normalize a PEM private key supplied via environment variables.
 * Supports literal `\n` escapes, CRLF normalization, and base64-encoded PEMs.
 * Never logs or echoes raw key contents on failure.
 */
export function normalizePrivateKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new Error("GITHUB_PRIVATE_KEY must not be empty.");
  }

  let candidate = trimmed.replace(/\\n/g, "\n").replace(/\r\n/g, "\n");

  if (!candidate.includes("-----BEGIN ")) {
    // Allow base64-encoded PEM strings for container/CI environments.
    try {
      const decoded = Buffer.from(trimmed, "base64")
        .toString("utf8")
        .replace(/\r\n/g, "\n")
        .trim();
      if (decoded.includes("-----BEGIN ")) {
        candidate = decoded;
      }
    } catch {
      // Fall through to PEM validation error below without leaking content.
    }
  }

  if (!PEM_KEY_PATTERN.test(candidate)) {
    throw new Error(
      "GITHUB_PRIVATE_KEY is not a valid PEM-formatted private key."
    );
  }

  return candidate;
}

/**
 * Validate and load GitHub App configuration from environment variables using Zod.
 */
export function loadGitHubAppConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): GitHubAppConfig {
  const parsed = GitHubAppConfigSchema.safeParse({
    appId: env.GITHUB_APP_ID,
    privateKey: env.GITHUB_PRIVATE_KEY,
    ...(env.GITHUB_WEBHOOK_SECRET?.trim()
      ? { webhookSecret: env.GITHUB_WEBHOOK_SECRET }
      : {}),
    ...(env.GITHUB_CLIENT_ID?.trim()
      ? { clientId: env.GITHUB_CLIENT_ID }
      : {}),
    ...(env.GITHUB_CLIENT_SECRET?.trim()
      ? { clientSecret: env.GITHUB_CLIENT_SECRET }
      : {}),
    ...(env.GITHUB_API_URL?.trim() ? { apiUrl: env.GITHUB_API_URL } : {})
  });

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(
      `Invalid GitHub App configuration: ${redactGitHubSecrets(issues)}`
    );
  }

  return {
    ...parsed.data,
    privateKey: normalizePrivateKey(parsed.data.privateKey)
  };
}

/**
 * Create a GitHub App authenticator with expiration-aware installation token caching
 * and concurrent request deduplication.
 */
export function createGitHubAppAuth(
  rawConfig: GitHubAppConfig,
  options?: GitHubAppAuthOptions
): GitHubAppAuth {
  const validated = GitHubAppConfigSchema.parse(rawConfig);
  const normalizedPrivateKey = normalizePrivateKey(validated.privateKey);
  const refreshBufferMs = Math.max(0, options?.refreshBufferMs ?? 60_000);
  const now = options?.now ?? (() => Date.now());

  const factory: AppAuthFactory =
    options?.authFactory ??
    ((opts) =>
      createAppAuth(opts) as unknown as AuthStrategyLike);

  const auth = factory({
    appId: validated.appId,
    privateKey: normalizedPrivateKey,
    ...(validated.clientId ? { clientId: validated.clientId } : {}),
    ...(validated.clientSecret ? { clientSecret: validated.clientSecret } : {})
  });

  const tokenCache = new Map<number, InstallationToken>();
  const inFlight = new Map<number, Promise<InstallationToken>>();

  return {
    config: {
      appId: validated.appId,
      ...(validated.clientId ? { clientId: validated.clientId } : {}),
      ...(validated.apiUrl ? { apiUrl: validated.apiUrl } : {})
    },

    async getAppJwt(): Promise<string> {
      try {
        const result = await auth({ type: "app" });
        return result.token;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Failed to generate GitHub App JWT: ${redactGitHubSecrets(msg)}`
        );
      }
    },

    async getInstallationToken(
      installationId: number
    ): Promise<InstallationToken> {
      if (!Number.isInteger(installationId) || installationId <= 0) {
        throw new Error(
          "installationId must be a positive integer."
        );
      }

      const currentMs = now();
      const cached = tokenCache.get(installationId);
      if (cached && cached.expiresAtMs - refreshBufferMs > currentMs) {
        return cached;
      }

      const pending = inFlight.get(installationId);
      if (pending) {
        return pending;
      }

      const promise = (async () => {
        try {
          const authResult = await auth({
            type: "installation",
            installationId
          });

          const expiresAt =
            authResult.expiresAt ??
            new Date(now() + 60 * 60 * 1000).toISOString();
          const parsedExpiresMs = Date.parse(expiresAt);
          const expiresAtMs = Number.isFinite(parsedExpiresMs)
            ? parsedExpiresMs
            : now() + 60 * 60 * 1000;

          const entry: InstallationToken = {
            token: authResult.token,
            installationId,
            expiresAt,
            expiresAtMs,
            ...(authResult.permissions
              ? { permissions: authResult.permissions }
              : {})
          };

          tokenCache.set(installationId, entry);
          return entry;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          throw new Error(
            `Failed to generate GitHub installation token for installation ${installationId}: ${redactGitHubSecrets(msg)}`
          );
        } finally {
          inFlight.delete(installationId);
        }
      })();

      inFlight.set(installationId, promise);
      return promise;
    },

    invalidateInstallationToken(installationId: number): void {
      tokenCache.delete(installationId);
    },

    clearTokenCache(): void {
      tokenCache.clear();
    },

    getCacheSnapshot(): InstallationTokenMetadata[] {
      const currentMs = now();
      return [...tokenCache.values()].map((entry) => ({
        installationId: entry.installationId,
        expiresAt: entry.expiresAt,
        isExpired: entry.expiresAtMs - refreshBufferMs <= currentMs
      }));
    }
  };
}
