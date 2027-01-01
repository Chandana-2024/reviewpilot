import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import { Redis } from "ioredis";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import {
  calculateCodeStrength,
  calculatePrRisk,
  type CommandRunner
} from "@review-bot/review-engine";
import {
  closeDatabaseConnection,
  compareReviewJobOrder,
  createPersistenceUnit,
  createPrismaClient,
  DatabaseUnavailableError,
  loadDatabaseConfigFromEnv,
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
  GitHubApiError,
  type GitHubInstallationClient
} from "../github/index.js";
import {
  buildPrReviewJobId,
  createReviewQueueManager,
  loadQueueConfigFromEnv,
  PermanentJobError,
  type BullJobLike,
  type BullQueueLike,
  type BullWorkerLike,
  type PrReviewJobPayload,
  type RedisLike,
  type ReviewPilotJobPayload
} from "../queue/index.js";
import {
  createGroqDiffAiReviewer,
  createPrBudgetedAiReviewer,
  createReviewWorkerProcessor,
  loadPrSnapshot,
  loadWorkerAnalyzersConfigFromEnv,
  startWorkerRuntime,
  validateWorkerAnalyzersConfig,
  type GitHubClientFactoryLike
} from "../worker/index.js";

interface WorkerMockDbState {
  installations: Map<number, InstallationRecord>;
  deliveries: Map<string, WebhookDeliveryRecord>;
  jobs: Map<string, ReviewJobRecord>;
  outbox: OutboxEventRecord[];
  results: Map<string, ReviewResultRecord>; // keyed by reviewJobId
  findings: ReviewFindingRecord[];
  comments: PullRequestCommentRecord[];
  seq: number;
}

