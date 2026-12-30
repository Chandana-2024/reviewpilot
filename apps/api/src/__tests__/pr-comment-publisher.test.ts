import { describe, expect, it, vi } from "vitest";
import {
  calculateCodeStrength,
  calculatePrRisk,
  type Finding,
  type RepositoryReviewResult
} from "@review-bot/review-engine";
import {
  createPersistenceUnit,
  type InstallationRecord,
  type OutboxEventRecord,
  type PrismaClientLike,
  type PullRequestCommentRecord,
  type ReviewFindingRecord,
  type ReviewJobRecord,
  type ReviewResultRecord,
  type WebhookDeliveryRecord
} from "../db/index.js";
import {
  buildPrInlineCommentKey,
  extractInlineMarkerKey,
  formatInlineCommentBody,
  formatResolvedOrOutdatedCommentBody,
  GitHubApiError,
  mapFindingsToGitHubInlineComments,
  publishPullRequestReview,
  sanitizeCommentText,
  type GitHubInstallationClient,
  type GitHubIssueComment,
  type GitHubPullRequestReviewComment
} from "../github/index.js";
import {
  buildPrReviewJobId,
  PermanentJobError,
  type PrReviewJobPayload
} from "../queue/index.js";
import {
  createReviewWorkerProcessor,
  type GitHubClientFactoryLike
} from "../worker/index.js";

interface CommentMockDbState {
  installations: Map<number, InstallationRecord>;
  deliveries: Map<string, WebhookDeliveryRecord>;
  jobs: Map<string, ReviewJobRecord>;
  outbox: OutboxEventRecord[];
  results: Map<string, ReviewResultRecord>;
  findings: ReviewFindingRecord[];
  comments: PullRequestCommentRecord[];
  seq: number;
}

function createCommentMockPrisma() {
  const state: CommentMockDbState = {
    installations: new Map(),
    deliveries: new Map(),
    jobs: new Map(),
    outbox: [],
    results: new Map(),
    findings: [],
    comments: [],
    seq: 0
  };

  function matchPublicationWhere(
    rec: ReviewResultRecord,
    clause: Record<string, unknown>
  ): boolean {
    if ("OR" in clause && Array.isArray(clause.OR)) {
      return clause.OR.some((sub) =>
        matchPublicationWhere(rec, sub as Record<string, unknown>)
      );
    }
    if ("publicationStatus" in clause) {
      const ps = clause.publicationStatus;
      if (typeof ps === "string" && rec.publicationStatus !== ps) return false;
      if (
        typeof ps === "object" &&
        ps !== null &&
        "in" in ps &&
        Array.isArray((ps as { in: string[] }).in)
      ) {
        if (
          !rec.publicationStatus ||
          !(ps as { in: string[] }).in.includes(rec.publicationStatus)
        ) {
          return false;
        }
      }
    }
    if ("publicationLockOwner" in clause) {
      if (rec.publicationLockOwner !== clause.publicationLockOwner) return false;
    }
    if ("publicationLeaseExpiresAt" in clause) {
      if (clause.publicationLeaseExpiresAt === null) {
        if (
          rec.publicationLeaseExpiresAt !== null &&
          rec.publicationLeaseExpiresAt !== undefined
        ) {
          return false;
        }
      } else if (
        typeof clause.publicationLeaseExpiresAt === "object" &&
        clause.publicationLeaseExpiresAt !== null &&
        "lte" in clause.publicationLeaseExpiresAt
      ) {
        const lte = (clause.publicationLeaseExpiresAt as { lte: Date }).lte;
        if (
          !rec.publicationLeaseExpiresAt ||
          rec.publicationLeaseExpiresAt.getTime() > lte.getTime()
        ) {
          return false;
        }
      }
    }
    return true;
  }

  const client: PrismaClientLike = {
    async $transaction<T>(
      fn: (tx: PrismaClientLike) => Promise<T>
    ): Promise<T> {
      return fn(client);
    },
    async $disconnect() {},
    installation: {
      async upsert() {
        throw new Error("Unused");
      },
      async findUnique() {
        return null;
      },
      async update() {
        throw new Error("Unused");
      }
    },
    webhookDelivery: {
      async create() {
        throw new Error("Unused");
      },
      async findUnique() {
        return null;
      },
      async update() {
        throw new Error("Unused");
      }
    },
    reviewJob: {
      async create(rawArgs: unknown) {
        const args = rawArgs as { data: Partial<ReviewJobRecord> };
        const seq = ++state.seq;
        const now = new Date(1_700_000_000_000 + seq * 1000);
        const rec: ReviewJobRecord = {
          id: `job-${seq}`,
          sequence: seq,
          jobId: args.data.jobId!,
          installationId: args.data.installationId!,
          repositoryId: args.data.repositoryId!,
          repositoryOwner: args.data.repositoryOwner!,
          repositoryName: args.data.repositoryName!,
          pullRequestNumber: args.data.pullRequestNumber!,
          baseSha: args.data.baseSha!,
          headSha: args.data.headSha!,
          status: args.data.status ?? "RECEIVED",
          attempts: args.data.attempts ?? 0,
          createdAt: now,
          updatedAt: now,
          startedAt: null,
          completedAt: null,
          errorCode: null,
          installationRefId: null
        };
        state.jobs.set(rec.jobId, rec);
        return rec;
      },
      async findUnique(rawArgs: unknown) {
        const args = rawArgs as { where: { jobId: string } };
        return state.jobs.get(args.where.jobId) ?? null;
      },
      async findFirst(rawArgs: unknown) {
        const args = rawArgs as {
          where: {
            installationId: number;
            repositoryId: number;
            pullRequestNumber: number;
          };
        };
        return (
          [...state.jobs.values()]
            .filter(
              (j) =>
                j.installationId === args.where.installationId &&
                j.repositoryId === args.where.repositoryId &&
                j.pullRequestNumber === args.where.pullRequestNumber
            )
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ??
          null
        );
      },
      async findMany() {
        return [...state.jobs.values()];
      },
      async update(rawArgs: unknown) {
        const args = rawArgs as {
          where: { jobId: string };
          data: Partial<ReviewJobRecord>;
        };
        const existing = state.jobs.get(args.where.jobId)!;
        const updated = { ...existing, ...args.data, updatedAt: new Date() };
        state.jobs.set(args.where.jobId, updated);
        return updated;
      },
      async updateMany() {
        return { count: 0 };
      }
    },
    outboxEvent: {
      async create() {
        throw new Error("Unused");
      },
      async findMany() {
        return [];
      },
      async update() {
        throw new Error("Unused");
      }
    },
    reviewResult: {
      async upsert(rawArgs: unknown) {
        const args = rawArgs as {
          where: { reviewJobId: string };
          create: Omit<ReviewResultRecord, "id" | "createdAt" | "updatedAt">;
          update: Partial<ReviewResultRecord>;
        };
        const existing = state.results.get(args.where.reviewJobId);
        const now = new Date(1_700_000_000_000 + ++state.seq * 1000);
        if (existing) {
          const updated: ReviewResultRecord = {
            ...existing,
            ...args.update,
            updatedAt: now
          };
          state.results.set(args.where.reviewJobId, updated);
          return updated;
        }
        const created: ReviewResultRecord = {
          id: `res-${state.seq}`,
          ...args.create,
          publicationStatus: args.create.publicationStatus ?? "PENDING",
          publishedAt: args.create.publishedAt ?? null,
          publicationAttempts: args.create.publicationAttempts ?? 0,
          publicationErrorCode: args.create.publicationErrorCode ?? null,
          publicationLockOwner: args.create.publicationLockOwner ?? null,
          publicationLeaseExpiresAt:
            args.create.publicationLeaseExpiresAt ?? null,
          createdAt: now,
          updatedAt: now
        };
        state.results.set(args.where.reviewJobId, created);
        return created;
      },
      async findUnique(rawArgs: unknown) {
        const args = rawArgs as { where: { reviewJobId?: string; id?: string } };
        if (args.where.reviewJobId) {
          return state.results.get(args.where.reviewJobId) ?? null;
        }
        if (args.where.id) {
          return (
            [...state.results.values()].find((r) => r.id === args.where.id) ??
            null
          );
        }
        return null;
      },
      async findFirst(rawArgs: unknown) {
        const args = rawArgs as {
          where: { repositoryId: number; pullRequestNumber: number };
        };
        return (
          [...state.results.values()]
            .filter(
              (r) =>
                r.repositoryId === args.where.repositoryId &&
                r.pullRequestNumber === args.where.pullRequestNumber
            )
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ??
          null
        );
      },
      async updateMany(rawArgs: unknown) {
        const args = rawArgs as {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        };
        const id = args.where.id as string;
        const rec = [...state.results.values()].find((r) => r.id === id);
        if (!rec || !matchPublicationWhere(rec, args.where)) {
          return { count: 0 };
        }
        const next = { ...rec } as Record<string, unknown>;
        for (const [k, v] of Object.entries(args.data)) {
          if (
            k === "publicationAttempts" &&
            typeof v === "object" &&
            v !== null &&
            "increment" in v
          ) {
            next[k] =
              (rec.publicationAttempts ?? 0) +
              (v as { increment: number }).increment;
          } else {
            next[k] = v;
          }
        }
        state.results.set(
          rec.reviewJobId,
          next as unknown as ReviewResultRecord
        );
        return { count: 1 };
      }
    },
    reviewFinding: {
      async deleteMany(rawArgs: unknown) {
        const args = rawArgs as { where: { reviewResultId: string } };
        const before = state.findings.length;
        state.findings = state.findings.filter(
          (f) => f.reviewResultId !== args.where.reviewResultId
        );
        return { count: before - state.findings.length };
      },
      async createMany(rawArgs: unknown) {
        const args = rawArgs as {
          data: Array<Omit<ReviewFindingRecord, "id" | "createdAt">>;
        };
        for (const row of args.data) {
          state.findings.push({
            id: `find-${++state.seq}`,
            ...row,
            createdAt: new Date()
          });
        }
        return { count: args.data.length };
      },
      async findMany(rawArgs: unknown) {
        const args = rawArgs as { where: { reviewResultId: string } };
        return state.findings.filter(
          (f) => f.reviewResultId === args.where.reviewResultId
        );
      }
    },
    pullRequestComment: {
      async findMany(rawArgs: unknown) {
        const args = rawArgs as {
          where: { repositoryId: number; pullRequestNumber: number };
        };
        return state.comments.filter(
          (c) =>
            c.repositoryId === args.where.repositoryId &&
            c.pullRequestNumber === args.where.pullRequestNumber
        );
      },
      async findUnique(rawArgs: unknown) {
        const args = rawArgs as {
          where: {
            repositoryId_pullRequestNumber_kind_commentKey: {
              repositoryId: number;
              pullRequestNumber: number;
              kind: string;
              commentKey: string;
            };
          };
        };
        const k = args.where.repositoryId_pullRequestNumber_kind_commentKey;
        return (
          state.comments.find(
            (c) =>
              c.repositoryId === k.repositoryId &&
              c.pullRequestNumber === k.pullRequestNumber &&
              c.kind === k.kind &&
              c.commentKey === k.commentKey
          ) ?? null
        );
      },
      async upsert(rawArgs: unknown) {
        const args = rawArgs as {
          where: {
            repositoryId_pullRequestNumber_kind_commentKey: {
              repositoryId: number;
              pullRequestNumber: number;
              kind: string;
              commentKey: string;
            };
          };
          create: Omit<PullRequestCommentRecord, "id" | "createdAt" | "updatedAt">;
          update: Partial<PullRequestCommentRecord>;
        };
        const k = args.where.repositoryId_pullRequestNumber_kind_commentKey;
        const idx = state.comments.findIndex(
          (c) =>
            c.repositoryId === k.repositoryId &&
            c.pullRequestNumber === k.pullRequestNumber &&
            c.kind === k.kind &&
            c.commentKey === k.commentKey
        );
        const now = new Date();
        if (idx !== -1) {
          state.comments[idx] = {
            ...state.comments[idx]!,
            ...args.update,
            updatedAt: now
          };
          return state.comments[idx]!;
        }
        const created: PullRequestCommentRecord = {
          id: `prc-${++state.seq}`,
          ...args.create,
          createdAt: now,
          updatedAt: now
        };
        state.comments.push(created);
        return created;
      },
      async update(rawArgs: unknown) {
        const args = rawArgs as {
          where: {
            repositoryId_pullRequestNumber_kind_commentKey: {
              repositoryId: number;
              pullRequestNumber: number;
              kind: string;
              commentKey: string;
            };
          };
          data: Partial<PullRequestCommentRecord>;
        };
        const k = args.where.repositoryId_pullRequestNumber_kind_commentKey;
        const idx = state.comments.findIndex(
          (c) =>
            c.repositoryId === k.repositoryId &&
            c.pullRequestNumber === k.pullRequestNumber &&
            c.kind === k.kind &&
            c.commentKey === k.commentKey
        );
        if (idx === -1) throw new Error("Comment not found");
        state.comments[idx] = {
          ...state.comments[idx]!,
          ...args.data,
          updatedAt: new Date()
        };
        return state.comments[idx]!;
      },
      async updateMany() {
        return { count: 0 };
      }
    }
  };

  return { state, prisma: client };
}

