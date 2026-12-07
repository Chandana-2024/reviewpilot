import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createGitHubAppAuth,
  createGitHubClientFactory,
  GitHubApiError,
  type OctokitLike
} from "../github/index.js";

const { privateKey: TEST_PEM_KEY } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" }
});

describe("GitHub Octokit client wrapper", () => {
  function setupMockAuth() {
    let tokenSeq = 0;
    return createGitHubAppAuth(
      { appId: 42, privateKey: TEST_PEM_KEY },
      {
        authFactory: () => async (opts) => {
          if (opts.type === "app") return { token: "app.jwt.token" };
          tokenSeq += 1;
          return {
            token: `ghs_mock_${tokenSeq}`,
            expiresAt: new Date(Date.now() + 3600_000).toISOString()
          };
        }
      }
    );
  }

  it("retrieves installation, repository, PR metadata, head SHA, PR diff, and file contents", async () => {
    const mockOctokit: OctokitLike = {
      rest: {
        apps: {
          getInstallation: vi.fn(async () => ({
            data: {
              id: 500,
              account: { login: "Chandana-2024", type: "User" },
              permissions: {
                metadata: "read",
                contents: "read",
                pull_requests: "write",
                checks: "write"
              }
            }
          }))
        },
        repos: {
          get: vi.fn(async () => ({
            data: {
              id: 9001,
              name: "reviewpilot",
              full_name: "Chandana-2024/reviewpilot",
              default_branch: "main",
              private: false,
              owner: { login: "Chandana-2024" }
            }
          })),
          getContent: vi.fn(async () => ({
            data: {
              type: "file",
              encoding: "base64",
              size: 20,
              content: Buffer.from("export const x = 1;", "utf8").toString(
                "base64"
              )
            }
          }))
        },
        pulls: {
          get: vi.fn(async ({ mediaType }) => {
            if (mediaType?.format === "diff") {
              return {
                data: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n"
              };
            }
            return {
              data: {
                id: 3001,
                number: 14,
                title: "Add Stage 3 support",
                state: "open",
                draft: false,
                base: { sha: "aaaa1111", ref: "main" },
                head: { sha: "bbbb2222", ref: "feat/stage3" },
                changed_files: 3,
                additions: 40,
                deletions: 5
              }
            };
          })
        }
      }
    };

    const factory = createGitHubClientFactory(setupMockAuth(), {
      octokitFactory: () => mockOctokit
    });
    const gh = factory.forInstallation(500);

    const inst = await gh.getInstallation();
    expect(inst.accountLogin).toBe("Chandana-2024");
    expect(inst.permissions.pull_requests).toBe("write");

    const repo = await gh.getRepository("Chandana-2024", "reviewpilot");
    expect(repo.id).toBe(9001);
    expect(repo.defaultBranch).toBe("main");

    const pr = await gh.getPullRequest("Chandana-2024", "reviewpilot", 14);
    expect(pr.headSha).toBe("bbbb2222");
    expect(pr.baseSha).toBe("aaaa1111");

    const shaInfo = await gh.getPullRequestHeadSha(
      "Chandana-2024",
      "reviewpilot",
      14
    );
    expect(shaInfo).toEqual({
      headSha: "bbbb2222",
      baseSha: "aaaa1111",
      state: "open"
    });

    const diff = await gh.getPullRequestDiff(
      "Chandana-2024",
      "reviewpilot",
      14
    );
    expect(diff).toContain("diff --git a/src/a.ts b/src/a.ts");

    const content = await gh.getFileContentAtSha(
      "Chandana-2024",
      "reviewpilot",
      "src/a.ts",
      "bbbb2222"
    );
    expect(content).toBe("export const x = 1;");

    await expect(
      gh.getFileContentAtSha(
        "Chandana-2024",
        "reviewpilot",
        "../etc/passwd",
        "bbbb2222"
      )
    ).rejects.toThrow(/traversal/i);
  });

  it("refreshes revoked token on 401 and retries bounded rate limits / 5xx errors", async () => {
    const auth = setupMockAuth();
    let repoCallCount = 0;

    const mockOctokit: OctokitLike = {
      rest: {
        apps: { getInstallation: vi.fn() },
        repos: {
          get: vi.fn(async () => {
            repoCallCount += 1;
            if (repoCallCount === 1) {
              throw Object.assign(new Error("Bad credentials ghs_mock_1"), {
                status: 401
              });
            }
            if (repoCallCount === 2) {
              throw Object.assign(new Error("Secondary rate limit"), {
                status: 403,
                response: {
                  headers: { "retry-after": "1", "x-ratelimit-remaining": "0" }
                }
              });
            }
            return {
              data: {
                id: 1,
                name: "reviewpilot",
                full_name: "org/reviewpilot",
                default_branch: "main",
                private: true,
                owner: { login: "org" }
              }
            };
          }),
          getContent: vi.fn()
        },
        pulls: { get: vi.fn() }
      }
    };

    const sleepMock = vi.fn(async () => {});
    const factory = createGitHubClientFactory(auth, {
      maxRetries: 2,
      maxRetryWaitMs: 2000,
      sleep: sleepMock,
      octokitFactory: () => mockOctokit
    });

    const repo = await factory.forInstallation(500).getRepository("org", "reviewpilot");
    expect(repo.fullName).toBe("org/reviewpilot");
    expect(repoCallCount).toBe(3);
    expect(sleepMock).toHaveBeenCalledWith(1000);
  });

  it("fails fast with redacted GitHubApiError when rate-limit wait exceeds maxRetryWaitMs", async () => {
    const mockOctokit: OctokitLike = {
      rest: {
        apps: { getInstallation: vi.fn() },
        repos: {
          get: vi.fn(async () => {
            throw Object.assign(new Error("API rate limit exceeded for ghs_secret123456"), {
              status: 429,
              response: {
                headers: {
                  "retry-after": "120",
                  "x-ratelimit-remaining": "0",
                  "x-ratelimit-limit": "5000"
                }
              }
            });
          }),
          getContent: vi.fn()
        },
        pulls: { get: vi.fn() }
      }
    };

    const factory = createGitHubClientFactory(setupMockAuth(), {
      maxRetries: 2,
      maxRetryWaitMs: 1000,
      octokitFactory: () => mockOctokit
    });

    let caught: unknown;
    try {
      await factory.forInstallation(500).getRepository("org", "repo");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GitHubApiError);
    const ghErr = caught as GitHubApiError;
    expect(ghErr.code).toBe("RATE_LIMITED");
    expect(ghErr.status).toBe(429);
    expect(ghErr.rateLimit?.retryAfterSeconds).toBe(120);
    expect(ghErr.message).not.toContain("ghs_secret123456");
  });
});