function createWorkerMockPrisma(options?: { failPersist?: boolean }) {
  const state: WorkerMockDbState = {
    installations: new Map(),
    deliveries: new Map(),
    jobs: new Map(),
    outbox: [],
    results: new Map(),
    findings: [],
    comments: [],
    seq: 0
  };

  function makeClient(): PrismaClientLike {
    const client: PrismaClientLike = {
      async $transaction<T>(
        fn: (tx: PrismaClientLike) => Promise<T>
      ): Promise<T> {
        return fn(client);
      },
      async $queryRawUnsafe() {
        return [{ "?column?": 1 }];
      },
      async $disconnect() {},
      installation: {
        async upsert(rawArgs: unknown) {
          const args = rawArgs as {
            where: { installationId: number };
            create: Omit<InstallationRecord, "id" | "createdAt" | "updatedAt">;
            update: Partial<InstallationRecord>;
          };
          const existing = state.installations.get(args.where.installationId);
          const now = new Date();
          if (existing) {
            const updated = { ...existing, ...args.update, updatedAt: now };
            state.installations.set(args.where.installationId, updated);
            return updated;
          }
          const created: InstallationRecord = {
            id: `inst-${++state.seq}`,
            ...args.create,
            createdAt: now,
            updatedAt: now
          };
          state.installations.set(args.where.installationId, created);
          return created;
        },
        async findUnique(rawArgs: unknown) {
          const args = rawArgs as { where: { installationId: number } };
          return state.installations.get(args.where.installationId) ?? null;
        },
        async update(rawArgs: unknown) {
          const args = rawArgs as {
            where: { installationId: number };
            data: Partial<InstallationRecord>;
          };
          const existing = state.installations.get(args.where.installationId);
          if (!existing) throw new Error("Installation not found");
          const updated = {
            ...existing,
            ...args.data,
            updatedAt: new Date()
          };
          state.installations.set(args.where.installationId, updated);
          return updated;
        }
      },
      webhookDelivery: {
        async create(rawArgs: unknown) {
          const args = rawArgs as { data: Partial<WebhookDeliveryRecord> };
          const rec: WebhookDeliveryRecord = {
            id: `deliv-${++state.seq}`,
            deliveryId: args.data.deliveryId!,
            event: args.data.event!,
            action: args.data.action!,
            installationId: args.data.installationId!,
            repositoryId: args.data.repositoryId ?? null,
            pullRequestNumber: args.data.pullRequestNumber ?? null,
            headSha: args.data.headSha ?? null,
            status: args.data.status ?? "RECEIVED",
            receivedAt: new Date(),
            processedAt: null,
            errorCode: null,
            installationRefId: args.data.installationRefId ?? null
          };
          state.deliveries.set(rec.deliveryId, rec);
          return rec;
        },
        async findUnique(rawArgs: unknown) {
          const args = rawArgs as { where: { deliveryId: string } };
          return state.deliveries.get(args.where.deliveryId) ?? null;
        },
        async update(rawArgs: unknown) {
          const args = rawArgs as {
            where: { deliveryId: string };
            data: Partial<WebhookDeliveryRecord>;
          };
          const existing = state.deliveries.get(args.where.deliveryId)!;
          const updated = { ...existing, ...args.data };
          state.deliveries.set(args.where.deliveryId, updated);
          return updated;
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
            installationRefId: args.data.installationRefId ?? null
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
              .sort((a, b) => compareReviewJobOrder(b, a))[0] ?? null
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
          const existing = state.jobs.get(args.where.jobId);
          if (!existing) throw new Error("ReviewJob not found");
          const updated = {
            ...existing,
            ...args.data,
            updatedAt: new Date()
          };
          state.jobs.set(args.where.jobId, updated);
          return updated;
        },
        async updateMany() {
          return { count: 0 };
        }
      },
      outboxEvent: {
        async create(rawArgs: unknown) {
          const args = rawArgs as { data: Partial<OutboxEventRecord> };
          const rec: OutboxEventRecord = {
            id: `outbox-${++state.seq}`,
            eventType: args.data.eventType!,
            aggregateId: args.data.aggregateId!,
            payload: args.data.payload,
            status: "PENDING",
            attempts: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            processedAt: null,
            lockedAt: null,
            lockedBy: null,
            leaseExpiresAt: null,
            nextRetryAt: null,
            lastError: null,
            reviewJobId: args.data.reviewJobId ?? null
          };
          state.outbox.push(rec);
          return rec;
        },
        async findMany() {
          return state.outbox.filter((o) => o.status === "PENDING");
        },
        async update(rawArgs: unknown) {
          const args = rawArgs as {
            where: { id: string };
            data: Partial<OutboxEventRecord>;
          };
          const idx = state.outbox.findIndex((o) => o.id === args.where.id);
          state.outbox[idx] = { ...state.outbox[idx]!, ...args.data };
          return state.outbox[idx]!;
        },
        async updateMany() {
          return { count: 0 };
        }
      },
      reviewResult: {
        async upsert(rawArgs: unknown) {
          if (options?.failPersist) {
            throw new Error(
              "Connection lost postgresql://user:secret@127.0.0.1:5432/reviewpilot"
            );
          }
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
          const args = rawArgs as {
            where: { reviewJobId?: string; id?: string };
          };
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
        async updateMany(rawArgs: unknown) {
          const args = rawArgs as {
            where: {
              id: string;
              publicationStatus?: string;
              publicationLockOwner?: string;
              OR?: Array<Record<string, unknown>>;
            };
            data: Record<string, unknown>;
          };
          const rec = [...state.results.values()].find(
            (r) => r.id === args.where.id
          );
          if (!rec) return { count: 0 };
          if (
            args.where.publicationStatus &&
            rec.publicationStatus !== args.where.publicationStatus
          ) {
            return { count: 0 };
          }
          if (
            args.where.publicationLockOwner &&
            rec.publicationLockOwner !== args.where.publicationLockOwner
          ) {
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
          state.results.set(rec.reviewJobId, next as unknown as ReviewResultRecord);
          return { count: 1 };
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
            const duplicate = state.findings.some(
              (f) =>
                f.reviewResultId === row.reviewResultId &&
                f.findingKey === row.findingKey
            );
            if (duplicate) {
              throw Object.assign(new Error("Unique constraint violation"), {
                code: "P2002"
              });
            }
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
    return client;
  }

  return { state, prisma: makeClient() };
}

const SAMPLE_VULNERABLE_CODE = `export function executeDynamic(userInput: string) {
  return eval(userInput);
}
`;

const SAMPLE_DIFF = `diff --git a/src/handler.ts b/src/handler.ts
index 1111111..2222222 100644
--- a/src/handler.ts
+++ b/src/handler.ts
@@ -1,2 +1,3 @@
 export function executeDynamic(userInput: string) {
+  return eval(userInput);
 }
`;

function makePayload(headSha: string): PrReviewJobPayload {
  return {
    jobType: "pull_request_review",
    deliveryId: `deliv-${headSha.slice(0, 6)}`,
    event: "pull_request",
    action: "opened",
    installationId: 700,
    repositoryId: 800,
    repositoryOwner: "Chandana-2024",
    repositoryName: "reviewpilot",
    pullRequestNumber: 42,
    baseSha: "1111111111111111111111111111111111111111",
    headSha,
    receivedAt: new Date().toISOString()
  };
}

function makeGitHubFactory(overrides?: {
  initialHeadSha?: string;
  postAnalysisHeadSha?: string;
  prState?: "open" | "closed";
  diff?: string;
  files?: Record<string, string | null>;
  getPullRequestError?: unknown;
  getDiffError?: unknown;
}): GitHubClientFactoryLike {
  let prCalls = 0;
  const client: GitHubInstallationClient = {
    installationId: 700,
    async getInstallation() {
      return {
        id: 700,
        accountLogin: "Chandana-2024",
        accountType: "User",
        permissions: { pull_requests: "read" }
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
      if (overrides?.getPullRequestError) {
        throw overrides.getPullRequestError;
      }
      prCalls += 1;
      const sha =
        prCalls === 1
          ? (overrides?.initialHeadSha ??
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
          : (overrides?.postAnalysisHeadSha ??
            overrides?.initialHeadSha ??
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      return {
        id: 900,
        number: pullNumber,
        title: "Test PR",
        state: overrides?.prState ?? "open",
        draft: false,
        baseSha: "1111111111111111111111111111111111111111",
        headSha: sha,
        baseRef: "main",
        headRef: "feat/worker",
        changedFiles: 1,
        additions: 1,
        deletions: 0
      };
    },
    async getPullRequestHeadSha(owner, repo, pullNumber) {
      const pr = await this.getPullRequest(owner, repo, pullNumber);
      return {
        headSha: pr.headSha,
        baseSha: pr.baseSha,
        state: pr.state
      };
    },
    async getPullRequestDiff() {
      if (overrides?.getDiffError) {
        throw overrides.getDiffError;
      }
      return overrides?.diff ?? SAMPLE_DIFF;
    },
    async getFileContentAtSha(_owner, _repo, filePath) {
      if (overrides?.files && filePath in overrides.files) {
        return overrides.files[filePath] ?? null;
      }
      if (filePath === "src/handler.ts") {
        return SAMPLE_VULNERABLE_CODE;
      }
      return null;
    },
    async listPullRequestReviewComments() {
      return [];
    },
    async createPullRequestReview(_owner, _repo, _pullNumber, params) {
      return { id: "1001", commitId: params.commitId };
    },
    async createPullRequestReviewComment(_owner, _repo, _pullNumber, params) {
      return {
        id: "2001",
        path: params.path,
        line: params.line,
        originalLine: params.line,
        body: params.body,
        commitId: params.commitId,
        userLogin: "reviewpilot[bot]"
      };
    },
    async updatePullRequestReviewComment(_owner, _repo, commentId, body) {
      return {
        id: commentId,
        path: "src/handler.ts",
        line: 2,
        originalLine: 2,
        body,
        commitId: null,
        userLogin: "reviewpilot[bot]"
      };
    },
    async deletePullRequestReviewComment() {},
    async listIssueComments() {
      return [];
    },
    async createIssueComment(_owner, _repo, _issueNumber, body) {
      return { id: "3001", body, userLogin: "reviewpilot[bot]" };
    },
    async updateIssueComment(_owner, _repo, commentId, body) {
      return { id: commentId, body, userLogin: "reviewpilot[bot]" };
    }
  };

  return {
    forInstallation() {
      return client;
    }
  };
}

describe("Background PR Review Worker & Result Persistence (mocked)", () => {
  it("rejects invalid worker payloads with PermanentJobError", async () => {
    const db = createWorkerMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const processor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: makeGitHubFactory(),
      aiReviewer: null
    });

    await expect(
      processor.processPullRequestReview({ invalid: true } as never, {
        jobId: "bad",
        attemptsMade: 0
      })
    ).rejects.toThrow(PermanentJobError);
  });

  it("executes Phase 2 reviewRepositoryDiff, persists ReviewResult + ReviewFinding, and marks job COMPLETED", async () => {
    const db = createWorkerMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const payload = makePayload(sha);
    const jobId = buildPrReviewJobId(payload);

    await persistence.reviewJobs.create({
      jobId,
      installationId: payload.installationId,
      repositoryId: payload.repositoryId,
      repositoryOwner: payload.repositoryOwner,
      repositoryName: payload.repositoryName,
      pullRequestNumber: payload.pullRequestNumber,
      baseSha: payload.baseSha,
      headSha: payload.headSha,
      status: "QUEUED"
    });

    const processor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: makeGitHubFactory({ initialHeadSha: sha }),
      aiReviewer: null,
      reviewOptions: { enableTypeCheck: false, enableAstContext: false }
    });

    await processor.processPullRequestReview(payload, {
      jobId,
      attemptsMade: 0
    });

    const savedJob = db.state.jobs.get(jobId)!;
    expect(savedJob.status).toBe("COMPLETED");
    expect(savedJob.completedAt).toBeInstanceOf(Date);

    const savedResult = db.state.results.get(savedJob.id)!;
    expect(savedResult).toBeDefined();
    expect(savedResult.headSha).toBe(sha);
    expect(savedResult.aiReviewStatus).toBe("skipped");
    expect(savedResult.totalFindingsCount).toBeGreaterThan(0);
    expect(savedResult.codeStrengthScore).toBeLessThan(100);

    const savedFindings = db.state.findings.filter(
      (f) => f.reviewResultId === savedResult.id
    );
    expect(savedFindings.length).toBeGreaterThan(0);
    expect(
      savedFindings.some(
        (f) =>
          f.filePath === "src/handler.ts" &&
          f.lineNumber === 2 &&
          /eval/i.test(f.title + f.ruleId + f.description)
      )
    ).toBe(true);

    // Re-running the same completed job is idempotent and creates zero duplicate findings
    await processor.processPullRequestReview(payload, {
      jobId,
      attemptsMade: 0
    });
    expect(db.state.findings.length).toBe(savedFindings.length);
  });

  it("handles temporary AI provider unavailability gracefully and still persists deterministic findings", async () => {
    const db = createWorkerMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const payload = makePayload(sha);
    const jobId = buildPrReviewJobId(payload);

    await persistence.reviewJobs.create({
      jobId,
      installationId: payload.installationId,
      repositoryId: payload.repositoryId,
      repositoryOwner: payload.repositoryOwner,
      repositoryName: payload.repositoryName,
      pullRequestNumber: payload.pullRequestNumber,
      baseSha: payload.baseSha,
      headSha: payload.headSha,
      status: "QUEUED"
    });

    const processor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: makeGitHubFactory({ initialHeadSha: sha }),
      aiReviewer: async () => ({
        status: "unavailable",
        findings: [],
        message: "Groq API rate limit exceeded"
      }),
      reviewOptions: { enableTypeCheck: false, enableAstContext: false }
    });

    await processor.processPullRequestReview(payload, {
      jobId,
      attemptsMade: 0
    });

    const savedJob = db.state.jobs.get(jobId)!;
    const savedResult = db.state.results.get(savedJob.id)!;
    expect(savedJob.status).toBe("COMPLETED");
    expect(savedResult.aiReviewStatus).toBe("unavailable");
    expect(savedResult.totalFindingsCount).toBeGreaterThan(0);
  });

  it("skips stale SHA before analysis and never overwrites newer PR revision results", async () => {
    const db = createWorkerMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const oldSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const newSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    const oldPayload = makePayload(oldSha);
    const oldJobId = buildPrReviewJobId(oldPayload);

    await persistence.reviewJobs.create({
      jobId: oldJobId,
      installationId: oldPayload.installationId,
      repositoryId: oldPayload.repositoryId,
      repositoryOwner: oldPayload.repositoryOwner,
      repositoryName: oldPayload.repositoryName,
      pullRequestNumber: oldPayload.pullRequestNumber,
      baseSha: oldPayload.baseSha,
      headSha: oldSha,
      status: "QUEUED"
    });

    // Case 1: Live PR on GitHub already moved to newSha before analysis
    const processor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: makeGitHubFactory({ initialHeadSha: newSha }),
      aiReviewer: null
    });

    await processor.processPullRequestReview(oldPayload, {
      jobId: oldJobId,
      attemptsMade: 0
    });

    expect(db.state.jobs.get(oldJobId)?.status).toBe("SUPERSEDED");
    expect(db.state.results.size).toBe(0);
  });

  it("discards stale SHA detected after analysis and prevents older job from overwriting newer DB result", async () => {
    const db = createWorkerMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const oldSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const newSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    const oldPayload = makePayload(oldSha);
    const newPayload = makePayload(newSha);
    const oldJobId = buildPrReviewJobId(oldPayload);
    const newJobId = buildPrReviewJobId(newPayload);

    await persistence.reviewJobs.create({
      jobId: oldJobId,
      installationId: 700,
      repositoryId: 800,
      repositoryOwner: "Chandana-2024",
      repositoryName: "reviewpilot",
      pullRequestNumber: 42,
      baseSha: oldPayload.baseSha,
      headSha: oldSha,
      status: "QUEUED"
    });

    // Case 2: Head SHA changes mid-analysis -> discarded before DB write
    const midRaceProcessor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: makeGitHubFactory({
        initialHeadSha: oldSha,
        postAnalysisHeadSha: newSha
      }),
      aiReviewer: null,
      reviewOptions: { enableTypeCheck: false, enableAstContext: false }
    });

    await midRaceProcessor.processPullRequestReview(oldPayload, {
      jobId: oldJobId,
      attemptsMade: 0
    });
    expect(db.state.jobs.get(oldJobId)?.status).toBe("SUPERSEDED");
    expect(db.state.results.size).toBe(0);

    // Case 3: Older job reaches DB transaction after a newer job already completed -> DB blocks overwrite
    const oldJob2 = await persistence.reviewJobs.create({
      jobId: `${oldJobId}-race`,
      installationId: 700,
      repositoryId: 800,
      repositoryOwner: "Chandana-2024",
      repositoryName: "reviewpilot",
      pullRequestNumber: 42,
      baseSha: oldPayload.baseSha,
      headSha: oldSha,
      status: "PROCESSING"
    });
    const newJob = await persistence.reviewJobs.create({
      jobId: newJobId,
      installationId: 700,
      repositoryId: 800,
      repositoryOwner: "Chandana-2024",
      repositoryName: "reviewpilot",
      pullRequestNumber: 42,
      baseSha: newPayload.baseSha,
      headSha: newSha,
      status: "PROCESSING"
    });

    // Newer job finishes first
    const newerProcessor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: makeGitHubFactory({ initialHeadSha: newSha }),
      aiReviewer: null,
      reviewOptions: { enableTypeCheck: false, enableAstContext: false }
    });
    await newerProcessor.processPullRequestReview(newPayload, {
      jobId: newJobId,
      attemptsMade: 0
    });
    expect(db.state.jobs.get(newJobId)?.status).toBe("COMPLETED");
    const newerResultId = db.state.results.get(newJob.id)!.id;

    // Older job tries to persist directly -> blocked atomically inside transaction
    const riskAssessment = calculatePrRisk([]);
    const codeStrength = calculateCodeStrength([]);
    const dummyReview = {
      repositoryId: "Chandana-2024/reviewpilot",
      pullRequestId: 42,
      baseSha: oldPayload.baseSha,
      headSha: oldSha,
      reviewMode: "changed-lines" as const,
      diffStats: { filesChanged: 0, additions: 0, deletions: 0 },
      fileStatuses: [],
      skippedFiles: [],
      analyzerStatuses: [],
      contextSummaries: [],
      findings: [],
      allFindings: [],
      preExistingFindingsCount: 0,
      summary: "stale",
      prRisk: riskAssessment.level,
      riskAssessment,
      codeStrength,
      findingStats: {
        totalCount: 0,
        presentedCount: 0,
        omittedCount: 0,
        maxComments: 25,
        truncated: false,
        filteredByConfidenceCount: 0,
        duplicatesRemovedCount: 0
      },
      aiReviewStatus: "skipped" as const,
      aiReviewMessage: "skipped",
      limitations: []
    };

    const outcome = await persistence.reviewResults.persistResultAndCompleteJob({
      jobId: oldJob2.jobId,
      installationId: 700,
      repositoryId: 800,
      pullRequestNumber: 42,
      headSha: oldSha,
      review: dummyReview
    });

    expect(outcome.stale).toBe(true);
    expect(outcome.persisted).toBe(false);
    expect(db.state.jobs.get(oldJob2.jobId)?.status).toBe("SUPERSEDED");
    expect(db.state.results.get(newJob.id)?.id).toBe(newerResultId);
    expect(db.state.results.has(oldJob2.id)).toBe(false);
  });

  it("orders jobs deterministically on equal JS millisecond timestamps during claim and persistence", async () => {
    const db = createWorkerMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sameMs = new Date("2026-12-09T12:00:00.000Z");
    const oldSha = "1111111111111111111111111111111111111111";
    const newSha = "2222222222222222222222222222222222222222";

    const oldPayload = makePayload(oldSha);
    const newPayload = makePayload(newSha);
    const oldJobId = buildPrReviewJobId(oldPayload);
    const newJobId = buildPrReviewJobId(newPayload);

    // Insert both jobs with the exact same millisecond timestamp (and give oldJob a lexicographically higher id to verify sequence tie-breaker).
    const oldCreated = await persistence.reviewJobs.create({
      jobId: oldJobId,
      installationId: 700,
      repositoryId: 800,
      repositoryOwner: "Chandana-2024",
      repositoryName: "reviewpilot",
      pullRequestNumber: 42,
      baseSha: oldPayload.baseSha,
      headSha: oldSha,
      status: "QUEUED"
    });
    const newCreated = await persistence.reviewJobs.create({
      jobId: newJobId,
      installationId: 700,
      repositoryId: 800,
      repositoryOwner: "Chandana-2024",
      repositoryName: "reviewpilot",
      pullRequestNumber: 42,
      baseSha: newPayload.baseSha,
      headSha: newSha,
      status: "QUEUED"
    });
    db.state.jobs.set(oldJobId, {
      ...oldCreated,
      id: "zzz-old-id",
      createdAt: sameMs,
      sequence: 1
    });
    db.state.jobs.set(newJobId, {
      ...newCreated,
      id: "aaa-new-id",
      createdAt: sameMs,
      sequence: 2
    });

    // 1. Claiming older job sees newer job (sequence 2 > sequence 1) at equal ms and marks older job SUPERSEDED
    const oldClaim = await persistence.reviewJobs.claimForProcessing({
      jobId: oldJobId,
      expectedHeadSha: oldSha
    });
    expect(oldClaim.claimed).toBe(false);
    expect(oldClaim.reason).toBe("stale_head_sha");
    expect(db.state.jobs.get(oldJobId)?.status).toBe("SUPERSEDED");

    // 2. Newer job is NOT falsely marked SUPERSEDED despite identical createdAt and smaller lexical id
    const newClaim = await persistence.reviewJobs.claimForProcessing({
      jobId: newJobId,
      expectedHeadSha: newSha
    });
    expect(newClaim.claimed).toBe(true);
    expect(db.state.jobs.get(newJobId)?.status).toBe("PROCESSING");

    // 3. Even if an older in-flight job attempts to persist directly after newer job exists at same ms, DB blocks overwrite
    db.state.jobs.set(oldJobId, {
      ...db.state.jobs.get(oldJobId)!,
      status: "PROCESSING"
    });
    const riskAssessment = calculatePrRisk([]);
    const codeStrength = calculateCodeStrength([]);
    const oldPersist = await persistence.reviewResults.persistResultAndCompleteJob({
      jobId: oldJobId,
      installationId: 700,
      repositoryId: 800,
      pullRequestNumber: 42,
      headSha: oldSha,
      review: {
        repositoryId: "Chandana-2024/reviewpilot",
        pullRequestId: 42,
        baseSha: oldPayload.baseSha,
        headSha: oldSha,
        reviewMode: "changed-lines",
        diffStats: { filesChanged: 0, additions: 0, deletions: 0 },
        fileStatuses: [],
        skippedFiles: [],
        analyzerStatuses: [],
        contextSummaries: [],
        findings: [],
        allFindings: [],
        preExistingFindingsCount: 0,
        summary: "old",
        prRisk: riskAssessment.level,
        riskAssessment,
        codeStrength,
        findingStats: {
          totalCount: 0,
          presentedCount: 0,
          omittedCount: 0,
          maxComments: 25,
          truncated: false,
          filteredByConfidenceCount: 0,
          duplicatesRemovedCount: 0
        },
        aiReviewStatus: "skipped",
        aiReviewMessage: "skipped",
        limitations: []
      }
    });
    expect(oldPersist.stale).toBe(true);
    expect(oldPersist.persisted).toBe(false);
    expect(db.state.jobs.get(oldJobId)?.status).toBe("SUPERSEDED");

    // 4. Newer job persists cleanly and completes
    const newProcessor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: makeGitHubFactory({ initialHeadSha: newSha }),
      aiReviewer: null,
      reviewOptions: { enableTypeCheck: false, enableAstContext: false }
    });
    await newProcessor.processPullRequestReview(newPayload, {
      jobId: newJobId,
      attemptsMade: 0
    });
    expect(db.state.jobs.get(newJobId)?.status).toBe("COMPLETED");
    expect(db.state.results.get("aaa-new-id")?.headSha).toBe(newSha);
    expect(db.state.results.size).toBe(1);

    // 5. Older job cannot overwrite the already-completed newer result at the same ms either
    db.state.jobs.set(oldJobId, {
      ...db.state.jobs.get(oldJobId)!,
      status: "PROCESSING"
    });
    const oldAfterNewOutcome =
      await persistence.reviewResults.persistResultAndCompleteJob({
        jobId: oldJobId,
        installationId: 700,
        repositoryId: 800,
        pullRequestNumber: 42,
        headSha: oldSha,
        review: {
          repositoryId: "Chandana-2024/reviewpilot",
          pullRequestId: 42,
          baseSha: oldPayload.baseSha,
          headSha: oldSha,
          reviewMode: "changed-lines",
          diffStats: { filesChanged: 0, additions: 0, deletions: 0 },
          fileStatuses: [],
          skippedFiles: [],
          analyzerStatuses: [],
          contextSummaries: [],
          findings: [],
          allFindings: [],
          preExistingFindingsCount: 0,
          summary: "old-after-new",
          prRisk: riskAssessment.level,
          riskAssessment,
          codeStrength,
          findingStats: {
            totalCount: 0,
            presentedCount: 0,
            omittedCount: 0,
            maxComments: 25,
            truncated: false,
            filteredByConfidenceCount: 0,
            duplicatesRemovedCount: 0
          },
          aiReviewStatus: "skipped",
          aiReviewMessage: "skipped",
          limitations: []
        }
      });
    expect(oldAfterNewOutcome.stale).toBe(true);
    expect(db.state.results.get("aaa-new-id")?.headSha).toBe(newSha);
    expect(db.state.results.has("zzz-old-id")).toBe(false);
  });

  it("distinguishes permanent GitHub 404 failures from transient rate-limit and DB failures", async () => {
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const payload = makePayload(sha);
    const jobId = buildPrReviewJobId(payload);

    // 1. Permanent GitHub 404 -> PermanentJobError + DB FAILED immediately
    {
      const db = createWorkerMockPrisma();
      const persistence = createPersistenceUnit(db.prisma);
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
        githubClientFactory: makeGitHubFactory({
          getPullRequestError: new GitHubApiError({
            message: "Not Found",
            status: 404,
            code: "NOT_FOUND"
          })
        }),
        aiReviewer: null
      });

      await expect(
        processor.processPullRequestReview(payload, { jobId, attemptsMade: 0 })
      ).rejects.toThrow(PermanentJobError);
      expect(db.state.jobs.get(jobId)?.status).toBe("FAILED");
      expect(db.state.jobs.get(jobId)?.errorCode).toBe("GITHUB_NOT_FOUND");
    }

    // 2. Transient GitHub rate limit -> NOT PermanentJobError, does not mark COMPLETED
    {
      const db = createWorkerMockPrisma();
      const persistence = createPersistenceUnit(db.prisma);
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
        githubClientFactory: makeGitHubFactory({
          getPullRequestError: new GitHubApiError({
            message: "Rate limited",
            status: 429,
            code: "RATE_LIMITED"
          })
        }),
        aiReviewer: null,
        maxAttempts: 3
      });

      const promise = processor.processPullRequestReview(payload, {
        jobId,
        attemptsMade: 0
      });
      await expect(promise).rejects.toThrow(/Rate limited/);
      await expect(promise).rejects.not.toBeInstanceOf(PermanentJobError);
      expect(db.state.jobs.get(jobId)?.status).toBe("PROCESSING");
    }

    // 3. Database persistence failure -> throws transient error and never marks COMPLETED
    {
      const db = createWorkerMockPrisma({ failPersist: true });
      const persistence = createPersistenceUnit(db.prisma);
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
        githubClientFactory: makeGitHubFactory({ initialHeadSha: sha }),
        aiReviewer: null,
        maxAttempts: 3,
        reviewOptions: { enableTypeCheck: false, enableAstContext: false }
      });

      await expect(
        processor.processPullRequestReview(payload, { jobId, attemptsMade: 0 })
      ).rejects.toThrow(/Failed to persist review result/);
      expect(db.state.jobs.get(jobId)?.status).not.toBe("COMPLETED");
    }
  });

  it("supports graceful shutdown on SIGTERM/SIGINT across dispatcher, BullMQ workers, Redis, and Prisma", async () => {
    const db = createWorkerMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const disconnectSpy = vi.spyOn(db.prisma, "$disconnect");
    const closedWorkers: string[] = [];
    const redisClients: RedisLike[] = [];

    const cfg = loadQueueConfigFromEnv({ REDIS_URL: "redis://127.0.0.1:6379" })!;
    const queueManager = createReviewQueueManager(cfg, {
      redisClientFactory: () => {
        const client: RedisLike = {
          status: "ready",
          async connect() {},
          async ping() {
            return "PONG";
          },
          async quit() {
            client.status = "end";
            return "OK";
          },
          disconnect() {
            client.status = "end";
          },
          on() {
            return client;
          }
        };
        redisClients.push(client);
        return client;
      },
      queueFactory: <T = ReviewPilotJobPayload>(queueName: string) =>
        ({
          name: queueName,
          async getJob() {
            return null;
          },
          async add(name, data, opts) {
            return {
              id: opts?.jobId ?? name,
              name,
              data: data as unknown as T,
              attemptsMade: 0
            } as BullJobLike<T>;
          },
          async close() {}
        }) as BullQueueLike<T>,
      workerFactory: (queueName) =>
        ({
          async close() {
            closedWorkers.push(queueName);
          },
          on() {
            return this;
          }
        }) as BullWorkerLike
    });

    const fakeProcess = new EventEmitter() as unknown as Pick<
      NodeJS.Process,
      "on" | "off"
    >;

    const handle = await startWorkerRuntime({
      env: {
        REDIS_URL: "redis://127.0.0.1:6379",
        OUTBOX_POLL_INTERVAL_MS: "5000",
        WORKER_CONCURRENCY: "2"
      },
      persistence,
      queueManager,
      githubClientFactory: makeGitHubFactory(),
      aiReviewer: null,
      processRef: fakeProcess,
      registerSignalHandlers: true,
      logger: { info() {}, warn() {}, error() {} }
    });

    // Trigger SIGTERM and allow shutdown to complete
    (fakeProcess as unknown as EventEmitter).emit("SIGTERM");
    await handle.shutdown("SIGTERM");
    await queueManager.close();
    await persistence.close();

    expect(closedWorkers).toContain(cfg.reviewQueueName);
    expect(closedWorkers).toContain(cfg.lifecycleQueueName);
    expect(redisClients.every((c) => c.status === "end")).toBe(true);
    expect(disconnectSpy).toHaveBeenCalled();
  });

  // Ensure DatabaseUnavailableError redacts DB passwords cleanly
  it("never exposes database credentials in DatabaseUnavailableError", () => {
    const err = new DatabaseUnavailableError(
      "connect failed postgresql://admin:superSecretDb99@db.host:5432/reviewpilot"
    );
    expect(err.message).not.toContain("superSecretDb99");
  });

  it("returns undefined for createGroqDiffAiReviewer when GROQ_API_KEY is missing", () => {
    expect(createGroqDiffAiReviewer({ apiKey: "" })).toBeUndefined();
    expect(createGroqDiffAiReviewer({ apiKey: "   " })).toBeUndefined();
  });

  it("skips test files and oversized files in createGroqDiffAiReviewer and enforces per-PR AI budget + 429 circuit breaker", async () => {
    const makeAiRequest = (filename: string, code: string) => ({
      filename,
      code,
      changedFile: {
        oldPath: null,
        newPath: filename,
        path: filename,
        changeType: "added" as const,
        isBinary: false,
        isEmpty: false,
        addedLines: [1],
        deletedLines: [],
        hunks: [],
        rawHeader: []
      },
      contextPackage: {
        targetFilePath: filename,
        tokenBudget: 1000,
        estimatedTokens: 0,
        estimatorName: "test",
        redactedSecretsCount: 0,
        included: [],
        excluded: []
      }
    });

    const reviewer = createGroqDiffAiReviewer({ apiKey: "gsk_test_budget" })!;

    const testSkip = await reviewer(
      makeAiRequest("apps/api/src/__tests__/sample.test.ts", "eval('x');")
    );
    expect(testSkip.status).toBe("skipped");

    const largeSkip = await reviewer(
      makeAiRequest("src/huge.ts", "a".repeat(40_000))
    );
    expect(largeSkip.status).toBe("skipped");

    let calls = 0;
    const inner = vi.fn(async () => {
      calls += 1;
      if (calls === 2) {
        return {
          status: "unavailable" as const,
          findings: [],
          message: "429 Rate limit reached"
        };
      }
      return { status: "completed" as const, findings: [], message: "ok" };
    });

    const budgeted = createPrBudgetedAiReviewer(inner, { maxFilesPerPr: 5 });

    const r1 = await budgeted(makeAiRequest("src/a.ts", "const x = 1;"));
    const r2 = await budgeted(makeAiRequest("src/b.ts", "const x = 1;"));
    const r3 = await budgeted(makeAiRequest("src/c.ts", "const x = 1;"));
    expect(r1.status).toBe("completed");
    expect(r2.status).toBe("unavailable");
    expect(r3.status).toBe("unavailable");
    expect(inner).toHaveBeenCalledTimes(2); // Short-circuited 3rd call after 429

    const capInner = vi.fn(async () => ({
      status: "completed" as const,
      findings: [],
      message: "ok"
    }));
    const capped = createPrBudgetedAiReviewer(capInner, { maxFilesPerPr: 1 });
    expect(
      (await capped(makeAiRequest("src/1.ts", "const x = 1;"))).status
    ).toBe("completed");
    expect(
      (await capped(makeAiRequest("src/2.ts", "const x = 1;"))).status
    ).toBe("skipped");
    expect(capInner).toHaveBeenCalledTimes(1);
  });

  it("prioritizes non-test JS/TS files in loadPrSnapshot so large PRs never drop source files", async () => {
    const diff = [
      "diff --git a/docs/guide.md b/docs/guide.md",
      "--- a/docs/guide.md",
      "+++ b/docs/guide.md",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "diff --git a/src/__tests__/a.test.ts b/src/__tests__/a.test.ts",
      "--- a/src/__tests__/a.test.ts",
      "+++ b/src/__tests__/a.test.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "diff --git a/reviewpilot-webhook-test.ts b/reviewpilot-webhook-test.ts",
      "--- a/reviewpilot-webhook-test.ts",
      "+++ b/reviewpilot-webhook-test.ts",
      "@@ -1 +1 @@",
      "-a",
      "+eval('x');"
    ].join("\n");

    const factory = makeGitHubFactory({
      files: {
        "docs/guide.md": "# Guide",
        "src/__tests__/a.test.ts": "test('x', () => {});",
        "reviewpilot-webhook-test.ts": "eval('x');"
      },
      diff
    });
    const gh = factory.forInstallation(700);

    const snapshot = await loadPrSnapshot(
      gh,
      {
        owner: "Chandana-2024",
        repo: "reviewpilot",
        pullNumber: 42,
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      },
      { maxFiles: 1 }
    );

    expect(Object.keys(snapshot.files)).toEqual([
      "reviewpilot-webhook-test.ts"
    ]);
  });

  it("validates worker analyzer config and loads explicit opt-in defaults safely from env", () => {
    const defaults = loadWorkerAnalyzersConfigFromEnv({});
    expect(defaults).toEqual({
      semgrep: { enabled: false },
      gitleaks: { enabled: false },
      npmAudit: { enabled: false, offline: true },
      osvScanner: { enabled: false, offline: true }
    });

    const configured = loadWorkerAnalyzersConfigFromEnv({
      REVIEW_ENABLE_SEMGREP: "true",
      REVIEW_ENABLE_GITLEAKS: "1",
      REVIEW_ENABLE_NPM_AUDIT: "false",
      REVIEW_ENABLE_OSV_SCANNER: "true",
      REVIEW_ANALYZER_TIMEOUT_MS: "25000",
      REVIEW_SEMGREP_CONFIG: "p/security-audit",
      REVIEW_NPM_AUDIT_OFFLINE: "true",
      REVIEW_OSV_SCANNER_OFFLINE: "1"
    });
    expect(configured).toEqual({
      semgrep: { enabled: true, configRef: "p/security-audit", timeoutMs: 25000 },
      gitleaks: { enabled: true, timeoutMs: 25000 },
      npmAudit: { enabled: false, offline: true, timeoutMs: 25000 },
      osvScanner: { enabled: true, offline: true, timeoutMs: 25000 }
    });

    expect(() =>
      loadWorkerAnalyzersConfigFromEnv({ REVIEW_ENABLE_SEMGREP: "maybe" })
    ).toThrow(/Invalid boolean/i);
    expect(() =>
      loadWorkerAnalyzersConfigFromEnv({ REVIEW_ANALYZER_TIMEOUT_MS: "50" })
    ).toThrow(/Invalid timeout/i);
    expect(() =>
      validateWorkerAnalyzersConfig({
        semgrep: { enabled: true, executable: "/bin/sh" }
      })
    ).toThrow(/allow-listed/i);
    expect(() =>
      validateWorkerAnalyzersConfig({
        semgrep: { enabled: true, configRef: "--exec=whoami" }
      })
    ).toThrow(/configRef/i);
    expect(() =>
      validateWorkerAnalyzersConfig({
        npmAudit: { enabled: true, timeoutMs: 999_999 }
      })
    ).toThrow(/Invalid worker analyzer configuration/i);
  });

  it("keeps all external scanners skipped by default and ignores runners unless explicitly opted in", async () => {
    const db = createWorkerMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const payload = makePayload(sha);
    await persistence.reviewJobs.create({
      jobId: buildPrReviewJobId(payload),
      installationId: payload.installationId,
      repositoryId: payload.repositoryId,
      repositoryOwner: payload.repositoryOwner,
      repositoryName: payload.repositoryName,
      pullRequestNumber: payload.pullRequestNumber,
      baseSha: payload.baseSha,
      headSha: payload.headSha,
      status: "QUEUED"
    });

    const unusedRunner: CommandRunner = vi.fn(async () => ({
      exitCode: 0,
      stdout: "[]",
      stderr: "",
      timedOut: false,
      notFound: false
    }));
    const infoLogs: Array<{ meta: Record<string, unknown>; message: string }> =
      [];
    const baseFactory = makeGitHubFactory({ initialHeadSha: sha });
    const baseClient = baseFactory.forInstallation(700);
    const requestedPaths: string[] = [];
    const checkConclusions: Array<{
      conclusion: string;
      title: string;
      summary: string;
    }> = [];
    const summaryBodies: string[] = [];

    const client: GitHubInstallationClient = {
      ...baseClient,
      async getFileContentAtSha(owner, repo, filePath, ref) {
        requestedPaths.push(filePath);
        return baseClient.getFileContentAtSha(owner, repo, filePath, ref);
      },
      async startReviewCheckRun() {
        return 10;
      },
      async completeReviewCheckRun(_o, _r, _id, params) {
        checkConclusions.push(params);
      },
      async createIssueComment(_o, _r, _n, body) {
        summaryBodies.push(body);
        return { id: "3001", body, userLogin: "reviewpilot[bot]" };
      }
    };

    const processor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: { forInstallation: () => client },
      aiReviewer: null,
      logger: {
        info: (meta, message) => infoLogs.push({ meta, message })
      },
      reviewOptions: {
        enableTypeCheck: false,
        enableAstContext: false,
        analyzers: {
          semgrep: { enabled: false, runner: unusedRunner },
          gitleaks: { runner: unusedRunner },
          npmAudit: { enabled: false, runner: unusedRunner },
          osvScanner: { runner: unusedRunner }
        }
      }
    });

    await processor.processPullRequestReview(payload, {
      jobId: buildPrReviewJobId(payload),
      attemptsMade: 0
    });

    expect(unusedRunner).not.toHaveBeenCalled();
    expect(requestedPaths).not.toContain("package.json");
    expect(requestedPaths).not.toContain("package-lock.json");
    const completionLog = infoLogs.find((l) =>
      Array.isArray(l.meta.scannerStatuses)
    );
    expect(completionLog?.meta.scannerStatuses).toEqual([
      { analyzer: "semgrep", status: "skipped", findingCount: 0 },
      { analyzer: "gitleaks", status: "skipped", findingCount: 0 },
      { analyzer: "npm-audit", status: "skipped", findingCount: 0 },
      { analyzer: "osv-scanner", status: "skipped", findingCount: 0 }
    ]);
    expect(summaryBodies[0]).toContain("Security & Dependency Scanners:");
    expect(checkConclusions[0]?.conclusion).toBe("failure");
  });

  it("passes enabled scanners (including dependency manifests/lockfiles on lockfile-only PRs) into reviewRepositoryDiff and reports completed statuses", async () => {
    const db = createWorkerMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const payload = makePayload(sha);
    const jobId = buildPrReviewJobId(payload);
    await persistence.reviewJobs.create({
      jobId,
      installationId: payload.installationId,
      repositoryId: payload.repositoryId,
      repositoryOwner: payload.repositoryOwner,
      repositoryName: payload.repositoryName,
      pullRequestNumber: payload.pullRequestNumber,
      baseSha: payload.baseSha,
      headSha: payload.headSha,
      status: "QUEUED"
    });

    const lockfileDiff = [
      "diff --git a/package-lock.json b/package-lock.json",
      "--- a/package-lock.json",
      "+++ b/package-lock.json",
      "@@ -1,2 +1,3 @@",
      ' {"name":"demo",',
      '+ "lockfileVersion":3',
      " }"
    ].join("\n");

    const semgrepRunner: CommandRunner = vi.fn(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ results: [] }),
      stderr: "",
      timedOut: false,
      notFound: false
    }));
    const gitleaksRunner: CommandRunner = vi.fn(async () => ({
      exitCode: 0,
      stdout: "[]",
      stderr: "",
      timedOut: false,
      notFound: false
    }));
    const npmAuditRunner: CommandRunner = vi.fn(async () => ({
      exitCode: 1,
      stdout: JSON.stringify({
        vulnerabilities: {
          lodash: {
            name: "lodash",
            severity: "high",
            range: "<4.17.21",
            via: [
              {
                name: "lodash",
                title: "Prototype Pollution in lodash",
                url: "https://github.com/advisories/GHSA-jf85-cpcp-j695"
              }
            ]
          }
        }
      }),
      stderr: "",
      timedOut: false,
      notFound: false
    }));
    const osvRunner: CommandRunner = vi.fn(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ results: [] }),
      stderr: "",
      timedOut: false,
      notFound: false
    }));

    const baseFactory = makeGitHubFactory({
      initialHeadSha: sha,
      diff: lockfileDiff,
      files: {
        "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
        "package-lock.json": JSON.stringify({
          name: "demo",
          lockfileVersion: 3
        }),
        ".npmrc": "//registry.npmjs.org/:_authToken=secret-token"
      }
    });
    const baseClient = baseFactory.forInstallation(700);
    const requestedPaths: string[] = [];
    const summaryBodies: string[] = [];
    const infoLogs: Array<{ meta: Record<string, unknown>; message: string }> =
      [];

    const client: GitHubInstallationClient = {
      ...baseClient,
      async getFileContentAtSha(owner, repo, filePath, ref) {
        requestedPaths.push(filePath);
        return baseClient.getFileContentAtSha(owner, repo, filePath, ref);
      },
      async createIssueComment(_o, _r, _n, body) {
        summaryBodies.push(body);
        return { id: "3001", body, userLogin: "reviewpilot[bot]" };
      }
    };

    const processor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: { forInstallation: () => client },
      aiReviewer: null,
      logger: {
        info: (meta, message) => infoLogs.push({ meta, message })
      },
      reviewOptions: {
        enableTypeCheck: false,
        enableAstContext: false,
        analyzers: {
          semgrep: { enabled: true, runner: semgrepRunner },
          gitleaks: { enabled: true, runner: gitleaksRunner },
          npmAudit: { enabled: true, runner: npmAuditRunner },
          osvScanner: { enabled: true, runner: osvRunner }
        }
      }
    });

    await processor.processPullRequestReview(payload, {
      jobId,
      attemptsMade: 0
    });

    expect(requestedPaths).toContain("package.json");
    expect(requestedPaths).toContain("package-lock.json");
    expect(requestedPaths).not.toContain(".npmrc");
    expect(semgrepRunner).toHaveBeenCalledTimes(1);
    expect(gitleaksRunner).toHaveBeenCalledTimes(1);
    expect(npmAuditRunner).toHaveBeenCalledTimes(1);
    expect(osvRunner).toHaveBeenCalledTimes(1);

    const savedJob = db.state.jobs.get(jobId)!;
    expect(savedJob.status).toBe("COMPLETED");
    const saved = await persistence.reviewResults.findWithFindingsByReviewJobId(
      savedJob.id
    );
    expect(
      saved?.findings.some((f) => f.ruleId === "NPM-AUDIT-GHSA-JF85-CPCP-J695")
    ).toBe(true);

    const completionLog = infoLogs.find((l) =>
      Array.isArray(l.meta.scannerStatuses)
    );
    expect(completionLog?.meta.scannerStatuses).toEqual([
      { analyzer: "semgrep", status: "completed", findingCount: 0 },
      { analyzer: "gitleaks", status: "completed", findingCount: 0 },
      { analyzer: "npm-audit", status: "completed", findingCount: 1 },
      { analyzer: "osv-scanner", status: "completed", findingCount: 0 }
    ]);
    expect(summaryBodies[0]).toContain("`semgrep`: `completed`");
    expect(summaryBodies[0]).toContain("`npm-audit`: `completed`");
    expect(summaryBodies[0]).toContain("`osv-scanner`: `completed`");
  });

  it("reports unavailable Docker and failed scanners honestly without a misleading success Check Run", async () => {
    const db = createWorkerMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const payload = makePayload(sha);
    const jobId = buildPrReviewJobId(payload);
    await persistence.reviewJobs.create({
      jobId,
      installationId: payload.installationId,
      repositoryId: payload.repositoryId,
      repositoryOwner: payload.repositoryOwner,
      repositoryName: payload.repositoryName,
      pullRequestNumber: payload.pullRequestNumber,
      baseSha: payload.baseSha,
      headSha: payload.headSha,
      status: "QUEUED"
    });

    const cleanDiff = [
      "diff --git a/src/clean.ts b/src/clean.ts",
      "--- a/src/clean.ts",
      "+++ b/src/clean.ts",
      "@@ -1 +1,2 @@",
      " export const value = 1;",
      "+export const next = value + 1;"
    ].join("\n");

    const unavailableRunner: CommandRunner = vi.fn(async () => ({
      exitCode: null,
      stdout: "",
      stderr: "Cannot connect to the Docker daemon",
      timedOut: false,
      notFound: true
    }));
    const failedRunner: CommandRunner = vi.fn(async () => ({
      exitCode: 2,
      stdout: "",
      stderr: "scanner crashed",
      timedOut: false,
      notFound: false
    }));

    const baseFactory = makeGitHubFactory({
      initialHeadSha: sha,
      diff: cleanDiff,
      files: {
        "src/clean.ts": "export const value = 1;\nexport const next = value + 1;\n"
      }
    });
    const baseClient = baseFactory.forInstallation(700);
    const checkUpdates: Array<{
      conclusion: string;
      title: string;
      summary: string;
    }> = [];
    const summaryBodies: string[] = [];
    const warnings: Array<{ meta: Record<string, unknown>; message: string }> =
      [];

    const client: GitHubInstallationClient = {
      ...baseClient,
      async startReviewCheckRun() {
        return 77;
      },
      async completeReviewCheckRun(_o, _r, _id, params) {
        checkUpdates.push(params);
      },
      async createIssueComment(_o, _r, _n, body) {
        summaryBodies.push(body);
        return { id: "3001", body, userLogin: "reviewpilot[bot]" };
      }
    };

    const processor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: { forInstallation: () => client },
      aiReviewer: null,
      logger: {
        warn: (meta, message) => warnings.push({ meta, message })
      },
      reviewOptions: {
        enableTypeCheck: false,
        enableAstContext: false,
        analyzers: {
          semgrep: { enabled: true, runner: unavailableRunner },
          gitleaks: { enabled: true, runner: failedRunner },
          npmAudit: { enabled: false },
          osvScanner: { enabled: false }
        }
      }
    });

    await processor.processPullRequestReview(payload, {
      jobId,
      attemptsMade: 0
    });

    expect(checkUpdates).toHaveLength(1);
    expect(checkUpdates[0]!.conclusion).toBe("neutral");
    expect(checkUpdates[0]!.title).toContain("2 scanner(s) incomplete");
    expect(checkUpdates[0]!.summary).toContain("semgrep: unavailable");
    expect(checkUpdates[0]!.summary).toContain("gitleaks: failed");
    expect(summaryBodies[0]).toContain("`semgrep`: `unavailable`");
    expect(summaryBodies[0]).toContain("`gitleaks`: `failed`");
    expect(summaryBodies[0]).toContain("Incomplete Scan Warning");
    expect(warnings.some((w) => Array.isArray(w.meta.incompleteScanners))).toBe(
      true
    );
  });

  it("continues review and comment publication when GitHub Check Run creation fails", async () => {
    const db = createWorkerMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const payload = makePayload(sha);
    const jobId = buildPrReviewJobId(payload);
    await persistence.reviewJobs.create({
      jobId,
      installationId: payload.installationId,
      repositoryId: payload.repositoryId,
      repositoryOwner: payload.repositoryOwner,
      repositoryName: payload.repositoryName,
      pullRequestNumber: payload.pullRequestNumber,
      baseSha: payload.baseSha,
      headSha: payload.headSha,
      status: "QUEUED"
    });

    const baseFactory = makeGitHubFactory({
      initialHeadSha: sha,
      diff: [
        "diff --git a/src/example.ts b/src/example.ts",
        "--- a/src/example.ts",
        "+++ b/src/example.ts",
        "@@ -1 +1,2 @@",
        " export const ok = true;",
        "+export const bad = eval('x');"
      ].join("\n"),
      files: {
        "src/example.ts": "export const ok = true;\nexport const bad = eval('x');\n"
      }
    });
    const baseClient = baseFactory.forInstallation(700);
    const summaryBodies: string[] = [];
    const warnings: Array<{ meta: Record<string, unknown>; message: string }> =
      [];
    const completeSpy = vi.fn(async () => {});

    const client: GitHubInstallationClient = {
      ...baseClient,
      async startReviewCheckRun() {
        throw new GitHubApiError({
          message: "Resource not accessible by integration (checks:write)",
          status: 403,
          code: "FORBIDDEN"
        });
      },
      completeReviewCheckRun: completeSpy,
      async createIssueComment(_o, _r, _n, body) {
        summaryBodies.push(body);
        return { id: "4001", body, userLogin: "reviewpilot[bot]" };
      }
    };

    const processor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: { forInstallation: () => client },
      aiReviewer: null,
      logger: {
        warn: (meta, message) => warnings.push({ meta, message })
      },
      reviewOptions: {
        enableTypeCheck: false,
        enableAstContext: false
      }
    });

    await processor.processPullRequestReview(payload, {
      jobId,
      attemptsMade: 0
    });

    const job = await persistence.reviewJobs.findByJobId(jobId);
    expect(job?.status).toBe("COMPLETED");
    expect(summaryBodies).toHaveLength(1);
    expect(completeSpy).not.toHaveBeenCalled();
    expect(
      warnings.some((w) =>
        w.message.includes("Failed to create GitHub Check Run")
      )
    ).toBe(true);
  });

  it("logs a warning without failing a COMPLETED job when Check Run completion fails", async () => {
    const db = createWorkerMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "cccccccccccccccccccccccccccccccccccccccc";
    const payload = makePayload(sha);
    const jobId = buildPrReviewJobId(payload);
    await persistence.reviewJobs.create({
      jobId,
      installationId: payload.installationId,
      repositoryId: payload.repositoryId,
      repositoryOwner: payload.repositoryOwner,
      repositoryName: payload.repositoryName,
      pullRequestNumber: payload.pullRequestNumber,
      baseSha: payload.baseSha,
      headSha: payload.headSha,
      status: "QUEUED"
    });

    const baseFactory = makeGitHubFactory({
      initialHeadSha: sha,
      diff: [
        "diff --git a/src/example.ts b/src/example.ts",
        "--- a/src/example.ts",
        "+++ b/src/example.ts",
        "@@ -1 +1,2 @@",
        " export const ok = true;",
        "+export const next = 1;"
      ].join("\n"),
      files: {
        "src/example.ts": "export const ok = true;\nexport const next = 1;\n"
      }
    });
    const baseClient = baseFactory.forInstallation(700);
    const warnings: Array<{ meta: Record<string, unknown>; message: string }> =
      [];

    const client: GitHubInstallationClient = {
      ...baseClient,
      async startReviewCheckRun() {
        return 88;
      },
      async completeReviewCheckRun() {
        throw new GitHubApiError({
          message: "Checks API temporary outage",
          status: 500,
          code: "API_ERROR"
        });
      },
      async createIssueComment(_o, _r, _n, body) {
        return { id: "4002", body, userLogin: "reviewpilot[bot]" };
      }
    };

    const processor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: { forInstallation: () => client },
      aiReviewer: null,
      logger: {
        warn: (meta, message) => warnings.push({ meta, message })
      },
      reviewOptions: {
        enableTypeCheck: false,
        enableAstContext: false
      }
    });

    await processor.processPullRequestReview(payload, {
      jobId,
      attemptsMade: 0
    });

    const job = await persistence.reviewJobs.findByJobId(jobId);
    expect(job?.status).toBe("COMPLETED");
    expect(
      warnings.some((w) =>
        w.message.includes("Failed to update GitHub Check Run")
      )
    ).toBe(true);
  });

  it("cancels Check Run and marks job SUPERSEDED when PR head SHA changes before comment publication", async () => {
    const db = createWorkerMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const oldSha = "dddddddddddddddddddddddddddddddddddddddd";
    const newSha = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const payload = makePayload(oldSha);
    const jobId = buildPrReviewJobId(payload);
    await persistence.reviewJobs.create({
      jobId,
      installationId: payload.installationId,
      repositoryId: payload.repositoryId,
      repositoryOwner: payload.repositoryOwner,
      repositoryName: payload.repositoryName,
      pullRequestNumber: payload.pullRequestNumber,
      baseSha: payload.baseSha,
      headSha: oldSha,
      status: "QUEUED"
    });

    const baseFactory = makeGitHubFactory({
      initialHeadSha: oldSha,
      diff: [
        "diff --git a/src/example.ts b/src/example.ts",
        "--- a/src/example.ts",
        "+++ b/src/example.ts",
        "@@ -1 +1,2 @@",
        " export const ok = true;",
        "+export const bad = eval('x');"
      ].join("\n"),
      files: {
        "src/example.ts": "export const ok = true;\nexport const bad = eval('x');\n"
      }
    });
    const baseClient = baseFactory.forInstallation(700);
    let headShaChecks = 0;
    const checkUpdates: Array<{
      conclusion: string;
      title: string;
      summary: string;
    }> = [];
    const createCommentSpy = vi.fn(async () => ({
      id: "5001",
      body: "should not post",
      userLogin: "reviewpilot[bot]"
    }));

    const client: GitHubInstallationClient = {
      ...baseClient,
      async getPullRequestHeadSha() {
        headShaChecks += 1;
        return {
          headSha: headShaChecks >= 2 ? newSha : oldSha,
          baseSha: payload.baseSha,
          state: "open"
        };
      },
      async startReviewCheckRun() {
        return 99;
      },
      async completeReviewCheckRun(_o, _r, _id, params) {
        checkUpdates.push(params);
      },
      createIssueComment: createCommentSpy
    };

    const processor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: { forInstallation: () => client },
      aiReviewer: null,
      reviewOptions: {
        enableTypeCheck: false,
        enableAstContext: false
      }
    });

    await processor.processPullRequestReview(payload, {
      jobId,
      attemptsMade: 0
    });

    const job = await persistence.reviewJobs.findByJobId(jobId);
    expect(job?.status).toBe("SUPERSEDED");
    expect(createCommentSpy).not.toHaveBeenCalled();
    expect(checkUpdates).toHaveLength(1);
    expect(checkUpdates[0]).toMatchObject({
      conclusion: "cancelled",
      title: "Review superseded"
    });
  });

  it("handles installation and installation_repositories lifecycle webhook jobs", async () => {
    const db = createWorkerMockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const processor = createReviewWorkerProcessor({
      persistence,
      githubClientFactory: makeGitHubFactory({
        initialHeadSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      }),
      aiReviewer: null
    });

    const ctx = { jobId: "lifecycle-1", attemptsMade: 0 };
    const receivedAt = new Date().toISOString();

    await processor.processInstallationLifecycle!(
      {
        jobType: "installation_lifecycle",
        deliveryId: "d-inst-created",
        event: "installation",
        action: "created",
        installationId: 700,
        accountLogin: "Chandana-2024",
        receivedAt
      },
      ctx
    );
    expect(
      (await persistence.installations.findByInstallationId(700))?.status
    ).toBe("ACTIVE");

    await processor.processInstallationLifecycle!(
      {
        jobType: "installation_lifecycle",
        deliveryId: "d-inst-suspend",
        event: "installation",
        action: "suspend",
        installationId: 700,
        receivedAt
      },
      ctx
    );
    expect(
      (await persistence.installations.findByInstallationId(700))?.status
    ).toBe("SUSPENDED");

    await processor.processInstallationLifecycle!(
      {
        jobType: "installation_lifecycle",
        deliveryId: "d-inst-unsuspend",
        event: "installation",
        action: "unsuspend",
        installationId: 700,
        receivedAt
      },
      ctx
    );
    expect(
      (await persistence.installations.findByInstallationId(700))?.status
    ).toBe("ACTIVE");

    await processor.processInstallationLifecycle!(
      {
        jobType: "installation_lifecycle",
        deliveryId: "d-inst-deleted",
        event: "installation",
        action: "deleted",
        installationId: 700,
        receivedAt
      },
      ctx
    );
    expect(
      (await persistence.installations.findByInstallationId(700))?.status
    ).toBe("DELETED");

    // installation_repositories added/removed should be accepted cleanly without mutating installation status
    await processor.processInstallationLifecycle!(
      {
        jobType: "installation_lifecycle",
        deliveryId: "d-inst-repo-added",
        event: "installation_repositories",
        action: "added",
        installationId: 700,
        repositoriesAdded: [
          { id: 2003, name: "demo", fullName: "Chandana-2024/demo" }
        ],
        receivedAt
      },
      ctx
    );
    expect(
      (await persistence.installations.findByInstallationId(700))?.status
    ).toBe("DELETED");
  });
});

