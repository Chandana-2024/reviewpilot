import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createGitHubAppAuth,
  loadGitHubAppConfigFromEnv,
  normalizePrivateKey,
  redactGitHubSecrets
} from "../github/index.js";

// Generate an ephemeral RSA key pair solely for in-memory unit testing (never committed or reused).
const { privateKey: TEST_PEM_KEY } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" }
});

describe("GitHub App authentication and token caching", () => {
  it("normalizes escaped newline and base64 PEM keys without exposing keys on error", () => {
    const escaped = TEST_PEM_KEY.replace(/\n/g, "\\n");
    expect(normalizePrivateKey(escaped)).toContain("-----BEGIN PRIVATE KEY-----");

    const base64 = Buffer.from(TEST_PEM_KEY, "utf8").toString("base64");
    expect(normalizePrivateKey(base64)).toContain("-----BEGIN PRIVATE KEY-----");

    const secretJunk = "super-secret-non-pem-material-12345";
    let thrownMessage = "";
    try {
      normalizePrivateKey(secretJunk);
    } catch (err) {
      thrownMessage = err instanceof Error ? err.message : String(err);
    }
    expect(thrownMessage).toContain("not a valid PEM");
    expect(thrownMessage).not.toContain(secretJunk);
  });

  it("validates environment configuration with Zod", () => {
    expect(() =>
      loadGitHubAppConfigFromEnv({
        GITHUB_APP_ID: "not-a-number",
        GITHUB_PRIVATE_KEY: TEST_PEM_KEY
      } as unknown as NodeJS.ProcessEnv)
    ).toThrow(/Invalid GitHub App configuration/);

    const loaded = loadGitHubAppConfigFromEnv({
      GITHUB_APP_ID: "12345",
      GITHUB_PRIVATE_KEY: TEST_PEM_KEY.replace(/\n/g, "\\n"),
      GITHUB_WEBHOOK_SECRET: "whsec_placeholder"
    } as unknown as NodeJS.ProcessEnv);

    expect(loaded.appId).toBe(12345);
    expect(loaded.webhookSecret).toBe("whsec_placeholder");
  });

  it("caches installation tokens and refreshes proactively before expiration", async () => {
    let currentTime = Date.parse("2026-12-07T00:00:00.000Z");
    let tokenCounter = 0;

    const mockAuth = vi.fn(async (opts: { type: string; installationId?: number }) => {
      if (opts.type === "app") {
        return { token: "jwt.header.sig" };
      }
      tokenCounter += 1;
      return {
        token: `ghs_test_token_${tokenCounter}`,
        expiresAt: new Date(currentTime + 10 * 60 * 1000).toISOString(),
        permissions: { pull_requests: "write", checks: "write" }
      };
    });

    const appAuth = createGitHubAppAuth(
      {
        appId: 99,
        privateKey: TEST_PEM_KEY
      },
      {
        refreshBufferMs: 60_000,
        now: () => currentTime,
        authFactory: () => mockAuth
      }
    );

    const jwt = await appAuth.getAppJwt();
    expect(jwt).toBe("jwt.header.sig");

    // First call hits auth strategy
    const first = await appAuth.getInstallationToken(777);
    expect(first.token).toBe("ghs_test_token_1");
    expect(mockAuth).toHaveBeenCalledTimes(2); // 1 app + 1 installation

    // Concurrent calls reuse in-flight/cached token
    currentTime += 5 * 60 * 1000;
    const [second, third] = await Promise.all([
      appAuth.getInstallationToken(777),
      appAuth.getInstallationToken(777)
    ]);
    expect(second.token).toBe("ghs_test_token_1");
    expect(third.token).toBe("ghs_test_token_1");
    expect(mockAuth).toHaveBeenCalledTimes(2);

    // Snapshot never leaks the raw token
    const snapshot = appAuth.getCacheSnapshot();
    expect(snapshot).toEqual([
      {
        installationId: 777,
        expiresAt: first.expiresAt,
        isExpired: false
      }
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("ghs_test_token_1");

    // Advance inside refreshBufferMs (9m15s elapsed out of 10m TTL -> 45s left < 60s buffer)
    currentTime += 4 * 60 * 1000 + 15 * 1000;
    const refreshed = await appAuth.getInstallationToken(777);
    expect(refreshed.token).toBe("ghs_test_token_2");
    expect(mockAuth).toHaveBeenCalledTimes(3);
  });

  it("redacts GitHub tokens, Bearer headers, and PEM private keys", () => {
    const raw = `Auth failed for Bearer ghs_secret1234567890 with key ${TEST_PEM_KEY}`;
    const safe = redactGitHubSecrets(raw);
    expect(safe).not.toContain("ghs_secret1234567890");
    expect(safe).not.toContain("BEGIN PRIVATE KEY");
    expect(safe).toContain("[REDACTED");
  });
});