function createFakeGitHubStore(options?: {
  headSha?: string;
  prState?: "open" | "closed";
  failBatchWith422ForLine?: number;
  failWithError?: unknown;
  diff?: string;
}) {
  let idSeq = 100;
  const reviewComments: GitHubPullRequestReviewComment[] = [];
  const issueComments: GitHubIssueComment[] = [];
  const createdReviews: Array<{ id: string; commitId: string; commentCount: number }> = [];
  let updateInlineCalls = 0;
  let updateSummaryCalls = 0;
  let createSummaryCalls = 0;

  const client: GitHubInstallationClient = {
    installationId: 700,
    async getInstallation() {
      return {
        id: 700,
        accountLogin: "Chandana-2024",
        accountType: "User",
        permissions: { pull_requests: "write" }
      };
    },
    async getRepository(owner, repo) {
      return {
        id: 800,
        owner,
        name: repo,
        fullName: `${owner}/${repo}`,
        defaultBranch: "main",
        isPrivate: false
      };
    },
    async getPullRequest(_owner, _repo, pullNumber) {
      return {
        id: 900,
        number: pullNumber,
        title: "Test PR",
        state: options?.prState ?? "open",
        draft: false,
        baseSha: "1111111111111111111111111111111111111111",
        headSha: options?.headSha ?? "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        baseRef: "main",
        headRef: "feat/comments",
        changedFiles: 2,
        additions: 4,
        deletions: 1
      };
    },
    async getPullRequestHeadSha(owner, repo, pullNumber) {
      const pr = await this.getPullRequest(owner, repo, pullNumber);
      return { headSha: pr.headSha, baseSha: pr.baseSha, state: pr.state };
    },
    async getPullRequestDiff() {
      return options?.diff ?? MULTI_FILE_DIFF;
    },
    async getFileContentAtSha(_owner, _repo, filePath) {
      if (filePath === "src/a.ts") {
        return `export function run(x: string) {\n  return eval(x);\n}\n`;
      }
      return null;
    },
    async listPullRequestReviewComments() {
      return [...reviewComments];
    },
    async createPullRequestReview(_owner, _repo, _pullNumber, params) {
      if (options?.failWithError) {
        throw options.failWithError;
      }
      if (
        options?.failBatchWith422ForLine !== undefined &&
        params.comments.some((c) => c.line === options.failBatchWith422ForLine)
      ) {
        throw new GitHubApiError({
          message: "Pull request review thread line could not be resolved",
          status: 422,
          code: "VALIDATION_ERROR"
        });
      }
      const reviewId = String(++idSeq);
      createdReviews.push({
        id: reviewId,
        commitId: params.commitId,
        commentCount: params.comments.length
      });
      for (const c of params.comments) {
        reviewComments.push({
          id: String(++idSeq),
          path: c.path,
          line: c.line,
          originalLine: c.line,
          body: c.body,
          commitId: params.commitId,
          userLogin: "reviewpilot[bot]"
        });
      }
      return { id: reviewId, commitId: params.commitId };
    },
    async createPullRequestReviewComment(_owner, _repo, _pullNumber, params) {
      if (options?.failWithError) {
        throw options.failWithError;
      }
      if (
        options?.failBatchWith422ForLine !== undefined &&
        params.line === options.failBatchWith422ForLine
      ) {
        throw new GitHubApiError({
          message: "Invalid line position",
          status: 422,
          code: "VALIDATION_ERROR"
        });
      }
      const created: GitHubPullRequestReviewComment = {
        id: String(++idSeq),
        path: params.path,
        line: params.line,
        originalLine: params.line,
        body: params.body,
        commitId: params.commitId,
        userLogin: "reviewpilot[bot]"
      };
      reviewComments.push(created);
      return created;
    },
    async updatePullRequestReviewComment(_owner, _repo, commentId, body) {
      updateInlineCalls += 1;
      const idx = reviewComments.findIndex((c) => c.id === commentId);
      if (idx === -1) {
        throw new GitHubApiError({
          message: "Not found",
          status: 404,
          code: "NOT_FOUND"
        });
      }
      reviewComments[idx] = { ...reviewComments[idx]!, body };
      return reviewComments[idx]!;
    },
    async deletePullRequestReviewComment(_owner, _repo, commentId) {
      const idx = reviewComments.findIndex((c) => c.id === commentId);
      if (idx !== -1) reviewComments.splice(idx, 1);
    },
    async listIssueComments() {
      return [...issueComments];
    },
    async createIssueComment(_owner, _repo, _issueNumber, body) {
      if (options?.failWithError) {
        throw options.failWithError;
      }
      createSummaryCalls += 1;
      const created: GitHubIssueComment = {
        id: String(++idSeq),
        body,
        userLogin: "reviewpilot[bot]"
      };
      issueComments.push(created);
      return created;
    },
    async updateIssueComment(_owner, _repo, commentId, body) {
      updateSummaryCalls += 1;
      const idx = issueComments.findIndex((c) => c.id === commentId);
      if (idx === -1) {
        throw new GitHubApiError({
          message: "Not found",
          status: 404,
          code: "NOT_FOUND"
        });
      }
      issueComments[idx] = { ...issueComments[idx]!, body };
      return issueComments[idx]!;
    }
  };

  return {
    client,
    reviewComments,
    issueComments,
    createdReviews,
    getStats: () => ({
      updateInlineCalls,
      updateSummaryCalls,
      createSummaryCalls
    })
  };
}