// Optional live PostgreSQL + Redis end-to-end verification (skipped unless both live URLs are provided).
const liveDbUrl = process.env.DATABASE_LIVE_TEST_URL?.trim();
const liveRedisUrl = process.env.REDIS_LIVE_TEST_URL?.trim();
describe.skipIf(!liveDbUrl || !liveRedisUrl)(
  "Live PostgreSQL + Redis worker pipeline integration",
  () => {
    it("verifies database and Redis connectivity for worker runtime", async () => {
      const cfg = loadQueueConfigFromEnv({ REDIS_URL: liveRedisUrl! })!;
      const qm = createReviewQueueManager(cfg);
      await qm.verifyReady();
      await qm.close();
    });

    it("processes signed webhook -> PostgreSQL outbox -> Redis BullMQ worker -> DB persistence across API restart", async () => {
      const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const installationId = 980000 + (Date.now() % 10000);
      const repositoryId = 990000 + (Date.now() % 10000);
      const pullRequestNumber = 777;
      const headSha = "f1f2f3f4f5f6f7f8f9f0a1b2c3d4e5f6a7b8c9d0";
      const baseSha = "0102030405060708090a0b0c0d0e0f1011121314";
      const deliveryId = `live-e2e-${suffix}`;
      const secret = "live_e2e_webhook_secret_123";
      const reviewQueueName = `reviewpilot-e2e-review-${suffix}`;
      const lifecycleQueueName = `reviewpilot-e2e-life-${suffix}`;

      const dbConfig = loadDatabaseConfigFromEnv({
        DATABASE_URL: liveDbUrl!
      })!;
      const prisma = createPrismaClient(dbConfig);
      const persistence = createPersistenceUnit(prisma);
      const queueCfg = loadQueueConfigFromEnv({
        REDIS_URL: liveRedisUrl!,
        REVIEW_QUEUE_NAME: reviewQueueName,
        LIFECYCLE_QUEUE_NAME: lifecycleQueueName
      })!;
      const queueManager = createReviewQueueManager(queueCfg);

      const jobId = buildPrReviewJobId({
        installationId,
        repositoryId,
        pullRequestNumber,
        headSha
      });

      const ghFactory = makeGitHubFactory({
        initialHeadSha: headSha,
        diff: [
          "diff --git a/src/live-test.ts b/src/live-test.ts",
          "--- a/src/live-test.ts",
          "+++ b/src/live-test.ts",
          "@@ -1 +1 @@",
          "-export const ok = 1;",
          "+export const bad = eval('1 + 1');"
        ].join("\n"),
        files: {
          "src/live-test.ts": "export const bad = eval('1 + 1');"
        }
      });
      const createIssueSpy = vi.spyOn(
        ghFactory.forInstallation(installationId),
        "createIssueComment"
      );

      const workerHandle = await startWorkerRuntime({
        env: {
          OUTBOX_POLL_INTERVAL_MS: "100",
          OUTBOX_BATCH_SIZE: "10",
          WORKER_CONCURRENCY: "1"
        },
        persistence,
        queueManager,
        githubClientFactory: ghFactory,
        aiReviewer: null,
        reviewOptions: { enableTypeCheck: false, enableAstContext: false },
        registerSignalHandlers: false,
        logger: { info() {}, warn() {}, error() {} }
      });

      let app1 = await buildApp({
        persistence,
        webhookOptions: { webhookSecret: secret, useInMemoryDedup: false }
      });
      let app2: Awaited<ReturnType<typeof buildApp>> | undefined;

      try {
        const body = JSON.stringify({
          action: "opened",
          installation: { id: installationId },
          repository: {
            id: repositoryId,
            name: "reviewpilot",
            full_name: "Chandana-2024/reviewpilot",
            owner: { login: "Chandana-2024" }
          },
          pull_request: {
            id: 999111,
            number: pullRequestNumber,
            title: "Live DB + Redis E2E",
            state: "open",
            base: { sha: baseSha, ref: "main" },
            head: { sha: headSha, ref: "feat/live-e2e" }
          }
        });
        const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

        const res1 = await app1.inject({
          method: "POST",
          url: "/api/webhooks/github",
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": sig,
            "x-github-event": "pull_request",
            "x-github-delivery": deliveryId
          },
          payload: body
        });
        expect(res1.statusCode).toBe(202);
        expect(res1.json().accepted).toBe(true);
        expect(res1.json().persisted).toBe(true);

        // Wait for OutboxDispatcher -> Redis/BullMQ -> ReviewWorker -> PostgreSQL COMPLETED
        let finalJob = await persistence.reviewJobs.findByJobId(jobId);
        for (let i = 0; i < 60; i += 1) {
          if (finalJob?.status === "COMPLETED") break;
          await new Promise((r) => setTimeout(r, 150));
          finalJob = await persistence.reviewJobs.findByJobId(jobId);
        }

        expect(finalJob?.status).toBe("COMPLETED");
        const saved = await persistence.reviewResults.findWithFindingsByReviewJobId(
          finalJob!.id
        );
        expect(saved).not.toBeNull();
        expect(saved!.result.publicationStatus).toBe("PUBLISHED");
        expect(
          saved!.findings.some((f) => f.ruleId === "SEC-DYNAMIC-EVAL")
        ).toBe(true);
        expect(createIssueSpy).toHaveBeenCalledTimes(1);

        const comments = await persistence.prComments.listByPullRequest(
          repositoryId,
          pullRequestNumber
        );
        expect(comments.some((c) => c.kind === "SUMMARY")).toBe(true);

        // Simulate API restart and verify PostgreSQL persists state + rejects duplicate deliveryId
        await app1.close();
        app2 = await buildApp({
          persistence,
          webhookOptions: { webhookSecret: secret, useInMemoryDedup: false }
        });
        const resDup = await app2.inject({
          method: "POST",
          url: "/api/webhooks/github",
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": sig,
            "x-github-event": "pull_request",
            "x-github-delivery": deliveryId
          },
          payload: body
        });
        expect(resDup.statusCode).toBe(202);
        expect(resDup.json()).toMatchObject({
          accepted: false,
          status: "duplicate",
          duplicate: true
        });
      } finally {
        await app1.close().catch(() => {});
        await app2?.close().catch(() => {});
        await workerHandle.shutdown("test").catch(() => {});
        await queueManager.close().catch(() => {});

        const rawClient = prisma as unknown as {
          $executeRawUnsafe?(q: string, ...v: unknown[]): Promise<unknown>;
        };
        if (rawClient.$executeRawUnsafe) {
          await rawClient
            .$executeRawUnsafe(
              `DELETE FROM "PullRequestComment" WHERE "repositoryId" = $1 AND "pullRequestNumber" = $2`,
              repositoryId,
              pullRequestNumber
            )
            .catch(() => {});
          await rawClient
            .$executeRawUnsafe(
              `DELETE FROM "WebhookDelivery" WHERE "deliveryId" = $1`,
              deliveryId
            )
            .catch(() => {});
          await rawClient
            .$executeRawUnsafe(
              `DELETE FROM "ReviewJob" WHERE "jobId" = $1`,
              jobId
            )
            .catch(() => {});
        }
        await closeDatabaseConnection(prisma);

        const cleanupRedis = new Redis(liveRedisUrl!);
        try {
          for (const prefix of [
            `bull:${reviewQueueName}:*`,
            `bull:${lifecycleQueueName}:*`
          ]) {
            const keys = await cleanupRedis.keys(prefix);
            if (keys.length > 0) {
              await cleanupRedis.del(...keys);
            }
          }
        } finally {
          await cleanupRedis.quit();
        }
      }
    });
  }
);
