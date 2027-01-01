import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createGitHubAppAuth,
  createGitHubClientFactory,
  GitHubApiError,
  type GitHubAppAuth,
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

  it("creates and updates PR reviews, inline review comments, and issue summary comments", async () => {
    const mockOctokit: OctokitLike = {
      rest: {
        apps: { getInstallation: vi.fn() },
        repos: { get: vi.fn(), getContent: vi.fn() },
        pulls: {
          get: vi.fn(),
          createReview: vi.fn(async () => ({
            data: { id: 5001, commit_id: "bbbb2222" }
          })),
          listReviewComments: vi.fn(async () => ({
            data: [
              {
                id: 6001,
                path: "src/a.ts",
                line: 2,
                original_line: 2,
                body: "Avoid eval",
                commit_id: "bbbb2222",
                user: { login: "reviewpilot[bot]" }
              }
            ]
          })),
          createReviewComment: vi.fn(async () => ({
            data: {
              id: 6002,
              path: "src/a.ts",
              line: 3,
              original_line: 3,
              body: "Single comment",
              commit_id: "bbbb2222",
              user: { login: "reviewpilot[bot]" }
            }
          })),
          updateReviewComment: vi.fn(async () => ({
            data: {
              id: 6001,
              path: "src/a.ts",
              line: 2,
              original_line: 2,
              body: "Updated inline",
              commit_id: "bbbb2222",
              user: { login: "reviewpilot[bot]" }
            }
          })),
          deleteReviewComment: vi.fn(async () => ({}))
        },
        issues: {
          listComments: vi.fn(async () => ({
            data: [{ id: 7001, body: "Summary", user: { login: "reviewpilot[bot]" } }]
          })),
          createComment: vi.fn(async () => ({
            data: { id: 7002, body: "New summary", user: { login: "reviewpilot[bot]" } }
          })),
          updateComment: vi.fn(async () => ({
            data: { id: 7001, body: "Updated summary", user: { login: "reviewpilot[bot]" } }
          }))
        }
      }
    };

    const factory = createGitHubClientFactory(setupMockAuth(), {
      octokitFactory: () => mockOctokit
    });
    const gh = factory.forInstallation(500);

    const review = await gh.createPullRequestReview("org", "repo", 14, {
      commitId: "bbbb2222",
      body: "Review",
      comments: [{ path: "src/a.ts", line: 2, side: "RIGHT", body: "Avoid eval" }]
    });
    expect(review.id).toBe("5001");

    const listedInline = await gh.listPullRequestReviewComments("org", "repo", 14);
    expect(listedInline).toHaveLength(1);
    expect(listedInline[0]!.id).toBe("6001");

    const createdSingle = await gh.createPullRequestReviewComment("org", "repo", 14, {
      commitId: "bbbb2222",
      path: "src/a.ts",
      line: 3,
      side: "RIGHT",
      body: "Single comment"
    });
    expect(createdSingle.id).toBe("6002");

    const updatedInline = await gh.updatePullRequestReviewComment(
      "org",
      "repo",
      "6001",
      "Updated inline"
    );
    expect(updatedInline.body).toBe("Updated inline");

    await gh.deletePullRequestReviewComment("org", "repo", "6002");

    const issueComments = await gh.listIssueComments("org", "repo", 14);
    expect(issueComments).toHaveLength(1);

    const createdSummary = await gh.createIssueComment("org", "repo", 14, "New summary");
    expect(createdSummary.id).toBe("7002");

    const updatedSummary = await gh.updateIssueComment(
      "org",
      "repo",
      "7001",
      "Updated summary"
    );
    expect(updatedSummary.body).toBe("Updated summary");
  });

  it("does not auto-retry non-idempotent POST review/comment creations on lost 5xx/network responses", async () => {
    let createReviewCalls = 0;
    let createIssueCommentCalls = 0;

    const mockOctokit: OctokitLike = {
      rest: {
        apps: { getInstallation: vi.fn() },
        repos: { get: vi.fn(), getContent: vi.fn() },
        pulls: {
          get: vi.fn(),
          createReview: vi.fn(async () => {
            createReviewCalls += 1;
            throw new Error("socket hang up");
          })
        },
        issues: {
          listComments: vi.fn(async () => ({ data: [] })),
          createComment: vi.fn(async () => {
            createIssueCommentCalls += 1;
            throw Object.assign(new Error("Bad Gateway"), { status: 502 });
          }),
          updateComment: vi.fn()
        }
      }
    };

    const factory = createGitHubClientFactory(setupMockAuth(), {
      maxRetries: 2,
      sleep: async () => {},
      octokitFactory: () => mockOctokit
    });
    const gh = factory.forInstallation(500);

    await expect(
      gh.createPullRequestReview("org", "repo", 14, {
        commitId: "bbbb2222",
        body: "Review",
        comments: [{ path: "src/a.ts", line: 2, side: "RIGHT", body: "test" }]
      })
    ).rejects.toBeInstanceOf(GitHubApiError);
    expect(createReviewCalls).toBe(1);

    await expect(
      gh.createIssueComment("org", "repo", 14, "Summary")
    ).rejects.toBeInstanceOf(GitHubApiError);
    expect(createIssueCommentCalls).toBe(1);
  });

  it("never auto-retries createPullRequestReview, createPullRequestReviewComment, or createIssueComment on ECONNRESET/ETIMEDOUT/timeout/status-0 network failures while preserving 401 refresh", async () => {
    let createReviewCalls = 0;
    let createReviewCommentCalls = 0;
    let createIssueCommentCalls = 0;
    let issueComment401Attempts = 0;

    const invalidateSpy = vi.fn();
    let tokenSeq = 0;
    const auth = {
      config: { appId: "1", privateKeyPem: "k", webhookSecret: "s" },
      getAppJwt: vi.fn(async () => "jwt"),
      getInstallationToken: vi.fn(async () => ({
        token: `tok-${++tokenSeq}`,
        expiresAt: new Date(Date.now() + 60_000)
      })),
      invalidateInstallationToken: invalidateSpy
    } as unknown as GitHubAppAuth;

    const mockOctokit: OctokitLike = {
      rest: {
        apps: { getInstallation: vi.fn() },
        repos: { get: vi.fn(), getContent: vi.fn() },
        pulls: {
          get: vi.fn(),
          createReview: vi.fn(async () => {
            createReviewCalls += 1;
            throw Object.assign(new Error("read ECONNRESET"), {
              code: "ECONNRESET"
            });
          }),
          createReviewComment: vi.fn(async () => {
            createReviewCommentCalls += 1;
            const err = new Error("connect ETIMEDOUT");
            (err as Error & { code?: string; status?: number }).code =
              "ETIMEDOUT";
            (err as Error & { status?: number }).status = 0;
            throw err;
          })
        },
        issues: {
          listComments: vi.fn(async () => ({ data: [] })),
          createComment: vi.fn(async () => {
            createIssueCommentCalls += 1;
            issueComment401Attempts += 1;
            // First 2 calls verify 401 token refresh works on POST; 3rd call tests connection timeout no-retry.
            if (issueComment401Attempts === 1) {
              throw Object.assign(new Error("Bad credentials"), {
                status: 401
              });
            }
            if (issueComment401Attempts === 2) {
              return {
                data: {
                  id: 7100,
                  body: "Summary",
                  user: { login: "reviewpilot[bot]" }
                }
              };
            }
            const cause = Object.assign(new Error("Connect Timeout Error"), {
              code: "UND_ERR_CONNECT_TIMEOUT"
            });
            throw Object.assign(new TypeError("fetch failed"), { cause });
          }),
          updateComment: vi.fn()
        }
      }
    };

    const sleepMock = vi.fn(async () => {});
    const factory = createGitHubClientFactory(auth, {
      maxRetries: 3,
      sleep: sleepMock,
      octokitFactory: () => mockOctokit
    });
    const gh = factory.forInstallation(500);

    // ECONNRESET on createPullRequestReview: 1 call, no retry, status 500
    await expect(
      gh.createPullRequestReview("org", "repo", 14, {
        commitId: "bbbb2222",
        body: "Review",
        comments: [{ path: "src/a.ts", line: 2, side: "RIGHT", body: "test" }]
      })
    ).rejects.toMatchObject({
      name: "GitHubApiError",
      status: 500,
      code: "API_ERROR"
    });
    expect(createReviewCalls).toBe(1);

    // ETIMEDOUT + status:0 on createPullRequestReviewComment: 1 call, normalized to status 500
    await expect(
      gh.createPullRequestReviewComment("org", "repo", 14, {
        commitId: "bbbb2222",
        path: "src/a.ts",
        line: 2,
        side: "RIGHT",
        body: "test"
      })
    ).rejects.toMatchObject({
      name: "GitHubApiError",
      status: 500,
      code: "API_ERROR"
    });
    expect(createReviewCommentCalls).toBe(1);

    // 401 token refresh IS preserved for createIssueComment
    const okComment = await gh.createIssueComment("org", "repo", 14, "Summary");
    expect(okComment.id).toBe("7100");
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(createIssueCommentCalls).toBe(2);

    // UND_ERR_CONNECT_TIMEOUT on createIssueComment: no retry after refresh test (still 1 new call -> total 3)
    await expect(
      gh.createIssueComment("org", "repo", 14, "Summary 2")
    ).rejects.toMatchObject({
      name: "GitHubApiError",
      status: 500,
      code: "API_ERROR"
    });
    expect(createIssueCommentCalls).toBe(3);
    expect(sleepMock).not.toHaveBeenCalled();
  });

  it("extracts app identity and comment author metadata and handles malformed GitHub API responses safely", async () => {
    const mockOctokit: OctokitLike = {
      rest: {
        apps: {
          getInstallation: vi
            .fn()
            .mockResolvedValueOnce({
              data: {
                id: 500,
                app_id: 9876,
                app_slug: "reviewpilot",
                account: { login: "org-name", type: "Organization" },
                permissions: { pull_requests: "write" }
              }
            })
            .mockResolvedValueOnce({ data: null })
        },
        repos: { get: vi.fn(), getContent: vi.fn() },
        pulls: {
          get: vi.fn(),
          listReviewComments: vi
            .fn()
            .mockResolvedValueOnce({
              data: [
                null,
                { id: "not-a-number", body: "skip me" },
                {
                  id: 101,
                  path: "src/a.ts",
                  line: 2,
                  original_line: 2,
                  body: "Bot comment",
                  commit_id: "abc",
                  user: { login: "reviewpilot[bot]", type: "Bot" },
                  performed_via_github_app: { id: 9876, slug: "reviewpilot" }
                },
                {
                  id: 102,
                  path: "src/a.ts",
                  line: 3,
                  body: 12345,
                  user: "unexpected-string"
                }
              ]
            })
            .mockResolvedValueOnce({ data: { message: "not-an-array" } }),
          createReviewComment: vi.fn(async () => ({
            data: { id: null, body: "broken" }
          }))
        },
        issues: {
          listComments: vi
            .fn()
            .mockResolvedValueOnce({
              data: [
                {
                  id: 201,
                  body: "Summary",
                  user: { login: "reviewpilot[bot]", type: "Bot" },
                  performed_via_github_app: { id: 9876, slug: "reviewpilot" }
                },
                {
                  id: 202,
                  body: "Ghost user",
                  user: null
                }
              ]
            })
            .mockResolvedValueOnce({ data: "unexpected" }),
          createComment: vi.fn(async () => ({ data: {} })),
          updateComment: vi.fn()
        }
      }
    };

    const factory = createGitHubClientFactory(setupMockAuth(), {
      octokitFactory: () => mockOctokit
    });
    const gh = factory.forInstallation(500);

    const inst = await gh.getInstallation();
    expect(inst.appId).toBe(9876);
    expect(inst.appSlug).toBe("reviewpilot");

    const malformedInst = await gh.getInstallation();
    expect(malformedInst.appId).toBeNull();
    expect(malformedInst.appSlug).toBeNull();

    const inline = await gh.listPullRequestReviewComments("org", "repo", 1);
    expect(inline).toEqual([
      {
        id: "101",
        path: "src/a.ts",
        line: 2,
        originalLine: 2,
        body: "Bot comment",
        commitId: "abc",
        userLogin: "reviewpilot[bot]",
        userType: "Bot",
        performedViaGitHubAppId: 9876,
        performedViaGitHubAppSlug: "reviewpilot"
      },
      {
        id: "102",
        path: "src/a.ts",
        line: 3,
        originalLine: null,
        body: "",
        commitId: null,
        userLogin: null,
        userType: null,
        performedViaGitHubAppId: null,
        performedViaGitHubAppSlug: null
      }
    ]);

    await expect(
      gh.listPullRequestReviewComments("org", "repo", 1)
    ).rejects.toMatchObject({
      name: "GitHubApiError",
      status: 502,
      code: "API_ERROR"
    });

    const issues = await gh.listIssueComments("org", "repo", 1);
    expect(issues).toEqual([
      {
        id: "201",
        body: "Summary",
        userLogin: "reviewpilot[bot]",
        userType: "Bot",
        performedViaGitHubAppId: 9876,
        performedViaGitHubAppSlug: "reviewpilot"
      },
      {
        id: "202",
        body: "Ghost user",
        userLogin: null,
        userType: null,
        performedViaGitHubAppId: null,
        performedViaGitHubAppSlug: null
      }
    ]);

    await expect(
      gh.listIssueComments("org", "repo", 1)
    ).rejects.toMatchObject({
      name: "GitHubApiError",
      status: 502,
      code: "API_ERROR"
    });

    await expect(
      gh.createPullRequestReviewComment("org", "repo", 1, {
        commitId: "abc",
        path: "src/a.ts",
        line: 2,
        side: "RIGHT",
        body: "test"
      })
    ).rejects.toMatchObject({
      name: "GitHubApiError",
      status: 502,
      code: "API_ERROR"
    });

    await expect(
      gh.createIssueComment("org", "repo", 1, "test")
    ).rejects.toMatchObject({
      name: "GitHubApiError",
      status: 502,
      code: "API_ERROR"
    });
  });

  it("fails fast without retrying on non-rate-limit 403 FORBIDDEN permission errors", async () => {
    const checksCreate = vi.fn(async () => {
      throw Object.assign(
        new Error("Resource not accessible by integration"),
        { status: 403 }
      );
    });
    const createComment = vi.fn(async () => {
      throw Object.assign(
        new Error("Resource not accessible by integration"),
        { status: 403 }
      );
    });

    const mockOctokit: OctokitLike = {
      rest: {
        apps: { getInstallation: vi.fn() },
        repos: { get: vi.fn(), getContent: vi.fn() },
        pulls: { get: vi.fn() },
        checks: { create: checksCreate, update: vi.fn() },
        issues: {
          listComments: vi.fn(),
          createComment,
          updateComment: vi.fn()
        }
      }
    };

    const sleepMock = vi.fn(async () => {});
    const factory = createGitHubClientFactory(setupMockAuth(), {
      maxRetries: 2,
      sleep: sleepMock,
      octokitFactory: () => mockOctokit
    });
    const gh = factory.forInstallation(500);

    await expect(
      gh.startReviewCheckRun!("org", "repo", {
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        externalId: "job-1",
        summary: "Checking"
      })
    ).rejects.toMatchObject({
      name: "GitHubApiError",
      status: 403,
      code: "FORBIDDEN"
    });
    expect(checksCreate).toHaveBeenCalledTimes(1);

    await expect(
      gh.createIssueComment("org", "repo", 1, "Summary")
    ).rejects.toMatchObject({
      name: "GitHubApiError",
      status: 403,
      code: "FORBIDDEN"
    });
    expect(createComment).toHaveBeenCalledTimes(1);
    expect(sleepMock).not.toHaveBeenCalled();
  });
});
