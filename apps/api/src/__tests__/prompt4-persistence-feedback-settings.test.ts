import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  calculateCodeStrength,
  calculatePrRisk,
  type Finding,
  type RepositoryReviewResult
} from "@review-bot/review-engine";
import { buildApp } from "../app.js";
import {
  calculateEstimatedCostUsd,
  closeDatabaseConnection,
  createDashboardSessionRepository,
  createPersistenceUnit,
  createPrismaClient,
  DuplicateFeedbackError,
  loadDatabaseConfigFromEnv,
  loadLlmPricingFromEnv,
  type PrismaClientLike
} from "../db/index.js";
import { buildPrReviewJobId } from "../queue/index.js";
import { createReviewWorkerProcessor } from "../worker/index.js";
import type { GitHubInstallationClient } from "../github/index.js";

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function makeRichReviewResult(
  headSha: string,
  findings: Finding[]
): RepositoryReviewResult {
  const codeStrength = calculateCodeStrength(findings);
  const riskAssessment = calculatePrRisk(findings);
  return {
    repositoryId: "Chandana-2024/reviewpilot",
    pullRequestId: 42,
    baseSha: "1111111111111111111111111111111111111111",
    headSha,
    reviewMode: "changed-lines",
    diffStats: { filesChanged: 1, additions: 3, deletions: 1 },
    fileStatuses: [
      {
        path: "src/app.ts",
        changeType: "modified",
        status: "reviewed",
        addedLinesCount: 3,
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
    summary: "Reviewed 1 changed file with rich metadata.",
    prRisk: riskAssessment.level,
    riskAssessment,
    codeStrength,
    limitedConfidence: {
      active: true,
      reasons: [
        {
          code: "unmeasured_dimensions",
          source: "scoring",
          message: "Testing coverage was unavailable."
        }
      ],
      summary: "Limited confidence: testing coverage unavailable."
    },
    findingStats: {
      totalCount: findings.length,
      presentedCount: findings.length,
      omittedCount: 0,
      maxComments: 25,
      truncated: false,
      filteredByConfidenceCount: 0,
      duplicatesRemovedCount: 0
    },
    aiReviewStatus: "completed",
    aiReviewMessage: "Verified 1 AI finding(s).",
    limitations: []
  };
}

function createPrompt4MockPrisma() {
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}_${++seq}`;

  const installations = new Map<number, Record<string, unknown>>();
  const jobs = new Map<string, Record<string, unknown>>();
  const results = new Map<string, Record<string, unknown>>();
  const findings = new Map<string, Record<string, unknown>>();
  const feedbacks = new Map<string, Record<string, unknown>>();
  const settings = new Map<string, Record<string, unknown>>();
  const usageRecords = new Map<string, Record<string, unknown>>();
  const sessions = new Map<string, Record<string, unknown>>();

  const prisma: PrismaClientLike = {
    async $transaction(fn) {
      return fn(prisma);
    },
    async $disconnect() {},
    installation: {
      async upsert(args) {
        const a = args as {
          where: { installationId: number };
          create: Record<string, unknown>;
          update: Record<string, unknown>;
        };
        const existing = installations.get(a.where.installationId);
        const now = new Date();
        const rec = existing
          ? { ...existing, ...a.update, updatedAt: now }
          : {
              id: nextId("inst"),
              ...a.create,
              createdAt: now,
              updatedAt: now,
              deletedAt: null
            };
        installations.set(a.where.installationId, rec);
        return rec;
      },
      async findUnique(args) {
        const a = args as { where: { installationId: number } };
        return installations.get(a.where.installationId) ?? null;
      },
      async update(args) {
        const a = args as {
          where: { installationId: number };
          data: Record<string, unknown>;
        };
        const rec = installations.get(a.where.installationId)!;
        const updated = { ...rec, ...a.data, updatedAt: new Date() };
        installations.set(a.where.installationId, updated);
        return updated;
      }
    },
    webhookDelivery: {
      async create(args) {
        return { id: nextId("wh"), ...(args as { data: Record<string, unknown> }).data };
      },
      async findUnique() {
        return null;
      },
      async update(args) {
        return (args as { data: Record<string, unknown> }).data;
      }
    },
    reviewJob: {
      async create(args) {
        const a = args as { data: Record<string, unknown> };
        const now = new Date();
        const rec: Record<string, unknown> = {
          id: nextId("job"),
          sequence: seq,
          attempts: 0,
          createdAt: now,
          updatedAt: now,
          startedAt: null,
          completedAt: null,
          errorCode: null,
          installationRefId: null,
          ...a.data
        };
        jobs.set(String(rec.jobId), rec);
        return rec;
      },
      async findUnique(args) {
        const a = args as { where: { jobId?: string; id?: string } };
        if (a.where.jobId) return jobs.get(a.where.jobId) ?? null;
        return [...jobs.values()].find((j) => j.id === a.where.id) ?? null;
      },
      async findFirst(args) {
        const a = args as { where?: { repositoryId?: number; pullRequestNumber?: number; installationId?: number } };
        const matches = [...jobs.values()].filter((j) => {
          if (a.where?.installationId !== undefined && j.installationId !== a.where.installationId) return false;
          if (a.where?.repositoryId !== undefined && j.repositoryId !== a.where.repositoryId) return false;
          if (a.where?.pullRequestNumber !== undefined && j.pullRequestNumber !== a.where.pullRequestNumber) return false;
          return true;
        });
        return matches.sort((x, y) => Number(y.sequence) - Number(x.sequence))[0] ?? null;
      },
      async findMany() {
        return [...jobs.values()];
      },
      async update(args) {
        const a = args as { where: { jobId: string }; data: Record<string, unknown> };
        const rec = jobs.get(a.where.jobId)!;
        const updated = { ...rec, ...a.data, updatedAt: new Date() };
        jobs.set(a.where.jobId, updated);
        return updated;
      },
      async updateMany() {
        return { count: 0 };
      }
    },
    outboxEvent: {
      async create(args) {
        return { id: nextId("out"), ...(args as { data: Record<string, unknown> }).data };
      },
      async findMany() {
        return [];
      },
      async update(args) {
        return (args as { data: Record<string, unknown> }).data;
      }
    },
    dashboardSession: {
      async create(args) {
        const a = args as { data: Record<string, unknown> };
        const rec: Record<string, unknown> = {
          id: nextId("sess"),
          createdAt: new Date(),
          ...a.data
        };
        sessions.set(String(rec.sessionTokenHash), rec);
        return rec;
      },
      async findUnique(args) {
        const a = args as { where: { sessionTokenHash: string } };
        return sessions.get(a.where.sessionTokenHash) ?? null;
      },
      async deleteMany(args) {
        const a = args as { where: { sessionTokenHash: string } };
        const existed = sessions.delete(a.where.sessionTokenHash);
        return { count: existed ? 1 : 0 };
      }
    },
    reviewResult: {
      async upsert(args) {
        const a = args as {
          where: { reviewJobId: string };
          create: Record<string, unknown>;
          update: Record<string, unknown>;
        };
        const existing = [...results.values()].find(
          (r) => r.reviewJobId === a.where.reviewJobId
        );
        const now = new Date();
        const rec: Record<string, unknown> = existing
          ? { ...existing, ...a.update, updatedAt: now }
          : { id: nextId("res"), ...a.create, createdAt: now, updatedAt: now };
        results.set(String(rec.id), rec);
        return rec;
      },
      async findUnique(args) {
        const a = args as { where: { reviewJobId?: string; id?: string } };
        if (a.where.id) return results.get(a.where.id) ?? null;
        return (
          [...results.values()].find(
            (r) => r.reviewJobId === a.where.reviewJobId
          ) ?? null
        );
      },
      async findFirst(args) {
        const a = args as {
          where?: { repositoryId?: number; pullRequestNumber?: number };
        };
        return (
          [...results.values()].find(
            (r) =>
              (a.where?.repositoryId === undefined ||
                r.repositoryId === a.where.repositoryId) &&
              (a.where?.pullRequestNumber === undefined ||
                r.pullRequestNumber === a.where.pullRequestNumber)
          ) ?? null
        );
      },
      async findMany(args) {
        const a = args as { where?: { installationId?: { in?: number[] } } };
        const allowed = a.where?.installationId?.in;
        return [...results.values()]
          .filter((r) => !allowed || allowed.includes(Number(r.installationId)))
          .map((r) => ({
            ...r,
            findings: [...findings.values()].filter(
              (f) => f.reviewResultId === r.id
            ),
            reviewJob:
              [...jobs.values()].find((j) => j.id === r.reviewJobId) ?? null
          }));
      }
    },
    reviewFinding: {
      async createMany(args) {
        const a = args as { data: Array<Record<string, unknown>> };
        for (const row of a.data) {
          const rec = { id: nextId("fnd"), createdAt: new Date(), ...row };
          findings.set(String(rec.id), rec);
        }
        return { count: a.data.length };
      },
      async deleteMany(args) {
        const a = args as { where: { reviewResultId: string } };
        let count = 0;
        for (const [id, f] of findings.entries()) {
          if (f.reviewResultId === a.where.reviewResultId) {
            findings.delete(id);
            count += 1;
          }
        }
        return { count };
      },
      async findMany(args) {
        const a = args as { where: { reviewResultId: string } };
        return [...findings.values()].filter(
          (f) => f.reviewResultId === a.where.reviewResultId
        );
      },
      async findUnique(args) {
        const a = args as { where: { id: string } };
        return findings.get(a.where.id) ?? null;
      },
      async update(args) {
        const a = args as { where: { id: string }; data: Record<string, unknown> };
        const rec = findings.get(a.where.id)!;
        const updated = { ...rec, ...a.data };
        findings.set(a.where.id, updated);
        return updated;
      }
    },
    findingFeedback: {
      async findUnique(args) {
        const a = args as {
          where: {
            reviewFindingId_githubUserId: {
              reviewFindingId: string;
              githubUserId: string;
            };
          };
        };
        const key = `${a.where.reviewFindingId_githubUserId.reviewFindingId}:${a.where.reviewFindingId_githubUserId.githubUserId}`;
        return feedbacks.get(key) ?? null;
      },
      async create(args) {
        const a = args as { data: Record<string, unknown> };
        const key = `${a.data.reviewFindingId}:${a.data.githubUserId}`;
        if (feedbacks.has(key)) {
          throw Object.assign(new Error("Unique constraint failed"), {
            code: "P2002"
          });
        }
        const now = new Date();
        const rec = {
          id: nextId("fb"),
          ...a.data,
          createdAt: now,
          updatedAt: now
        };
        feedbacks.set(key, rec);
        return rec;
      },
      async findMany(args) {
        const a = args as { where: { reviewFindingId: string } };
        return [...feedbacks.values()].filter(
          (f) => f.reviewFindingId === a.where.reviewFindingId
        );
      }
    },
    repositorySettings: {
      async findUnique(args) {
        const a = args as {
          where: {
            installationId_repositoryId: {
              installationId: number;
              repositoryId: number;
            };
          };
        };
        const key = `${a.where.installationId_repositoryId.installationId}:${a.where.installationId_repositoryId.repositoryId}`;
        return settings.get(key) ?? null;
      },
      async upsert(args) {
        const a = args as {
          where: {
            installationId_repositoryId: {
              installationId: number;
              repositoryId: number;
            };
          };
          create: Record<string, unknown>;
          update: Record<string, unknown>;
        };
        const key = `${a.where.installationId_repositoryId.installationId}:${a.where.installationId_repositoryId.repositoryId}`;
        const existing = settings.get(key);
        const now = new Date();
        const rec = existing
          ? { ...existing, ...a.update, updatedAt: now }
          : { id: nextId("cfg"), ...a.create, createdAt: now, updatedAt: now };
        settings.set(key, rec);
        return rec;
      }
    },
    reviewUsageRecord: {
      async upsert(args) {
        const a = args as {
          where: { reviewJobId: string };
          create: Record<string, unknown>;
          update: Record<string, unknown>;
        };
        const existing = usageRecords.get(a.where.reviewJobId);
        const now = new Date();
        const rec = existing
          ? { ...existing, ...a.update, updatedAt: now }
          : { id: nextId("use"), ...a.create, createdAt: now, updatedAt: now };
        usageRecords.set(a.where.reviewJobId, rec);
        return rec;
      },
      async findUnique(args) {
        const a = args as { where: { reviewJobId: string } };
        return usageRecords.get(a.where.reviewJobId) ?? null;
      },
      async findMany(args) {
        const a = args as { where?: { installationId?: { in?: number[] } } };
        const allowed = a.where?.installationId?.in;
        return [...usageRecords.values()].filter(
          (u) => !allowed || allowed.includes(Number(u.installationId))
        );
      }
    },
    pullRequestComment: {
      async upsert(args) {
        return { id: nextId("cmt"), ...(args as { create: Record<string, unknown> }).create };
      },
      async findUnique() {
        return null;
      },
      async findMany() {
        return [];
      },
      async update(args) {
        return (args as { data: Record<string, unknown> }).data;
      },
      async updateMany() {
        return { count: 0 };
      }
    }
  };

  return { prisma, installations, jobs, results, findings, feedbacks, settings, usageRecords, sessions };
}

describe("Prompt 4: ReviewFinding/ReviewResult persistence, Feedback (FR-9), Repo Settings (FR-10), and Usage", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("never invents LLM cost estimates without explicit pricing and token counts", () => {
    expect(loadLlmPricingFromEnv({})).toBeNull();
    expect(loadLlmPricingFromEnv({ LLM_INPUT_COST_PER_1M_TOKENS_USD: "0.5" })).toBeNull();
    expect(
      loadLlmPricingFromEnv({
        LLM_INPUT_COST_PER_1M_TOKENS_USD: "-1",
        LLM_OUTPUT_COST_PER_1M_TOKENS_USD: "1"
      })
    ).toBeNull();

    const pricing = loadLlmPricingFromEnv({
      LLM_INPUT_COST_PER_1M_TOKENS_USD: "0.5",
      LLM_OUTPUT_COST_PER_1M_TOKENS_USD: "1.5"
    });
    expect(pricing).toEqual({
      inputCostPer1MTokensUsd: 0.5,
      outputCostPer1MTokensUsd: 1.5
    });

    expect(calculateEstimatedCostUsd(1000, 500, null)).toBeNull();
    expect(calculateEstimatedCostUsd(null, 500, pricing)).toBeNull();
    expect(calculateEstimatedCostUsd(1_000_000, 2_000_000, pricing)).toBe(3.5);
  });

  it("persists all new ReviewFinding and ReviewResult fields accurately", async () => {
    const db = createPrompt4MockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const job = await persistence.reviewJobs.create({
      jobId: "job-rich-1",
      installationId: 1001,
      repositoryId: 2002,
      repositoryOwner: "Chandana-2024",
      repositoryName: "reviewpilot",
      pullRequestNumber: 42,
      baseSha: "1111111111111111111111111111111111111111",
      headSha: sha,
      status: "PROCESSING"
    });

    const finding: Finding = {
      id: "ai-SEC-1",
      ruleId: "SEC-SQL-INJ",
      title: "SQL injection via template string",
      severity: "Critical",
      confidence: 0.92,
      line: 14,
      startLine: 14,
      endLine: 15,
      column: 5,
      evidence: "db.query(`SELECT * FROM users WHERE id = ${id}`)",
      explanation: "User input is interpolated directly into SQL.",
      suggestion: "Use a parameterized query.",
      suggestedReplacement: "db.query('SELECT * FROM users WHERE id = $1', [id])",
      source: "ai",
      category: "security",
      model: "openai/gpt-oss-120b",
      promptVersion: "phase1-v1",
      verificationStatus: "verified",
      feedbackState: "pending"
    };

    const outcome = await persistence.reviewResults.persistResultAndCompleteJob({
      jobId: job.jobId,
      installationId: 1001,
      repositoryId: 2002,
      pullRequestNumber: 42,
      headSha: sha,
      review: makeRichReviewResult(sha, [finding]),
      executionMetadata: {
        reviewStatus: "COMPLETED",
        llmProvider: "groq",
        llmDetectorModel: "openai/gpt-oss-120b",
        llmVerifierModel: "openai/gpt-oss-120b",
        reviewDurationMs: 1234,
        inputTokens: 1500,
        outputTokens: 300,
        totalTokens: 1800,
        estimatedCostUsd: null
      }
    });

    expect(outcome.persisted).toBe(true);
    const saved = await persistence.reviewResults.findWithFindingsByReviewJobId(
      job.id
    );
    expect(saved?.result).toMatchObject({
      reviewStatus: "COMPLETED",
      llmProvider: "groq",
      llmDetectorModel: "openai/gpt-oss-120b",
      llmVerifierModel: "openai/gpt-oss-120b",
      reviewDurationMs: 1234,
      inputTokens: 1500,
      outputTokens: 300,
      totalTokens: 1800,
      estimatedCostUsd: null,
      limitedConfidence: { active: true }
    });
    expect(saved?.result.dimensionScores).toBeTruthy();
    expect(saved?.result.completedAt).toBeInstanceOf(Date);

    expect(saved?.findings).toHaveLength(1);
    expect(saved?.findings[0]).toMatchObject({
      evidence: "db.query(`SELECT * FROM users WHERE id = ${id}`)",
      startLine: 14,
      endLine: 15,
      model: "openai/gpt-oss-120b",
      promptVersion: "phase1-v1",
      verificationStatus: "VERIFIED",
      suggestedReplacement:
        "db.query('SELECT * FROM users WHERE id = $1', [id])",
      feedbackState: "PENDING"
    });
  });

  it("enforces auth, CSRF, validation, duplicate prevention, and tenant isolation on Feedback and Repository Settings APIs", async () => {
    const db = createPrompt4MockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sessionRepository = createDashboardSessionRepository(db.prisma);

    await persistence.installations.upsert({
      installationId: 1001,
      accountLogin: "org-a",
      accountType: "Organization",
      status: "ACTIVE"
    });
    await persistence.installations.upsert({
      installationId: 9999,
      accountLogin: "org-b",
      accountType: "Organization",
      status: "ACTIVE"
    });

    const jobA = await persistence.reviewJobs.create({
      jobId: "job-a",
      installationId: 1001,
      repositoryId: 2001,
      repositoryOwner: "org-a",
      repositoryName: "repo-a",
      pullRequestNumber: 1,
      baseSha: "1111111111111111111111111111111111111111",
      headSha: "2222222222222222222222222222222222222222",
      status: "PROCESSING"
    });
    const jobB = await persistence.reviewJobs.create({
      jobId: "job-b",
      installationId: 9999,
      repositoryId: 2099,
      repositoryOwner: "org-b",
      repositoryName: "repo-b",
      pullRequestNumber: 1,
      baseSha: "3333333333333333333333333333333333333333",
      headSha: "4444444444444444444444444444444444444444",
      status: "PROCESSING"
    });

    const findingTemplate: Finding = {
      id: "f1",
      ruleId: "SEC-EVAL",
      title: "Avoid eval",
      severity: "High",
      confidence: 0.9,
      line: 2,
      column: 1,
      evidence: "eval(x)",
      explanation: "Unsafe eval",
      suggestion: "Remove eval",
      source: "deterministic"
    };

    await persistence.reviewResults.persistResultAndCompleteJob({
      jobId: jobA.jobId,
      installationId: 1001,
      repositoryId: 2001,
      pullRequestNumber: 1,
      headSha: jobA.headSha,
      review: makeRichReviewResult(jobA.headSha, [findingTemplate])
    });
    await persistence.reviewResults.persistResultAndCompleteJob({
      jobId: jobB.jobId,
      installationId: 9999,
      repositoryId: 2099,
      pullRequestNumber: 1,
      headSha: jobB.headSha,
      review: makeRichReviewResult(jobB.headSha, [findingTemplate])
    });

    const findingA = (
      await persistence.reviewResults.findWithFindingsByReviewJobId(jobA.id)
    )!.findings[0]!;
    const findingB = (
      await persistence.reviewResults.findWithFindingsByReviewJobId(jobB.id)
    )!.findings[0]!;

    const sessionToken = "s".repeat(48);
    const csrfToken = "c".repeat(32);
    await sessionRepository.create({
      sessionTokenHash: hashToken(sessionToken),
      githubUserId: "42",
      githubLogin: "alice",
      installationIds: [1001],
      expiresAt: new Date(Date.now() + 60_000)
    });

    const cookieHeader = `reviewpilot_session=${sessionToken}; reviewpilot_csrf=${csrfToken}`;
    const ghFactory = {
      forInstallation: () =>
        ({
          async listInstallationRepositories() {
            return [
              {
                id: 2001,
                owner: "org-a",
                name: "repo-a",
                fullName: "org-a/repo-a",
                defaultBranch: "main",
                isPrivate: false
              }
            ];
          }
        }) as unknown as GitHubInstallationClient
    };

    app = await buildApp({
      env: { NODE_ENV: "test" },
      persistence,
      dashboardSessionRepository: sessionRepository,
      githubClientFactory: ghFactory
    });

    // 1. Feedback unauthenticated -> 401
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/dashboard/findings/${findingA.id}/feedback`,
          payload: { verdict: "HELPFUL" }
        })
      ).statusCode
    ).toBe(401);

    // 2. Missing CSRF -> 403
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/dashboard/findings/${findingA.id}/feedback`,
          headers: { cookie: `reviewpilot_session=${sessionToken}` },
          payload: { verdict: "HELPFUL" }
        })
      ).statusCode
    ).toBe(403);

    // 3. Invalid payload -> 400
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/dashboard/findings/${findingA.id}/feedback`,
          headers: { cookie: cookieHeader, "x-csrf-token": csrfToken },
          payload: { verdict: "UNKNOWN", extra: true }
        })
      ).statusCode
    ).toBe(400);

    // 4. Cross-tenant finding -> 404
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/dashboard/findings/${findingB.id}/feedback`,
          headers: { cookie: cookieHeader, "x-csrf-token": csrfToken },
          payload: { verdict: "FALSE_POSITIVE" }
        })
      ).statusCode
    ).toBe(404);

    // 5. Valid feedback -> 201 and updates feedbackState
    const fbRes = await app.inject({
      method: "POST",
      url: `/api/dashboard/findings/${findingA.id}/feedback`,
      headers: { cookie: cookieHeader, "x-csrf-token": csrfToken },
      payload: {
        verdict: "FALSE_POSITIVE",
        explanation: "Input is strictly validated upstream."
      }
    });
    expect(fbRes.statusCode).toBe(201);
    expect(fbRes.json().feedbackState).toBe("FALSE_POSITIVE");

    // 6. Duplicate feedback from same user -> 409 Conflict
    const dupRes = await app.inject({
      method: "POST",
      url: `/api/dashboard/findings/${findingA.id}/feedback`,
      headers: { cookie: cookieHeader, "x-csrf-token": csrfToken },
      payload: { verdict: "HELPFUL" }
    });
    expect(dupRes.statusCode).toBe(409);

    // 7. GET feedback returns persisted entry
    const getFbRes = await app.inject({
      method: "GET",
      url: `/api/dashboard/findings/${findingA.id}/feedback`,
      headers: { cookie: cookieHeader }
    });
    expect(getFbRes.statusCode).toBe(200);
    expect(getFbRes.json().feedback).toHaveLength(1);
    expect(getFbRes.json().feedbackState).toBe("FALSE_POSITIVE");

    // 8. Settings GET returns safe defaults initially
    const defSettings = await app.inject({
      method: "GET",
      url: "/api/dashboard/installations/1001/repositories/org-a/repo-a/settings",
      headers: { cookie: cookieHeader }
    });
    expect(defSettings.statusCode).toBe(200);
    expect(defSettings.json().settings).toMatchObject({
      autoReviewEnabled: true,
      minSeverity: "Low",
      minConfidence: 0.5,
      maxComments: 25,
      enableSemgrep: false,
      isDefault: true
    });

    // 9. Settings cross-tenant -> 404
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/dashboard/installations/9999/repositories/org-b/repo-b/settings",
          headers: { cookie: cookieHeader }
        })
      ).statusCode
    ).toBe(404);

    // 10. Settings PUT validation error -> 400
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/dashboard/installations/1001/repositories/org-a/repo-a/settings",
          headers: { cookie: cookieHeader, "x-csrf-token": csrfToken },
          payload: { minConfidence: 1.5 }
        })
      ).statusCode
    ).toBe(400);

    // 11. Settings PUT updates safely and preserves other fields on subsequent partial update
    const put1 = await app.inject({
      method: "PUT",
      url: "/api/dashboard/installations/1001/repositories/org-a/repo-a/settings",
      headers: { cookie: cookieHeader, "x-csrf-token": csrfToken },
      payload: {
        autoReviewEnabled: false,
        minSeverity: "High",
        maxComments: 10,
        enableSemgrep: true,
        ignorePatterns: ["generated/**"],
        customInstructions: "Focus on authz bugs."
      }
    });
    expect(put1.statusCode).toBe(200);
    expect(put1.json().settings).toMatchObject({
      autoReviewEnabled: false,
      minSeverity: "High",
      maxComments: 10,
      enableSemgrep: true,
      ignorePatterns: ["generated/**"],
      customInstructions: "Focus on authz bugs.",
      isDefault: false
    });

    const put2 = await app.inject({
      method: "PUT",
      url: "/api/dashboard/installations/1001/repositories/org-a/repo-a/settings",
      headers: { cookie: cookieHeader, "x-csrf-token": csrfToken },
      payload: { minSeverity: "Medium" }
    });
    expect(put2.statusCode).toBe(200);
    expect(put2.json().settings).toMatchObject({
      autoReviewEnabled: false,
      minSeverity: "Medium",
      maxComments: 10,
      enableSemgrep: true
    });

    // 12. Dashboard usage endpoint is authenticated and tenant-isolated
    expect(
      (await app.inject({ method: "GET", url: "/api/dashboard/usage" })).statusCode
    ).toBe(401);
    const usageRes = await app.inject({
      method: "GET",
      url: "/api/dashboard/usage",
      headers: { cookie: cookieHeader }
    });
    expect(usageRes.statusCode).toBe(200);
    expect(usageRes.json()).toMatchObject({
      totalRecords: 0,
      estimatedCostUsd: null
    });

    // 13. Dashboard benchmarks endpoint requires auth and separates deterministic vs live
    expect(
      (await app.inject({ method: "GET", url: "/api/dashboard/benchmarks" }))
        .statusCode
    ).toBe(401);
    const benchRes = await app.inject({
      method: "GET",
      url: "/api/dashboard/benchmarks",
      headers: { cookie: cookieHeader }
    });
    expect(benchRes.statusCode).toBe(200);
    const benchJson = benchRes.json();
    expect(benchJson.deterministic?.mode).toBe("deterministic");
    expect(benchJson.deterministic?.isRealLlmEvaluation).toBe(false);
    if (benchJson.live !== null) {
      expect(benchJson.live.mode).toBe("live");
      expect(benchJson.live.isRealLlmEvaluation).toBe(true);
    }

    // 14. Queue PR review endpoint blocks repos outside the user's installation -> 404
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/dashboard/installations/1001/repositories/org-b/repo-b/pulls/1/review",
          headers: { cookie: cookieHeader, "x-csrf-token": csrfToken }
        })
      ).statusCode
    ).toBe(404);
  });

  it("skips worker review and records SUPERSEDED usage when autoReviewEnabled is false", async () => {
    const db = createPrompt4MockPrisma();
    const persistence = createPersistenceUnit(db.prisma);
    const sha = "5555555555555555555555555555555555555555";
    const payload = {
      jobType: "pull_request_review" as const,
      deliveryId: "d-settings-off",
      event: "pull_request" as const,
      action: "opened" as const,
      installationId: 1001,
      repositoryId: 2001,
      repositoryOwner: "org-a",
      repositoryName: "repo-a",
      pullRequestNumber: 9,
      baseSha: "1111111111111111111111111111111111111111",
      headSha: sha,
      receivedAt: new Date().toISOString()
    };
    const jobId = buildPrReviewJobId(payload);
    const job = await persistence.reviewJobs.create({
      jobId,
      installationId: payload.installationId,
      repositoryId: payload.repositoryId,
      repositoryOwner: payload.repositoryOwner,
      repositoryName: payload.repositoryName,
      pullRequestNumber: payload.pullRequestNumber,
      baseSha: payload.baseSha,
      headSha: sha,
      status: "QUEUED"
    });

    await persistence.repositorySettings.upsert({
      installationId: 1001,
      repositoryId: 2001,
      repositoryOwner: "org-a",
      repositoryName: "repo-a",
      autoReviewEnabled: false
    });

    const getDiffSpy = vi.fn(async () => "diff");
    const cancelSpy = vi.fn(async () => {});
    const processor = createReviewWorkerProcessor({
      persistence,
      aiReviewer: null,
      githubClientFactory: {
        forInstallation: () =>
          ({
            installationId: 1001,
            async getPullRequest() {
              return {
                id: 1,
                number: 9,
                title: "Disabled repo",
                state: "open",
                draft: false,
                baseSha: payload.baseSha,
                headSha: sha,
                baseRef: "main",
                headRef: "feat",
                changedFiles: 1,
                additions: 1,
                deletions: 0
              };
            },
            async startReviewCheckRun() {
              return 55;
            },
            completeReviewCheckRun: cancelSpy,
            getPullRequestDiff: getDiffSpy
          }) as unknown as GitHubInstallationClient
      }
    });

    await processor.processPullRequestReview(payload, {
      jobId,
      attemptsMade: 0
    });

    expect(getDiffSpy).not.toHaveBeenCalled();
    expect(cancelSpy).toHaveBeenCalledWith(
      "org-a",
      "repo-a",
      55,
      expect.objectContaining({ conclusion: "cancelled" })
    );
    expect((await persistence.reviewJobs.findByJobId(jobId))?.status).toBe(
      "SUPERSEDED"
    );
    const usage = await persistence.reviewUsage.findByReviewJobId(job.id);
    expect(usage).toMatchObject({
      reviewStatus: "SUPERSEDED",
      inputTokens: null,
      outputTokens: null,
      estimatedCostUsd: null
    });
  });
});

// Live PostgreSQL integration check for migration 0005 schema & constraints
const liveDbUrl = process.env.DATABASE_LIVE_TEST_URL?.trim();
describe.skipIf(!liveDbUrl)(
  "Live PostgreSQL Prompt 4 schema, feedback, settings, and usage integration",
  () => {
    it("persists findings metadata, dimension scores, feedback uniqueness, repository settings isolation, and usage records", async () => {
      const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const instA = 880000 + (Date.now() % 10000);
      const repoA = 770000 + (Date.now() % 10000);
      const repoB = repoA + 1;
      const headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const jobId = `prompt4-live-${suffix}`;

      const prisma = createPrismaClient(
        loadDatabaseConfigFromEnv({ DATABASE_URL: liveDbUrl! })!
      );
      const persistence = createPersistenceUnit(prisma);

      try {
        const job = await persistence.reviewJobs.create({
          jobId,
          installationId: instA,
          repositoryId: repoA,
          repositoryOwner: "test-owner",
          repositoryName: "repo-a",
          pullRequestNumber: 1,
          baseSha: "1111111111111111111111111111111111111111",
          headSha,
          status: "PROCESSING"
        });

        await persistence.reviewResults.persistResultAndCompleteJob({
          jobId,
          installationId: instA,
          repositoryId: repoA,
          pullRequestNumber: 1,
          headSha,
          review: makeRichReviewResult(headSha, [
            {
              id: "ai-1",
              ruleId: "SEC-XSS",
              title: "Unsafe innerHTML",
              severity: "High",
              confidence: 0.88,
              line: 5,
              startLine: 5,
              endLine: 6,
              column: 1,
              evidence: "el.innerHTML = userHtml",
              explanation: "Unescaped HTML injection",
              suggestion: "Use textContent",
              suggestedReplacement: "el.textContent = userHtml",
              source: "ai",
              model: "openai/gpt-oss-120b",
              promptVersion: "phase1-v1",
              verificationStatus: "verified"
            }
          ]),
          executionMetadata: {
            reviewStatus: "COMPLETED",
            llmProvider: "groq",
            llmDetectorModel: "openai/gpt-oss-120b",
            llmVerifierModel: "openai/gpt-oss-120b",
            reviewDurationMs: 850,
            inputTokens: 400,
            outputTokens: 120,
            totalTokens: 520,
            estimatedCostUsd: null
          }
        });

        const saved =
          await persistence.reviewResults.findWithFindingsByReviewJobId(job.id);
        expect(saved?.findings[0]).toMatchObject({
          evidence: "el.innerHTML = userHtml",
          startLine: 5,
          endLine: 6,
          verificationStatus: "VERIFIED",
          feedbackState: "PENDING"
        });

        const fb = await persistence.findingFeedback.submitFeedback({
          findingId: saved!.findings[0]!.id,
          installationId: instA,
          repositoryId: repoA,
          pullRequestNumber: 1,
          githubUserId: "u-1",
          githubLogin: "alice",
          verdict: "CORRECT",
          explanation: "Confirmed real bug"
        });
        expect(fb.feedbackState).toBe("ACCEPTED");

        await expect(
          persistence.findingFeedback.submitFeedback({
            findingId: saved!.findings[0]!.id,
            installationId: instA,
            repositoryId: repoA,
            pullRequestNumber: 1,
            githubUserId: "u-1",
            githubLogin: "alice",
            verdict: "HELPFUL"
          })
        ).rejects.toBeInstanceOf(DuplicateFeedbackError);

        await persistence.repositorySettings.upsert({
          installationId: instA,
          repositoryId: repoA,
          repositoryOwner: "test-owner",
          repositoryName: "repo-a",
          autoReviewEnabled: false,
          minSeverity: "High"
        });
        const settingsB = await persistence.repositorySettings.getEffective({
          installationId: instA,
          repositoryId: repoB,
          repositoryOwner: "test-owner",
          repositoryName: "repo-b"
        });
        expect(settingsB.autoReviewEnabled).toBe(true);
        expect(settingsB.isDefault).toBe(true);

        const usage = await persistence.reviewUsage.upsert({
          reviewJobId: job.id,
          installationId: instA,
          repositoryId: repoA,
          pullRequestNumber: 1,
          reviewStatus: "COMPLETED",
          llmProvider: "groq",
          llmDetectorModel: "openai/gpt-oss-120b",
          inputTokens: 400,
          outputTokens: 120,
          totalTokens: 520,
          estimatedCostUsd: null,
          reviewDurationMs: 850
        });
        expect(usage.totalTokens).toBe(520);
        expect(usage.estimatedCostUsd).toBeNull();
      } finally {
        const rawClient = prisma as unknown as {
          $executeRawUnsafe?(q: string, ...v: unknown[]): Promise<unknown>;
        };
        if (rawClient.$executeRawUnsafe) {
          await rawClient
            .$executeRawUnsafe(
              `DELETE FROM "RepositorySettings" WHERE "installationId" = $1`,
              instA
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
      }
    });
  }
);