const MULTI_FILE_DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,3 @@
 export function run(x: string) {
-  return x;
+  return eval(x);
 }
diff --git a/src/deleted.ts b/src/deleted.ts
deleted file mode 100644
index 1111111..0000000
--- a/src/deleted.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-export const oldVal = 1;
-export const oldVal2 = 2;
`;

function makeFinding(overrides: Partial<Finding>): Finding {
  return {
    id: "f-1",
    filePath: "src/a.ts",
    ruleId: "SEC-EVAL",
    title: "Avoid eval()",
    severity: "Critical",
    confidence: 0.95,
    line: 2,
    column: 10,
    evidence: "eval(x)",
    explanation: "Arbitrary code execution risk.",
    suggestion: "Replace eval() with safe parsing.",
    source: "deterministic",
    inlineCommentLine: 2,
    ...overrides
  };
}

function makeReview(findings: Finding[]): RepositoryReviewResult {
  const risk = calculatePrRisk(findings);
  const strength = calculateCodeStrength(findings);
  return {
    repositoryId: "Chandana-2024/reviewpilot",
    pullRequestId: 42,
    baseSha: "1111111111111111111111111111111111111111",
    headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    reviewMode: "changed-lines",
    diffStats: { filesChanged: 2, additions: 1, deletions: 3 },
    fileStatuses: [
      {
        path: "src/a.ts",
        changeType: "modified",
        status: "reviewed",
        addedLinesCount: 1,
        findingCount: findings.length,
        preExistingExcludedCount: 0
      }
    ],
    skippedFiles: [],
    analyzerStatuses: [],
    contextSummaries: [],
    findings,
    allFindings: findings,
    preExistingFindingsCount: 0,
    summary: "Review summary",
    prRisk: risk.level,
    riskAssessment: risk,
    codeStrength: strength,
    findingStats: {
      totalCount: findings.length,
      presentedCount: findings.length,
      omittedCount: 0,
      maxComments: 25,
      truncated: false,
      filteredByConfidenceCount: 0,
      duplicatesRemovedCount: 0
    },
    aiReviewStatus: "skipped",
    aiReviewMessage: "AI review skipped (GROQ_API_KEY not configured).",
    limitations: []
  };
}

async function seedJobAndResult(
  persistence: ReturnType<typeof createPersistenceUnit>,
  headSha: string,
  review: RepositoryReviewResult
) {
  const jobId = buildPrReviewJobId({
    installationId: 700,
    repositoryId: 800,
    pullRequestNumber: 42,
    headSha
  });
  await persistence.reviewJobs.create({
    jobId,
    installationId: 700,
    repositoryId: 800,
    repositoryOwner: "Chandana-2024",
    repositoryName: "reviewpilot",
    pullRequestNumber: 42,
    baseSha: "1111111111111111111111111111111111111111",
    headSha,
    status: "PROCESSING"
  });
  const persisted = await persistence.reviewResults.persistResultAndCompleteJob({
    jobId,
    installationId: 700,
    repositoryId: 800,
    pullRequestNumber: 42,
    headSha,
    review,
    completeJob: false
  });
  return { jobId, reviewResultId: persisted.reviewResult!.id };
}

describe("GitHub PR Review Comment Publisher (Stage 3 Milestone 7)", () => {
  it("maps valid changed-line findings and skips deleted files, out-of-hunk lines, and unmapped lines", () => {
    const validFinding = makeFinding({
      id: "valid-1",
      filePath: "src/a.ts",
      line: 2,
      inlineCommentLine: 2
    });
    const deletedFileFinding = makeFinding({
      id: "del-1",
      filePath: "src/deleted.ts",
      line: 1,
      inlineCommentLine: 1
    });
    const outOfHunkFinding = makeFinding({
      id: "oob-1",
      filePath: "src/a.ts",
      line: 99,
      inlineCommentLine: 99
    });
    const unmappedDepFinding = makeFinding({
      id: "dep-1",
      filePath: undefined,
      ruleId: "OSV-CVE-1",
      title: "Vulnerable package",
      line: 1,
      inlineCommentLine: undefined
    });

    const mapped = mapFindingsToGitHubInlineComments({
      diff: MULTI_FILE_DIFF,
      findings: [
        validFinding,
        deletedFileFinding,
        outOfHunkFinding,
        unmappedDepFinding
      ]
    });

    expect(mapped.inlineComments).toHaveLength(1);
    expect(mapped.inlineComments[0]!.filePath).toBe("src/a.ts");
    expect(mapped.inlineComments[0]!.lineNumber).toBe(2);
    expect(mapped.inlineComments[0]!.body).toContain("Avoid eval()");
    expect(mapped.inlineComments[0]!.body).toContain("Recommendation:");
    expect(mapped.unmappedFindings).toHaveLength(3);
    expect(mapped.skippedInvalidCount).toBe(3);
  });

  it("publishes summary and inline comments, redacts secrets, and prevents duplicate posts on retry", async () => {
    const db = createCommentMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const gh = createFakeGitHubStore({
      headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    });
    const review = makeReview([
      makeFinding({
        explanation: "Leak ghs_secret1234567890 and gsk_secretKey123456",
        suggestion: "Remove secret."
      })
    ]);

    const { jobId, reviewResultId } = await seedJobAndResult(
      persistence,
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      review
    );

    const outcome1 = await publishPullRequestReview({
      persistence,
      githubClient: gh.client,
      reviewResultId,
      jobId,
      installationId: 700,
      repositoryId: 800,
      owner: "Chandana-2024",
      repo: "reviewpilot",
      pullNumber: 42,
      headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      diff: MULTI_FILE_DIFF,
      review,
      lockOwner: "worker-1"
    });

    expect(outcome1.published).toBe(true);
    expect(outcome1.inlineCreatedCount).toBe(1);
    expect(outcome1.summaryAction).toBe("created");
    expect(gh.reviewComments).toHaveLength(1);
    expect(gh.issueComments).toHaveLength(1);
    expect(gh.issueComments[0]!.body).toContain("ReviewPilot Code Review");
    expect(gh.issueComments[0]!.body).toContain("Risk Level:");
    expect(gh.issueComments[0]!.body).toContain("Code Strength:");
    expect(gh.reviewComments[0]!.body).not.toContain("ghs_secret1234567890");
    expect(gh.reviewComments[0]!.body).not.toContain("gsk_secretKey123456");

    // Re-running on same ReviewResult is skipped cleanly via DB publicationStatus=PUBLISHED
    const outcome2 = await publishPullRequestReview({
      persistence,
      githubClient: gh.client,
      reviewResultId,
      jobId,
      installationId: 700,
      repositoryId: 800,
      owner: "Chandana-2024",
      repo: "reviewpilot",
      pullNumber: 42,
      headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      diff: MULTI_FILE_DIFF,
      review,
      lockOwner: "worker-2"
    });

    expect(outcome2.published).toBe(false);
    expect(outcome2.skippedReason).toBe("already_published");
    expect(gh.reviewComments).toHaveLength(1);
    expect(gh.issueComments).toHaveLength(1);
  });

  it("updates existing summary & modified inline comments, keeps unchanged comments, and resolves fixed findings across commits", async () => {
    const db = createCommentMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const sha2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const gh = createFakeGitHubStore({ headSha: sha1 });

    // Commit 1: two findings on src/a.ts lines 2 and 3
    const diff1 = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,4 @@
 export function run(x: string) {
+  eval(x);
+  console.log(x);
 }
`;
    const fKeep = makeFinding({
      id: "f-keep",
      ruleId: "SEC-EVAL",
      line: 2,
      inlineCommentLine: 2,
      title: "Avoid eval()"
    });
    const fFixed = makeFinding({
      id: "f-fixed",
      ruleId: "NO-CONSOLE",
      severity: "Low",
      line: 3,
      inlineCommentLine: 3,
      title: "Remove console.log",
      explanation: "Debug log left in code.",
      suggestion: "Use structured logger."
    });

    const r1 = makeReview([fKeep, fFixed]);
    const s1 = await seedJobAndResult(persistence, sha1, r1);
    await publishPullRequestReview({
      persistence,
      githubClient: gh.client,
      reviewResultId: s1.reviewResultId,
      jobId: s1.jobId,
      installationId: 700,
      repositoryId: 800,
      owner: "Chandana-2024",
      repo: "reviewpilot",
      pullNumber: 42,
      headSha: sha1,
      diff: diff1,
      review: r1,
      lockOwner: "worker-1"
    });

    expect(gh.reviewComments).toHaveLength(2);
    expect(gh.issueComments).toHaveLength(1);

    // Commit 2: fKeep updated severity/text, fFixed resolved, summary updated in-place
    const gh2Client: GitHubInstallationClient = {
      ...gh.client,
      async getPullRequestHeadSha() {
        return { headSha: sha2, baseSha: "111", state: "open" };
      }
    };
    const fKeepModified = makeFinding({
      ...fKeep,
      explanation: "Updated: eval allows remote code execution.",
      suggestion: "Use JSON.parse()."
    });
    const r2 = makeReview([fKeepModified]);
    const s2 = await seedJobAndResult(persistence, sha2, r2);
    const out2 = await publishPullRequestReview({
      persistence,
      githubClient: gh2Client,
      reviewResultId: s2.reviewResultId,
      jobId: s2.jobId,
      installationId: 700,
      repositoryId: 800,
      owner: "Chandana-2024",
      repo: "reviewpilot",
      pullNumber: 42,
      headSha: sha2,
      diff: diff1,
      review: r2,
      lockOwner: "worker-1"
    });

    expect(out2.published).toBe(true);
    expect(out2.inlineCreatedCount).toBe(0);
    expect(out2.inlineUpdatedCount).toBe(1);
    expect(out2.inlineResolvedCount).toBe(1);
    expect(out2.summaryAction).toBe("updated");
    // Still exactly 2 inline comments and 1 summary comment on GitHub (updated in place)
    expect(gh.reviewComments).toHaveLength(2);
    expect(gh.issueComments).toHaveLength(1);
    expect(
      gh.reviewComments.some((c) => c.body.includes("JSON.parse()"))
    ).toBe(true);
    expect(
      gh.reviewComments.some((c) => c.body.includes("Resolved"))
    ).toBe(true);
    expect(gh.getStats().createSummaryCalls).toBe(1);
    expect(gh.getStats().updateSummaryCalls).toBe(1);
  });

  it("prevents concurrent workers from publishing duplicate reviews for the same ReviewResult", async () => {
    const db = createCommentMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const gh = createFakeGitHubStore({ headSha: sha });
    const review = makeReview([makeFinding({})]);
    const { jobId, reviewResultId } = await seedJobAndResult(
      persistence,
      sha,
      review
    );

    const [o1, o2] = await Promise.all([
      publishPullRequestReview({
        persistence,
        githubClient: gh.client,
        reviewResultId,
        jobId,
        installationId: 700,
        repositoryId: 800,
        owner: "Chandana-2024",
        repo: "reviewpilot",
        pullNumber: 42,
        headSha: sha,
        diff: MULTI_FILE_DIFF,
        review,
        lockOwner: "worker-a"
      }),
      publishPullRequestReview({
        persistence,
        githubClient: gh.client,
        reviewResultId,
        jobId,
        installationId: 700,
        repositoryId: 800,
        owner: "Chandana-2024",
        repo: "reviewpilot",
        pullNumber: 42,
        headSha: sha,
        diff: MULTI_FILE_DIFF,
        review,
        lockOwner: "worker-b"
      })
    ]);

    const publishedCount = [o1, o2].filter((o) => o.published).length;
    expect(publishedCount).toBe(1);
    expect(gh.reviewComments).toHaveLength(1);
    expect(gh.issueComments).toHaveLength(1);
  });

  it("falls back to per-comment posting on batch 422 validation errors and skips bad line", async () => {
    const db = createCommentMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const diff = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,4 @@
 export function run(x: string) {
+  eval(x);
+  console.log(x);
 }
`;
    // Line 3 rejected by GitHub 422, line 2 succeeds
    const gh = createFakeGitHubStore({
      headSha: sha,
      failBatchWith422ForLine: 3
    });
    const review = makeReview([
      makeFinding({ id: "f2", line: 2, inlineCommentLine: 2 }),
      makeFinding({
        id: "f3",
        ruleId: "LOG",
        title: "Avoid console",
        line: 3,
        inlineCommentLine: 3
      })
    ]);
    const { jobId, reviewResultId } = await seedJobAndResult(
      persistence,
      sha,
      review
    );

    const outcome = await publishPullRequestReview({
      persistence,
      githubClient: gh.client,
      reviewResultId,
      jobId,
      installationId: 700,
      repositoryId: 800,
      owner: "Chandana-2024",
      repo: "reviewpilot",
      pullNumber: 42,
      headSha: sha,
      diff,
      review,
      lockOwner: "worker-1"
    });

    expect(outcome.published).toBe(true);
    expect(outcome.inlineCreatedCount).toBe(1);
    expect(outcome.inlineFailedCount).toBe(1);
    expect(gh.reviewComments).toHaveLength(1);
    expect(gh.issueComments).toHaveLength(1);
  });

  it("aborts publication on stale headSha and handles transient 429 vs permanent 403 permission failures in worker", async () => {
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const newerSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    // 1. Stale SHA detected right before publication
    {
      const db = createCommentMockPrisma();
      const persistence = createPersistenceUnit(db.prisma);
      const gh = createFakeGitHubStore({ headSha: newerSha });
      const review = makeReview([makeFinding({})]);
      const { jobId, reviewResultId } = await seedJobAndResult(
        persistence,
        sha,
        review
      );

      const outcome = await publishPullRequestReview({
        persistence,
        githubClient: gh.client,
        reviewResultId,
        jobId,
        installationId: 700,
        repositoryId: 800,
        owner: "Chandana-2024",
        repo: "reviewpilot",
        pullNumber: 42,
        headSha: sha,
        diff: MULTI_FILE_DIFF,
        review,
        lockOwner: "worker-1"
      });

      expect(outcome.published).toBe(false);
      expect(outcome.skippedReason).toBe("stale_head_sha");
      expect(gh.reviewComments).toHaveLength(0);
      expect(gh.issueComments).toHaveLength(0);
    }

    // 2. Permanent 403 permission failure during publication -> PermanentJobError + ReviewJob FAILED
    {
      const db = createCommentMockPrisma();
      const persistence = createPersistenceUnit(db.prisma);
      const gh = createFakeGitHubStore({
        headSha: sha,
        diff: MULTI_FILE_DIFF,
        failWithError: new GitHubApiError({
          message: "Resource not accessible by integration",
          status: 403,
          code: "FORBIDDEN"
        })
      });
      const payload: PrReviewJobPayload = {
        jobType: "pull_request_review",
        deliveryId: "deliv-perm",
        event: "pull_request",
        action: "opened",
        installationId: 700,
        repositoryId: 800,
        repositoryOwner: "Chandana-2024",
        repositoryName: "reviewpilot",
        pullRequestNumber: 42,
        baseSha: "1111111111111111111111111111111111111111",
        headSha: sha,
        receivedAt: new Date().toISOString()
      };
      const jobId = buildPrReviewJobId(payload);
      await persistence.reviewJobs.create({
        jobId,
        installationId: 700,
        repositoryId: 800,
        repositoryOwner: "Chandana-2024",
        repositoryName: "reviewpilot",
        pullRequestNumber: 42,
        baseSha: payload.baseSha,
        headSha: sha,
        status: "QUEUED"
      });

      const factory: GitHubClientFactoryLike = {
        forInstallation: () => gh.client
      };
      const processor = createReviewWorkerProcessor({
        persistence,
        githubClientFactory: factory,
        aiReviewer: null,
        reviewOptions: { enableTypeCheck: false, enableAstContext: false }
      });

      await expect(
        processor.processPullRequestReview(payload, { jobId, attemptsMade: 0 })
      ).rejects.toThrow(PermanentJobError);
      expect(db.state.jobs.get(jobId)?.status).toBe("FAILED");
      expect(db.state.jobs.get(jobId)?.errorCode).toBe("GITHUB_FORBIDDEN");
    }

    // 3. Transient 429 rate limit during publication -> retryable error, job NOT marked COMPLETED
    {
      const db = createCommentMockPrisma();
      const persistence = createPersistenceUnit(db.prisma);
      const gh = createFakeGitHubStore({
        headSha: sha,
        diff: MULTI_FILE_DIFF,
        failWithError: new GitHubApiError({
          message: "API rate limit exceeded",
          status: 429,
          code: "RATE_LIMITED"
        })
      });
      const payload: PrReviewJobPayload = {
        jobType: "pull_request_review",
        deliveryId: "deliv-rl",
        event: "pull_request",
        action: "opened",
        installationId: 700,
        repositoryId: 800,
        repositoryOwner: "Chandana-2024",
        repositoryName: "reviewpilot",
        pullRequestNumber: 42,
        baseSha: "1111111111111111111111111111111111111111",
        headSha: sha,
        receivedAt: new Date().toISOString()
      };
      const jobId = buildPrReviewJobId(payload);
      await persistence.reviewJobs.create({
        jobId,
        installationId: 700,
        repositoryId: 800,
        repositoryOwner: "Chandana-2024",
        repositoryName: "reviewpilot",
        pullRequestNumber: 42,
        baseSha: payload.baseSha,
        headSha: sha,
        status: "QUEUED"
      });

      const factory: GitHubClientFactoryLike = {
        forInstallation: () => gh.client
      };
      const processor = createReviewWorkerProcessor({
        persistence,
        githubClientFactory: factory,
        aiReviewer: null,
        maxAttempts: 3,
        reviewOptions: { enableTypeCheck: false, enableAstContext: false }
      });

      const promise = processor.processPullRequestReview(payload, {
        jobId,
        attemptsMade: 0
      });
      await expect(promise).rejects.toThrow(/rate limit/i);
      await expect(promise).rejects.not.toBeInstanceOf(PermanentJobError);
      expect(db.state.jobs.get(jobId)?.status).toBe("PROCESSING");
      // ReviewResult was still persisted so retry won't lose it
      expect(db.state.results.size).toBe(1);
    }

    expect(sanitizeCommentText("token ghs_abc12345678")).not.toContain(
      "ghs_abc12345678"
    );
  });

  it("recovers from partial publication (6 of 10 posted before crash) using GitHub markers without duplicates", async () => {
    const db = createCommentMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const diff10 = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,12 @@
 export function f() {
+  eval("1");
+  eval("2");
+  eval("3");
+  eval("4");
+  eval("5");
+  eval("6");
+  eval("7");
+  eval("8");
+  eval("9");
+  eval("10");
 }
`;
    const findings10: Finding[] = Array.from({ length: 10 }, (_, idx) =>
      makeFinding({
        id: `f-${idx + 1}`,
        ruleId: `RULE-${idx + 1}`,
        title: `Issue ${idx + 1}`,
        line: idx + 2,
        inlineCommentLine: idx + 2
      })
    );
    const review = makeReview(findings10);
    const { jobId, reviewResultId } = await seedJobAndResult(
      persistence,
      sha,
      review
    );

    const gh = createFakeGitHubStore({ headSha: sha, diff: diff10 });
    // Pre-seed 6 already-posted inline comments on GitHub (simulating crash before DB save)
    const mapped = mapFindingsToGitHubInlineComments({
      diff: diff10,
      findings: findings10
    });
    for (const item of mapped.inlineComments.slice(0, 6)) {
      await gh.client.createPullRequestReviewComment("Chandana-2024", "reviewpilot", 42, {
        commitId: sha,
        path: item.filePath,
        line: item.lineNumber,
        side: "RIGHT",
        body: item.body
      });
    }
    expect(db.state.comments).toHaveLength(0);

    // Retry attempt discovers 6 via markers, adopts them, and creates only the missing 4
    const outcome = await publishPullRequestReview({
      persistence,
      githubClient: gh.client,
      reviewResultId,
      jobId,
      installationId: 700,
      repositoryId: 800,
      owner: "Chandana-2024",
      repo: "reviewpilot",
      pullNumber: 42,
      headSha: sha,
      diff: diff10,
      review,
      lockOwner: "worker-retry"
    });

    expect(outcome.published).toBe(true);
    expect(outcome.inlineSkippedDuplicateCount).toBe(6);
    expect(outcome.inlineCreatedCount).toBe(4);
    expect(gh.reviewComments).toHaveLength(10);
    expect(gh.issueComments).toHaveLength(1);
    expect(
      db.state.comments.filter((c) => c.kind === "INLINE" && c.status === "ACTIVE")
    ).toHaveLength(10);
  });

  it("handles lost HTTP response after GitHub accepts POST without duplicating comments on retry", async () => {
    const db = createCommentMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const review = makeReview([makeFinding({})]);
    const { jobId, reviewResultId } = await seedJobAndResult(
      persistence,
      sha,
      review
    );
    const gh = createFakeGitHubStore({ headSha: sha });

    let loseNextPostResponse = true;
    const flakyClient: GitHubInstallationClient = {
      ...gh.client,
      async createPullRequestReview(owner, repo, pullNumber, params) {
        // GitHub accepts and persists the review comment, then response is lost on the wire
        await gh.client.createPullRequestReview(owner, repo, pullNumber, params);
        if (loseNextPostResponse) {
          loseNextPostResponse = false;
          throw new GitHubApiError({
            message: "socket hang up",
            status: 500,
            code: "API_ERROR"
          });
        }
        return { id: "999", commitId: params.commitId };
      }
    };

    await expect(
      publishPullRequestReview({
        persistence,
        githubClient: flakyClient,
        reviewResultId,
        jobId,
        installationId: 700,
        repositoryId: 800,
        owner: "Chandana-2024",
        repo: "reviewpilot",
        pullNumber: 42,
        headSha: sha,
        diff: MULTI_FILE_DIFF,
        review,
        lockOwner: "worker-1"
      })
    ).rejects.toThrow(/socket hang up/);

    // GitHub received 1 inline comment, DB publicationStatus is FAILED
    expect(gh.reviewComments).toHaveLength(1);
    const jobDbId = db.state.jobs.get(jobId)!.id;
    expect(db.state.results.get(jobDbId)?.publicationStatus).toBe("FAILED");

    // Retry reclaims FAILED status, discovers existing comment via marker, creates 0 duplicates
    const retryOutcome = await publishPullRequestReview({
      persistence,
      githubClient: flakyClient,
      reviewResultId,
      jobId,
      installationId: 700,
      repositoryId: 800,
      owner: "Chandana-2024",
      repo: "reviewpilot",
      pullNumber: 42,
      headSha: sha,
      diff: MULTI_FILE_DIFF,
      review,
      lockOwner: "worker-2"
    });

    expect(retryOutcome.published).toBe(true);
    expect(retryOutcome.inlineSkippedDuplicateCount).toBe(1);
    expect(retryOutcome.inlineCreatedCount).toBe(0);
    expect(gh.reviewComments).toHaveLength(1);
    expect(gh.issueComments).toHaveLength(1);
  });

  it("recovers expired publication leases and fences out old lease owners", async () => {
    const db = createCommentMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const review = makeReview([makeFinding({})]);
    const { jobId, reviewResultId } = await seedJobAndResult(
      persistence,
      sha,
      review
    );
    const gh = createFakeGitHubStore({ headSha: sha });

    // Worker A acquires lease at T=0 with 5000ms TTL and crashes
    const leaseA = await persistence.prComments.acquirePublicationLease({
      reviewResultId,
      jobId,
      installationId: 700,
      repositoryId: 800,
      pullRequestNumber: 42,
      headSha: sha,
      lockOwner: "worker-a",
      leaseDurationMs: 5000,
      now: new Date(1_700_000_000_000)
    });
    expect(leaseA.acquired).toBe(true);

    // At T=2000ms, active lease cannot be stolen by Worker B
    const leaseBEarly = await persistence.prComments.acquirePublicationLease({
      reviewResultId,
      jobId,
      installationId: 700,
      repositoryId: 800,
      pullRequestNumber: 42,
      headSha: sha,
      lockOwner: "worker-b",
      leaseDurationMs: 5000,
      now: new Date(1_700_000_002_000)
    });
    expect(leaseBEarly.acquired).toBe(false);
    expect(leaseBEarly.reason).toBe("lease_held");

    // At T=6000ms, lease expired -> Worker B reclaims and publishes
    const outcomeB = await publishPullRequestReview({
      persistence,
      githubClient: gh.client,
      reviewResultId,
      jobId,
      installationId: 700,
      repositoryId: 800,
      owner: "Chandana-2024",
      repo: "reviewpilot",
      pullNumber: 42,
      headSha: sha,
      diff: MULTI_FILE_DIFF,
      review,
      lockOwner: "worker-b",
      leaseDurationMs: 5000,
      now: () => new Date(1_700_000_006_000)
    });
    expect(outcomeB.published).toBe(true);

    // Stale Worker A waking up cannot overwrite PUBLISHED state or mark FAILED
    const staleComplete = await persistence.prComments.markPublicationCompleted({
      reviewResultId,
      lockOwner: "worker-a"
    });
    const staleFail = await persistence.prComments.markPublicationFailed({
      reviewResultId,
      lockOwner: "worker-a",
      errorCode: "STALE_ERROR"
    });
    expect(staleComplete).toBe(false);
    expect(staleFail).toBe(false);
    const jobDbId = db.state.jobs.get(jobId)!.id;
    expect(db.state.results.get(jobDbId)?.publicationStatus).toBe("PUBLISHED");
  });

  it("resumes publication from persisted ReviewResult when ReviewJob retries in PROCESSING without re-analyzing", async () => {
    const db = createCommentMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const gh = createFakeGitHubStore({ headSha: sha, diff: MULTI_FILE_DIFF });

    let getFileCalls = 0;
    let createReviewAttempts = 0;
    const flakyGhClient: GitHubInstallationClient = {
      ...gh.client,
      async getFileContentAtSha(owner, repo, filePath, ref) {
        getFileCalls += 1;
        return gh.client.getFileContentAtSha(owner, repo, filePath, ref);
      },
      async createPullRequestReview(owner, repo, pullNumber, params) {
        createReviewAttempts += 1;
        if (createReviewAttempts === 1) {
          throw new GitHubApiError({
            message: "Rate limited",
            status: 429,
            code: "RATE_LIMITED"
          });
        }
        return gh.client.createPullRequestReview(owner, repo, pullNumber, params);
      }
    };

    const payload: PrReviewJobPayload = {
      jobType: "pull_request_review",
      deliveryId: "deliv-resume-1",
      event: "pull_request",
      action: "opened",
      installationId: 700,
      repositoryId: 800,
      repositoryOwner: "Chandana-2024",
      repositoryName: "reviewpilot",
      pullRequestNumber: 42,
      baseSha: "1111111111111111111111111111111111111111",
      headSha: sha,
      receivedAt: new Date().toISOString()
    };
    const jobId = buildPrReviewJobId(payload);
    await persistence.reviewJobs.create({
      jobId,
      installationId: 700,
      repositoryId: 800,
      repositoryOwner: "Chandana-2024",
      repositoryName: "reviewpilot",
      pullRequestNumber: 42,
      baseSha: payload.baseSha,
      headSha: sha,
      status: "QUEUED"
    });

    let reviewRuns = 0;
    const processor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: { forInstallation: () => flakyGhClient },
      aiReviewer: null,
      maxAttempts: 3,
      reviewOptions: { enableTypeCheck: false, enableAstContext: false },
      reviewRunner: async () => {
        reviewRuns += 1;
        return makeReview([makeFinding({})]);
      }
    });

    // Attempt 1 runs analysis, persists ReviewResult, fails transiently on GitHub 429 -> job stays PROCESSING
    await expect(
      processor.processPullRequestReview(payload, { jobId, attemptsMade: 0 })
    ).rejects.toThrow(/Rate limited/);
    expect(db.state.jobs.get(jobId)?.status).toBe("PROCESSING");
    expect(reviewRuns).toBe(1);
    const filesFetchedAttempt1 = getFileCalls;
    expect(filesFetchedAttempt1).toBeGreaterThan(0);

    // Attempt 2 retries PROCESSING job, skips file fetches & re-analysis, resumes from persisted ReviewResult
    await processor.processPullRequestReview(payload, { jobId, attemptsMade: 1 });
    expect(reviewRuns).toBe(1);
    expect(getFileCalls).toBe(filesFetchedAttempt1);
    expect(db.state.jobs.get(jobId)?.status).toBe("COMPLETED");
    const jobDbId = db.state.jobs.get(jobId)!.id;
    expect(db.state.results.get(jobDbId)?.publicationStatus).toBe("PUBLISHED");
    expect(gh.reviewComments).toHaveLength(1);
    expect(gh.issueComments).toHaveLength(1);
  });

  it("maintains backward compatibility with legacy inline markers lacking rule attribute", async () => {
    const legacyActive = extractInlineMarkerKey(
      '<!-- reviewpilot:inline key="abc123" -->\nOld body'
    );
    expect(legacyActive).toEqual({
      key: "abc123",
      ruleId: null,
      state: null
    });

    const legacyResolved = extractInlineMarkerKey(
      '<!-- reviewpilot:inline key="abc123" state="resolved" -->\nResolved'
    );
    expect(legacyResolved).toEqual({
      key: "abc123",
      ruleId: null,
      state: "resolved"
    });

    const db = createCommentMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const finding = makeFinding({});
    const expectedKey = buildPrInlineCommentKey(finding);
    const gh = createFakeGitHubStore({ headSha: sha });
    // Pre-existing legacy comment posted before rule="..." was added to markers
    gh.reviewComments.push({
      id: "legacy-rc-1",
      path: "src/a.ts",
      line: 2,
      originalLine: 2,
      body: `<!-- reviewpilot:inline key="${expectedKey}" -->\n**[Critical] Avoid eval()**\n\nLegacy explanation`,
      commitId: sha,
      userLogin: "reviewpilot[bot]"
    });

    const review = makeReview([finding]);
    const { jobId, reviewResultId } = await seedJobAndResult(
      persistence,
      sha,
      review
    );

    const outcome = await publishPullRequestReview({
      persistence,
      githubClient: gh.client,
      reviewResultId,
      jobId,
      installationId: 700,
      repositoryId: 800,
      owner: "Chandana-2024",
      repo: "reviewpilot",
      pullNumber: 42,
      headSha: sha,
      diff: MULTI_FILE_DIFF,
      review,
      lockOwner: "worker-legacy"
    });

    expect(outcome.published).toBe(true);
    expect(outcome.inlineCreatedCount).toBe(0);
    expect(outcome.inlineUpdatedCount).toBe(1);
    expect(gh.reviewComments).toHaveLength(1);
    expect(gh.reviewComments[0]!.id).toBe("legacy-rc-1");
    expect(gh.reviewComments[0]!.body).toContain('rule="SEC-EVAL"');
  });

  it("recovers via marker reconciliation when ambiguous ECONNRESET/ETIMEDOUT follows accepted POST on real client factory", async () => {
    const db = createCommentMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const ghStore = createFakeGitHubStore({ headSha: sha, diff: MULTI_FILE_DIFF });
    const finding = makeFinding({});
    const review = makeReview([finding]);
    const commentKey = buildPrInlineCommentKey(finding);

    let createReviewAttempts = 0;
    const checkRuns: Array<{ id: number; external_id: string }> = [];
    const octokitMock = {
      rest: {
        apps: { getInstallation: vi.fn() },
        repos: {
          get: vi.fn(),
          getContent: vi.fn(async () => ({
            data: { content: Buffer.from("const a = 1;").toString("base64"), encoding: "base64" }
          }))
        },
        pulls: {
          get: vi.fn(async ({ mediaType }: { mediaType?: { format?: string } }) => {
            if (mediaType?.format === "diff") {
              return { data: MULTI_FILE_DIFF };
            }
            return {
              data: {
                number: 42,
                state: "open",
                head: { sha },
                base: { sha: "1111111111111111111111111111111111111111" },
                user: { login: "dev" },
                title: "PR"
              }
            };
          }),
          listReviewComments: vi.fn(async () => ({
            data: ghStore.reviewComments.map((c) => ({
              id: Number(c.id.replace(/\D/g, "") || "100"),
              path: c.path,
              line: c.line,
              original_line: c.originalLine,
              body: c.body,
              commit_id: c.commitId,
              user: { login: c.userLogin }
            }))
          })),
          createReview: vi.fn(
            async (args: {
              commit_id?: string;
              comments?: Array<{ path: string; line: number; body: string }>;
            }) => {
              createReviewAttempts += 1;
              // Simulate GitHub accepting the review & persisting comment before socket drops (ECONNRESET)
              for (const c of args.comments ?? []) {
                ghStore.reviewComments.push({
                  id: "9001",
                  path: c.path,
                  line: c.line,
                  originalLine: c.line,
                  body: c.body,
                  commitId: args.commit_id ?? sha,
                  userLogin: "reviewpilot[bot]"
                });
              }
              throw Object.assign(new Error("read ECONNRESET"), {
                code: "ECONNRESET"
              });
            }
          )
        },
        checks: {
          listForRef: vi.fn(async () => ({
            data: { check_runs: [...checkRuns] }
          })),
          create: vi.fn(async (args: { external_id: string }) => {
            const run = {
              id: 9003,
              external_id: args.external_id
            };
            checkRuns.push(run);
            return { data: { id: run.id } };
          }),
          update: vi.fn(async () => ({ data: {} }))
        },
        issues: {
          listComments: vi.fn(async () => ({
            data: ghStore.issueComments.map((c) => ({
              id: Number(c.id.replace(/\D/g, "") || "200"),
              body: c.body,
              user: { login: c.userLogin }
            }))
          })),
          createComment: vi.fn(async (args: { body: string }) => {
            ghStore.issueComments.push({
              id: "9002",
              body: args.body,
              userLogin: "reviewpilot[bot]"
            });
            return { data: { id: 9002, body: args.body, user: { login: "reviewpilot[bot]" } } };
          }),
          updateComment: vi.fn()
        }
      }
    };

    const fakeAuth = {
      config: { appId: "1", privateKeyPem: "k", webhookSecret: "s" },
      getAppJwt: async () => "jwt",
      getInstallationToken: async () => ({
        token: "tok",
        expiresAt: new Date(Date.now() + 60_000)
      }),
      invalidateInstallationToken: () => {}
    };

    const { createGitHubClientFactory } = await import(
      "../github/github-client.js"
    );
    const factory = createGitHubClientFactory(
      fakeAuth as unknown as Parameters<typeof createGitHubClientFactory>[0],
      {
        maxRetries: 2,
        sleep: async () => {},
        octokitFactory: () =>
          octokitMock as unknown as ReturnType<
            NonNullable<
              NonNullable<
                Parameters<typeof createGitHubClientFactory>[1]
              >["octokitFactory"]
            >
          >
      }
    );

    const payload: PrReviewJobPayload = {
      jobType: "pull_request_review",
      deliveryId: "deliv-econnreset-1",
      event: "pull_request",
      action: "opened",
      installationId: 700,
      repositoryId: 800,
      repositoryOwner: "Chandana-2024",
      repositoryName: "reviewpilot",
      pullRequestNumber: 42,
      baseSha: "1111111111111111111111111111111111111111",
      headSha: sha,
      receivedAt: new Date().toISOString()
    };
    const jobId = buildPrReviewJobId(payload);
    await persistence.reviewJobs.create({
      jobId,
      installationId: 700,
      repositoryId: 800,
      repositoryOwner: "Chandana-2024",
      repositoryName: "reviewpilot",
      pullRequestNumber: 42,
      baseSha: payload.baseSha,
      headSha: sha,
      status: "QUEUED"
    });

    const processor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: factory,
      aiReviewer: null,
      maxAttempts: 3,
      reviewOptions: { enableTypeCheck: false, enableAstContext: false },
      reviewRunner: async () => review
    });

    // Attempt 1: ECONNRESET must NOT auto-retry inside executeWithResilience -> only 1 createReview call
    await expect(
      processor.processPullRequestReview(payload, { jobId, attemptsMade: 0 })
    ).rejects.toThrow(/ECONNRESET/);
    expect(createReviewAttempts).toBe(1);
    expect(ghStore.reviewComments).toHaveLength(1);

    // Attempt 2 (BullMQ retry): reconciles existing marker on GitHub, adopts ID, creates 0 duplicates
    await processor.processPullRequestReview(payload, { jobId, attemptsMade: 1 });
    expect(createReviewAttempts).toBe(1);
    expect(ghStore.reviewComments).toHaveLength(1);
    expect(ghStore.issueComments).toHaveLength(1);
    expect(db.state.jobs.get(jobId)?.status).toBe("COMPLETED");
    expect(octokitMock.rest.checks.create).toHaveBeenCalledTimes(1);
    expect(octokitMock.rest.checks.update).toHaveBeenCalled();
    const dbRecord = await persistence.prComments.listByPullRequest(800, 42);
    const adoptedInline = dbRecord.find(
      (r) => r.kind === "INLINE" && r.commentKey === commentKey
    );
    expect(adoptedInline?.githubCommentId).toBe("9001");
  });

  it("refuses to reuse persisted ReviewResult if repositoryId or pullRequestNumber mismatches", async () => {
    const db = createCommentMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const gh = createFakeGitHubStore({ headSha: sha, diff: MULTI_FILE_DIFF });

    const payload: PrReviewJobPayload = {
      jobType: "pull_request_review",
      deliveryId: "deliv-mismatch-1",
      event: "pull_request",
      action: "opened",
      installationId: 700,
      repositoryId: 800,
      repositoryOwner: "Chandana-2024",
      repositoryName: "reviewpilot",
      pullRequestNumber: 42,
      baseSha: "1111111111111111111111111111111111111111",
      headSha: sha,
      receivedAt: new Date().toISOString()
    };
    const jobId = buildPrReviewJobId(payload);
    await persistence.reviewJobs.create({
      jobId,
      installationId: 700,
      repositoryId: 800,
      repositoryOwner: "Chandana-2024",
      repositoryName: "reviewpilot",
      pullRequestNumber: 42,
      baseSha: payload.baseSha,
      headSha: sha,
      status: "PROCESSING"
    });
    // Seed a mismatched repositoryId result for the same jobId
    await persistence.reviewResults.persistResultAndCompleteJob({
      jobId,
      installationId: 700,
      repositoryId: 999,
      pullRequestNumber: 42,
      headSha: sha,
      review: makeReview([makeFinding({})]),
      completeJob: false
    });

    let reviewRuns = 0;
    const processor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: { forInstallation: () => gh.client },
      aiReviewer: null,
      reviewOptions: { enableTypeCheck: false, enableAstContext: false },
      reviewRunner: async () => {
        reviewRuns += 1;
        return makeReview([makeFinding({})]);
      }
    });

    await processor.processPullRequestReview(payload, { jobId, attemptsMade: 0 });
    expect(reviewRuns).toBe(1);
    expect(db.state.jobs.get(jobId)?.status).toBe("COMPLETED");
  });

  it("sanitizes HTML comment marker delimiters in ruleId without breaking marker extraction or deduplication", () => {
    const key = "abc123def456";
    const finding = makeFinding({
      ruleId: 'AI-INJECT" --> <script>alert(1)</script>\n--!>'
    });

    const inlineBody = formatInlineCommentBody({ finding, commentKey: key });
    const firstLine = inlineBody.split("\n")[0]!;
    expect(firstLine).toMatch(/^<!-- reviewpilot:inline .* -->$/);
    expect(firstLine).not.toContain("<script>");
    // Only the closing " -->" at the very end of the marker line may exist.
    expect(firstLine.indexOf("-->")).toBe(firstLine.length - 3);

    const parsedInline = extractInlineMarkerKey(inlineBody);
    expect(parsedInline.key).toBe(key);
    expect(parsedInline.ruleId).toBe("AI-INJECT' - scriptalert(1)/script -!");
    expect(parsedInline.ruleId).not.toContain("--");
    expect(parsedInline.ruleId).not.toContain("<");
    expect(parsedInline.ruleId).not.toContain(">");

    const resolvedBody = formatResolvedOrOutdatedCommentBody({
      commentKey: key,
      headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      status: "OUTDATED",
      ruleId: 'AI-RULE"-->'
    });
    const resolvedFirstLine = resolvedBody.split("\n")[0]!;
    expect(resolvedFirstLine.indexOf("-->")).toBe(resolvedFirstLine.length - 3);
    expect(extractInlineMarkerKey(resolvedBody)).toEqual({
      key,
      ruleId: "AI-RULE'-",
      state: "outdated"
    });
  });

  it("neutralizes raw HTML tags, tracking-pixel images, and disguised Markdown links in PR comments while preserving inline code", () => {
    const finding = makeFinding({
      ruleId: "AI-XSS`injection",
      title: 'Fix <img src="https://evil.example/px.png"> in `Promise<void>`',
      description:
        "See ![pixel](https://tracker.example/p.png) and [Click to verify](https://phishing.example/login) or <script>alert(1)</script>.",
      suggestedFix: "Use `Array<string>` safely."
    });

    const inlineBody = formatInlineCommentBody({
      finding,
      commentKey: "safe-key-1"
    });

    expect(inlineBody).toContain("`Promise<void>`");
    expect(inlineBody).toContain("`Array<string>`");
    expect(inlineBody).not.toContain("<img ");
    expect(inlineBody).not.toContain("<script>");
    expect(inlineBody).not.toContain("![pixel]");
    expect(inlineBody).not.toContain("[Click to verify](https://phishing.example/login)");
    expect(inlineBody).toContain("&lt;script&gt;");
    expect(inlineBody).toContain("`[image: pixel]`");
    expect(inlineBody).toContain("Click to verify (`https://phishing.example/login`)");
    expect(inlineBody).toContain("(`AI-XSS injection`)");
  });
});
