import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import {
  calculateCodeStrength,
  calculatePrRisk,
  type Finding,
  type RepositoryReviewResult
} from "@review-bot/review-engine";
import { buildApp } from "../../api/dist/app.js";
import {
  createDashboardSessionRepository,
  createPersistenceUnit
} from "../../api/dist/db/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST_DIR = path.resolve(__dirname, "../dist");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8"
};

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function makeRichReview(headSha: string, findings: Finding[]): RepositoryReviewResult {
  const codeStrength = calculateCodeStrength(findings);
  const riskAssessment = calculatePrRisk(findings);
  return {
    repositoryId: "org-alpha/service",
    pullRequestId: 7,
    baseSha: "1111111111111111111111111111111111111111",
    headSha,
    reviewMode: "changed-lines",
    diffStats: { filesChanged: 1, additions: 5, deletions: 1 },
    fileStatuses: [
      {
        path: "src/auth.ts",
        changeType: "modified",
        status: "reviewed",
        addedLinesCount: 5,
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
    summary: `Reviewed 1 file with ${findings.length} finding(s).`,
    prRisk: riskAssessment.level,
    riskAssessment,
    codeStrength,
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
    aiReviewMessage: "Verified findings.",
    limitations: []
  };
}

function createInMemoryE2ePrisma() {
  let seq = 0;
  const nextId = (p: string) => `${p}_${++seq}`;
  const installations = new Map<number, Record<string, unknown>>();
  const deliveries = new Map<string, Record<string, unknown>>();
  const jobs = new Map<string, Record<string, unknown>>();
  const results = new Map<string, Record<string, unknown>>();
  const findings = new Map<string, Record<string, unknown>>();
  const feedbacks = new Map<string, Record<string, unknown>>();
  const settings = new Map<string, Record<string, unknown>>();
  const usages = new Map<string, Record<string, unknown>>();
  const sessions = new Map<string, Record<string, unknown>>();

  const prisma: Record<string, unknown> = {
    async $transaction(fn: (tx: unknown) => Promise<unknown>) {
      return fn(prisma);
    },
    async $disconnect() {},
    installation: {
      async upsert(args: {
        where: { installationId: number };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) {
        const now = new Date();
        const prev = installations.get(args.where.installationId);
        const rec: Record<string, unknown> = prev
          ? { ...prev, ...args.update, updatedAt: now }
          : { id: nextId("inst"), ...args.create, createdAt: now, updatedAt: now, deletedAt: null };
        installations.set(args.where.installationId, rec);
        return rec;
      },
      async findUnique(args: { where: { installationId: number } }) {
        return installations.get(args.where.installationId) ?? null;
      },
      async update(args: { where: { installationId: number }; data: Record<string, unknown> }) {
        const prev = installations.get(args.where.installationId)!;
        const next = { ...prev, ...args.data, updatedAt: new Date() };
        installations.set(args.where.installationId, next);
        return next;
      }
    },
    webhookDelivery: {
      async create(args: { data: Record<string, unknown> }) {
        const rec: Record<string, unknown> = {
          id: nextId("wh"),
          receivedAt: new Date(),
          processedAt: null,
          errorCode: null,
          ...args.data
        };
        deliveries.set(String(rec.deliveryId), rec);
        return rec;
      },
      async findUnique(args: { where: { deliveryId: string } }) {
        return deliveries.get(args.where.deliveryId) ?? null;
      },
      async update(args: { where: { deliveryId: string }; data: Record<string, unknown> }) {
        const prev = deliveries.get(args.where.deliveryId)!;
        const next = { ...prev, ...args.data };
        deliveries.set(args.where.deliveryId, next);
        return next;
      }
    },
    reviewJob: {
      async create(args: { data: Record<string, unknown> }) {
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
          ...args.data
        };
        jobs.set(String(rec.jobId), rec);
        return rec;
      },
      async findUnique(args: { where: { jobId?: string; id?: string } }) {
        if (args.where.jobId) return jobs.get(args.where.jobId) ?? null;
        return [...jobs.values()].find((j) => j.id === args.where.id) ?? null;
      },
      async findFirst(args: { where?: { installationId?: number; repositoryId?: number; pullRequestNumber?: number } }) {
        const list = [...jobs.values()].filter(
          (j) =>
            (args.where?.installationId === undefined || j.installationId === args.where.installationId) &&
            (args.where?.repositoryId === undefined || j.repositoryId === args.where.repositoryId) &&
            (args.where?.pullRequestNumber === undefined || j.pullRequestNumber === args.where.pullRequestNumber)
        );
        return list.sort((a, b) => Number(b.sequence) - Number(a.sequence))[0] ?? null;
      },
      async findMany() {
        return [...jobs.values()];
      },
      async update(args: { where: { jobId: string }; data: Record<string, unknown> }) {
        const prev = jobs.get(args.where.jobId)!;
        const next = { ...prev, ...args.data, updatedAt: new Date() };
        jobs.set(args.where.jobId, next);
        return next;
      },
      async updateMany() {
        return { count: 0 };
      }
    },
    outboxEvent: {
      async create(args: { data: Record<string, unknown> }) {
        return { id: nextId("out"), ...args.data, createdAt: new Date(), updatedAt: new Date() };
      },
      async findMany() {
        return [];
      },
      async update(args: { data: Record<string, unknown> }) {
        return args.data;
      }
    },
    dashboardSession: {
      async create(args: { data: Record<string, unknown> }) {
        const rec: Record<string, unknown> = { id: nextId("sess"), createdAt: new Date(), ...args.data };
        sessions.set(String(rec.sessionTokenHash), rec);
        return rec;
      },
      async findUnique(args: { where: { sessionTokenHash: string } }) {
        return sessions.get(args.where.sessionTokenHash) ?? null;
      },
      async deleteMany(args: { where: { sessionTokenHash: string } }) {
        return { count: sessions.delete(args.where.sessionTokenHash) ? 1 : 0 };
      }
    },
    reviewResult: {
      async upsert(args: { where: { reviewJobId: string }; create: Record<string, unknown>; update: Record<string, unknown> }) {
        const now = new Date();
        const prev = [...results.values()].find((r) => r.reviewJobId === args.where.reviewJobId);
        const rec: Record<string, unknown> = prev
          ? { ...prev, ...args.update, updatedAt: now }
          : { id: nextId("res"), ...args.create, createdAt: now, updatedAt: now };
        results.set(String(rec.id), rec);
        return rec;
      },
      async findUnique(args: { where: { reviewJobId?: string; id?: string } }) {
        if (args.where.id) return results.get(args.where.id) ?? null;
        return [...results.values()].find((r) => r.reviewJobId === args.where.reviewJobId) ?? null;
      },
      async findFirst() {
        return null;
      },
      async findMany(args: { where?: { installationId?: { in?: number[] } } }) {
        const allowed = args.where?.installationId?.in;
        return [...results.values()]
          .filter((r) => !allowed || allowed.includes(Number(r.installationId)))
          .map((r) => ({
            ...r,
            findings: [...findings.values()].filter((f) => f.reviewResultId === r.id),
            reviewJob: [...jobs.values()].find((j) => j.id === r.reviewJobId) ?? null
          }));
      }
    },
    reviewFinding: {
      async createMany(args: { data: Array<Record<string, unknown>> }) {
        for (const row of args.data) {
          const rec: Record<string, unknown> = { id: nextId("fnd"), createdAt: new Date(), ...row };
          findings.set(String(rec.id), rec);
        }
        return { count: args.data.length };
      },
      async deleteMany(args: { where: { reviewResultId: string } }) {
        let count = 0;
        for (const [id, f] of findings.entries()) {
          if (f.reviewResultId === args.where.reviewResultId) {
            findings.delete(id);
            count += 1;
          }
        }
        return { count };
      },
      async findMany(args: { where: { reviewResultId: string } }) {
        return [...findings.values()].filter((f) => f.reviewResultId === args.where.reviewResultId);
      },
      async findUnique(args: { where: { id: string } }) {
        return findings.get(args.where.id) ?? null;
      },
      async update(args: { where: { id: string }; data: Record<string, unknown> }) {
        const prev = findings.get(args.where.id)!;
        const next = { ...prev, ...args.data };
        findings.set(args.where.id, next);
        return next;
      }
    },
    findingFeedback: {
      async findUnique(args: { where: { reviewFindingId_githubUserId: { reviewFindingId: string; githubUserId: string } } }) {
        const k = `${args.where.reviewFindingId_githubUserId.reviewFindingId}:${args.where.reviewFindingId_githubUserId.githubUserId}`;
        return feedbacks.get(k) ?? null;
      },
      async create(args: { data: Record<string, unknown> }) {
        const k = `${args.data.reviewFindingId}:${args.data.githubUserId}`;
        if (feedbacks.has(k)) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        const now = new Date();
        const rec: Record<string, unknown> = { id: nextId("fb"), ...args.data, createdAt: now, updatedAt: now };
        feedbacks.set(k, rec);
        return rec;
      },
      async findMany(args: { where: { reviewFindingId: string } }) {
        return [...feedbacks.values()].filter((f) => f.reviewFindingId === args.where.reviewFindingId);
      }
    },
    repositorySettings: {
      async findUnique(args: { where: { installationId_repositoryId: { installationId: number; repositoryId: number } } }) {
        const k = `${args.where.installationId_repositoryId.installationId}:${args.where.installationId_repositoryId.repositoryId}`;
        return settings.get(k) ?? null;
      },
      async upsert(args: { where: { installationId_repositoryId: { installationId: number; repositoryId: number } }; create: Record<string, unknown>; update: Record<string, unknown> }) {
        const k = `${args.where.installationId_repositoryId.installationId}:${args.where.installationId_repositoryId.repositoryId}`;
        const prev = settings.get(k);
        const now = new Date();
        const rec: Record<string, unknown> = prev
          ? { ...prev, ...args.update, updatedAt: now }
          : { id: nextId("cfg"), ...args.create, createdAt: now, updatedAt: now };
        settings.set(k, rec);
        return rec;
      }
    },
    reviewUsageRecord: {
      async upsert(args: { where: { reviewJobId: string }; create: Record<string, unknown>; update: Record<string, unknown> }) {
        const prev = usages.get(args.where.reviewJobId);
        const now = new Date();
        const rec: Record<string, unknown> = prev
          ? { ...prev, ...args.update, updatedAt: now }
          : { id: nextId("use"), ...args.create, createdAt: now, updatedAt: now };
        usages.set(args.where.reviewJobId, rec);
        return rec;
      },
      async findUnique(args: { where: { reviewJobId: string } }) {
        return usages.get(args.where.reviewJobId) ?? null;
      },
      async findMany(args: { where?: { installationId?: { in?: number[] } } }) {
        const allowed = args.where?.installationId?.in;
        return [...usages.values()].filter((u) => !allowed || allowed.includes(Number(u.installationId)));
      }
    },
    pullRequestComment: {
      async upsert(args: { create: Record<string, unknown> }) {
        return { id: nextId("cmt"), ...args.create };
      },
      async findUnique() {
        return null;
      },
      async findMany() {
        return [];
      },
      async update(args: { data: Record<string, unknown> }) {
        return args.data;
      },
      async updateMany() {
        return { count: 0 };
      }
    }
  };

  return prisma;
}

async function startProxyWebServer(apiOrigin: string): Promise<{ server: Server; url: string }> {
  const server = createServer(async (req, res) => {
    const reqUrl = req.url ?? "/";
    if (reqUrl.startsWith("/api/") || reqUrl === "/health") {
      const target = `${apiOrigin}${reqUrl}`;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === "host" || k.toLowerCase() === "content-length") continue;
        if (typeof v === "string") headers[k] = v;
      }
      const upstream = await fetch(target, {
        method: req.method,
        headers,
        body: chunks.length > 0 && req.method !== "GET" && req.method !== "HEAD" ? Buffer.concat(chunks) : undefined
      });
      res.statusCode = upstream.status;
      upstream.headers.forEach((value, key) => {
        if (key.toLowerCase() === "transfer-encoding") return;
        res.setHeader(key, value);
      });
      res.end(Buffer.from(await upstream.arrayBuffer()));
      return;
    }

    const cleanPath = reqUrl.split("?")[0] ?? "/";
    const rel = cleanPath === "/" ? "index.html" : cleanPath.replace(/^\/+/, "");
    const candidate = path.join(WEB_DIST_DIR, rel);
    const filePath = existsSync(candidate) && !candidate.endsWith(path.sep)
      ? candidate
      : path.join(WEB_DIST_DIR, "index.html");
    const ext = path.extname(filePath);
    res.setHeader("Content-Type", MIME_TYPES[ext] ?? "application/octet-stream");
    res.end(readFileSync(filePath));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return { server, url: `http://127.0.0.1:${addr.port}` };
}

test.describe("ReviewPilot Dashboard E2E (real built web + real Fastify API)", () => {
  test("verifies auth, CSRF, tenant isolation, settings persistence, all 5 feedback verdicts, usage, benchmarks, error isolation, and logout", async ({ page, request }) => {
    const prisma = createInMemoryE2ePrisma();
    const persistence = createPersistenceUnit(prisma as never);
    const sessionRepository = createDashboardSessionRepository(prisma as never);

    await persistence.installations.upsert({
      installationId: 1001,
      accountLogin: "org-alpha",
      accountType: "Organization",
      status: "ACTIVE"
    });
    await persistence.installations.upsert({
      installationId: 9999,
      accountLogin: "org-secret",
      accountType: "Organization",
      status: "ACTIVE"
    });

    const seedFindings: Finding[] = [
      { id: "f1", ruleId: "SEC-DYNAMIC-EVAL", title: "Unsafe eval call", severity: "Critical", confidence: 0.95, line: 10, startLine: 10, endLine: 10, column: 3, evidence: "eval(userInput)", explanation: "Executes arbitrary code.", suggestion: "Use safe parser.", suggestedReplacement: "safeParse(userInput)", source: "deterministic", category: "security" },
      { id: "f2", ruleId: "SEC-DOM-INNERHTML", title: "Direct innerHTML", severity: "High", confidence: 0.85, line: 12, startLine: 12, endLine: 12, column: 3, evidence: "el.innerHTML = x", explanation: "XSS risk.", suggestion: "Use textContent.", source: "deterministic", category: "security" },
      { id: "f3", ruleId: "PERF-SYNC-FS-IN-HANDLER", title: "Sync fs in handler", severity: "Medium", confidence: 0.78, line: 14, startLine: 14, endLine: 14, column: 3, evidence: "readFileSync('a')", explanation: "Blocks event loop.", suggestion: "Use fs/promises.", source: "deterministic", category: "performance" },
      { id: "f4", ruleId: "ESLINT-no-unused-vars", title: "Unused var a", severity: "Low", confidence: 0.8, line: 16, startLine: 16, endLine: 16, column: 3, evidence: "const a = 1;", explanation: "Dead variable.", suggestion: "Remove it.", source: "deterministic", category: "quality" },
      { id: "f5", ruleId: "INFO-NOTE", title: "Style note", severity: "Info", confidence: 0.7, line: 18, startLine: 18, endLine: 18, column: 3, evidence: "export {}", explanation: "Minor note.", suggestion: "Review.", source: "ai", category: "quality", model: "openai/gpt-oss-120b", promptVersion: "phase1-v1", verificationStatus: "verified" }
    ];

    const jobAlpha = await persistence.reviewJobs.create({
      jobId: "job-alpha-1",
      installationId: 1001,
      repositoryId: 2001,
      repositoryOwner: "org-alpha",
      repositoryName: "service",
      pullRequestNumber: 7,
      baseSha: "1111111111111111111111111111111111111111",
      headSha: "abcdef1234567890abcdef1234567890abcdef12",
      status: "PROCESSING"
    });
    await persistence.reviewResults.persistResultAndCompleteJob({
      jobId: jobAlpha.jobId,
      installationId: 1001,
      repositoryId: 2001,
      pullRequestNumber: 7,
      headSha: jobAlpha.headSha,
      review: makeRichReview(jobAlpha.headSha, seedFindings),
      executionMetadata: {
        reviewStatus: "COMPLETED",
        llmProvider: "groq",
        llmDetectorModel: "openai/gpt-oss-120b",
        reviewDurationMs: 1200,
        inputTokens: 800,
        outputTokens: 200,
        totalTokens: 1000,
        estimatedCostUsd: null
      }
    });
    await persistence.reviewUsage.upsert({
      reviewJobId: jobAlpha.id,
      installationId: 1001,
      repositoryId: 2001,
      pullRequestNumber: 7,
      reviewStatus: "COMPLETED",
      llmProvider: "groq",
      llmDetectorModel: "openai/gpt-oss-120b",
      inputTokens: 800,
      outputTokens: 200,
      totalTokens: 1000,
      estimatedCostUsd: null,
      reviewDurationMs: 1200
    });

    // Cross-tenant finding (installation 9999)
    const jobSecret = await persistence.reviewJobs.create({
      jobId: "job-secret-1",
      installationId: 9999,
      repositoryId: 2999,
      repositoryOwner: "org-secret",
      repositoryName: "private-core",
      pullRequestNumber: 1,
      baseSha: "1111111111111111111111111111111111111111",
      headSha: "9999999999999999999999999999999999999999",
      status: "PROCESSING"
    });
    await persistence.reviewResults.persistResultAndCompleteJob({
      jobId: jobSecret.jobId,
      installationId: 9999,
      repositoryId: 2999,
      pullRequestNumber: 1,
      headSha: jobSecret.headSha,
      review: makeRichReview(jobSecret.headSha, [seedFindings[0]!])
    });
    const secretFinding = (
      await persistence.reviewResults.findWithFindingsByReviewJobId(jobSecret.id)
    )!.findings[0]!;

    const sessionToken = "e2e_session_token_".padEnd(48, "x");
    const csrfToken = "e2e_csrf_token_1234567890";
    await sessionRepository.create({
      sessionTokenHash: hashToken(sessionToken),
      githubUserId: "42",
      githubLogin: "alice",
      installationIds: [1001],
      expiresAt: new Date(Date.now() + 3600_000)
    });

    const ghFactory = {
      forInstallation: (instId: number) => ({
        installationId: instId,
        async listInstallationRepositories() {
          if (instId === 1001) {
            return [{ id: 2001, owner: "org-alpha", name: "service", fullName: "org-alpha/service", defaultBranch: "main", isPrivate: false }];
          }
          return [{ id: 2999, owner: "org-secret", name: "private-core", fullName: "org-secret/private-core", defaultBranch: "main", isPrivate: true }];
        },
        async listOpenPullRequests() {
          return [{ id: 70, number: 7, title: "Hardening PR", state: "open" as const, draft: false, baseSha: "1111111", headSha: "abcdef1", baseRef: "main", headRef: "feat/hardening", changedFiles: 1, additions: 5, deletions: 1 }];
        },
        async getPullRequest(_o: string, _r: string, n: number) {
          return { id: 70, number: n, title: "Hardening PR", state: "open" as const, draft: false, baseSha: "1111111", headSha: "abcdef1234567890abcdef1234567890abcdef12", baseRef: "main", headRef: "feat/hardening", changedFiles: 1, additions: 5, deletions: 1 };
        }
      })
    };

    const api = await buildApp({
      env: { NODE_ENV: "test" },
      persistence,
      dashboardSessionRepository: sessionRepository,
      githubClientFactory: ghFactory as never
    });
    const apiAddress = await api.listen({ host: "127.0.0.1", port: 0 });
    const web = await startProxyWebServer(apiAddress);

    try {
      // 1. Unauthenticated API checks -> 401
      for (const p of ["/api/dashboard/installations", "/api/dashboard/reviews", "/api/dashboard/usage", "/api/dashboard/benchmarks"]) {
        expect((await request.get(`${web.url}${p}`)).status()).toBe(401);
      }

      // 2. Unauthenticated browser UI shows sign-in prompt
      await page.goto(web.url);
      await expect(page.getByText("Sign in to access your ReviewPilot dashboard")).toBeVisible();

      // 3. Inject valid session + CSRF cookies (simulating completed OAuth callback)
      const parsed = new URL(web.url);
      await page.context().addCookies([
        { name: "reviewpilot_session", value: sessionToken, domain: parsed.hostname, path: "/", httpOnly: true },
        { name: "reviewpilot_csrf", value: csrfToken, domain: parsed.hostname, path: "/", httpOnly: false }
      ]);

      // 4. Security check: cross-tenant repo settings, queue review, and finding feedback -> 404
      expect(
        (await request.get(`${web.url}/api/dashboard/installations/9999/repositories/org-secret/private-core/settings`, {
          headers: { cookie: `reviewpilot_session=${sessionToken}` }
        })).status()
      ).toBe(404);
      expect(
        (await request.post(`${web.url}/api/dashboard/installations/1001/repositories/org-secret/private-core/pulls/1/review`, {
          headers: { cookie: `reviewpilot_session=${sessionToken}; reviewpilot_csrf=${csrfToken}`, "x-csrf-token": csrfToken }
        })).status()
      ).toBe(404);
      expect(
        (await request.post(`${web.url}/api/dashboard/findings/${secretFinding.id}/feedback`, {
          headers: { cookie: `reviewpilot_session=${sessionToken}; reviewpilot_csrf=${csrfToken}`, "x-csrf-token": csrfToken },
          data: { verdict: "HELPFUL" }
        })).status()
      ).toBe(404);

      // 5. Security check: missing CSRF token -> 403
      expect(
        (await request.put(`${web.url}/api/dashboard/installations/1001/repositories/org-alpha/service/settings`, {
          headers: { cookie: `reviewpilot_session=${sessionToken}; reviewpilot_csrf=${csrfToken}` },
          data: { minSeverity: "High" }
        })).status()
      ).toBe(403);

      // 6. Authenticated Overview page shows real backend counts & cost unavailable
      await page.goto(`${web.url}/#/overview`);
      await page.reload();
      await expect(page.getByText("@alice")).toBeVisible();
      await expect(page.getByText("org-alpha/service #7").first()).toBeVisible();
      await expect(page.getByText("Cost unavailable")).toBeVisible();
      // Cross-tenant repo MUST NEVER appear
      await expect(page.getByText("org-secret/private-core")).toHaveCount(0);

      // 7. Repositories page & PR review queueing
      await page.getByRole("button", { name: "Repositories", exact: true }).click();
      await expect(page.getByRole("cell", { name: "org-alpha/service" })).toBeVisible();
      await page.getByRole("button", { name: "Queue review" }).click();
      await expect(page.getByText(/Review queued for org-alpha\/service #7/)).toBeVisible();

      // 8. Repository Settings update + persistence across page reload
      await page.getByRole("button", { name: "Settings", exact: true }).first().click();
      await expect(page.getByText("Using safe default settings")).toBeVisible();
      await page.getByLabel("MINIMUM SEVERITY").selectOption("High");
      await page.getByRole("button", { name: "Save settings" }).click();
      await expect(page.getByText("Saved settings for org-alpha/service.")).toBeVisible();
      await page.reload();
      await expect(page.getByLabel("MINIMUM SEVERITY")).toHaveValue("High");

      // 9. Pull Request Reviews + all 5 feedback verdicts + duplicate prevention
      await page.getByRole("button", { name: "PR Reviews" }).click();
      await page.getByRole("button", { name: /View 5 finding/ }).click();
      await expect(page.getByText("Unsafe eval call")).toBeVisible();

      const verdicts = ["Helpful", "Not Helpful", "Correct", "Incorrect", "False Positive"];
      for (let i = 0; i < verdicts.length; i += 1) {
        const btns = page.getByRole("button", { name: "Details & Feedback" });
        await btns.nth(i).click();
        await expect(page.getByText("Submit Feedback (FR-9)")).toBeVisible();
        await page.getByPlaceholder(/Explain why this finding/).fill(`E2E feedback ${verdicts[i]}`);
        await page.getByRole("button", { name: verdicts[i]!, exact: true }).click();
        await expect(page.getByText(/Feedback recorded/)).toBeVisible();
        await expect(page.getByText(/already submitted feedback/i)).toBeVisible();
        await page.getByRole("button", { name: /Back to Reviews/ }).click();
        await expect(page.getByText("Unsafe eval call")).toBeVisible();
      }

      // 10. Usage & Cost page shows Unavailable (never $0.00)
      await page.getByRole("button", { name: "Usage & Cost", exact: true }).click();
      await expect(page.getByText("openai/gpt-oss-120b")).toBeVisible();
      await expect(page.getByText("Pricing env vars or tokens not set")).toBeVisible();
      await expect(page.getByText("$0.00")).toHaveCount(0);

      // 11. Benchmark Results clearly separates deterministic vs live state
      const benchData = await (
        await request.get(`${web.url}/api/dashboard/benchmarks`, {
          headers: { cookie: `reviewpilot_session=${sessionToken}` }
        })
      ).json();
      await page.getByRole("button", { name: "Benchmarks" }).click();
      await expect(page.getByText(/NOT real LLM accuracy/)).toBeVisible();
      await page.getByRole("button", { name: "Live LLM" }).click();
      if (benchData.live === null) {
        await expect(page.getByText("Live LLM evaluation has not been run")).toBeVisible();
      } else {
        await expect(page.getByText(/Real live LLM evaluation/)).toBeVisible();
        // Also verify empty live state rendering explicitly via route override
        await page.route("**/api/dashboard/benchmarks*", (route) =>
          route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ...benchData, live: null })
          })
        );
        await page.goto(`${web.url}/#/benchmarks`);
        await page.reload();
        await page.getByRole("button", { name: "Live LLM" }).click();
        await expect(page.getByText("Live LLM evaluation has not been run")).toBeVisible();
        await page.unroute("**/api/dashboard/benchmarks*");
      }

      // 12. Error isolation: simulate /api/dashboard/usage 500 -> Usage shows alert while Overview still renders reviews
      await page.route("**/api/dashboard/usage*", (route) =>
        route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Simulated usage failure" }) })
      );
      await page.goto(`${web.url}/#/usage`);
      await page.reload();
      await expect(page.getByText("Simulated usage failure")).toBeVisible();
      await page.getByRole("button", { name: "Overview" }).click();
      await expect(page.getByText("org-alpha/service #7").first()).toBeVisible();
      await page.unroute("**/api/dashboard/usage*");

      // 13. Logout deletes session and returns to unauthenticated state
      await page.getByRole("button", { name: "Sign out" }).click();
      await expect(page.getByText("Sign in to access your ReviewPilot dashboard")).toBeVisible();
      expect(
        (await request.get(`${web.url}/api/auth/me`, {
          headers: { cookie: `reviewpilot_session=${sessionToken}` }
        })).status()
      ).toBe(401);
    } finally {
      await new Promise<void>((resolve) => web.server.close(() => resolve()));
      await api.close();
    }
  });

  test("renders honest loading and empty states when account has no installations or reviews", async ({ page }) => {
    const prisma = createInMemoryE2ePrisma();
    const persistence = createPersistenceUnit(prisma as never);
    const sessionRepository = createDashboardSessionRepository(prisma as never);

    const sessionToken = "e2e_empty_session_".padEnd(48, "y");
    const csrfToken = "e2e_empty_csrf_1234567890";
    await sessionRepository.create({
      sessionTokenHash: hashToken(sessionToken),
      githubUserId: "99",
      githubLogin: "empty-user",
      installationIds: [],
      expiresAt: new Date(Date.now() + 3600_000)
    });

    const emptyGhFactory = {
      forInstallation: (instId: number) => ({
        installationId: instId,
        async listInstallationRepositories() {
          return [];
        },
        async listOpenPullRequests() {
          return [];
        },
        async getPullRequest() {
          throw new Error("Unexpected getPullRequest call");
        }
      })
    };

    const api = await buildApp({
      env: { NODE_ENV: "test" },
      persistence,
      dashboardSessionRepository: sessionRepository,
      githubClientFactory: emptyGhFactory as never
    });
    const apiAddress = await api.listen({ host: "127.0.0.1", port: 0 });
    const web = await startProxyWebServer(apiAddress);

    try {
      const parsed = new URL(web.url);
      await page.context().addCookies([
        { name: "reviewpilot_session", value: sessionToken, domain: parsed.hostname, path: "/", httpOnly: true },
        { name: "reviewpilot_csrf", value: csrfToken, domain: parsed.hostname, path: "/", httpOnly: false }
      ]);

      // Hold /api/dashboard/reviews briefly to verify loading indicator
      let releaseReviews!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseReviews = resolve;
      });
      await page.route("**/api/dashboard/reviews*", async (route) => {
        await gate;
        await route.continue();
      });

      await page.goto(`${web.url}/#/overview`);
      await expect(page.getByText(/Loading/i).first()).toBeVisible();
      releaseReviews();

      await expect(page.getByText("@empty-user")).toBeVisible();
      await expect(page.getByText("No reviews recorded yet")).toBeVisible();

      await page.getByRole("button", { name: "Repositories", exact: true }).click();
      await expect(page.getByText("No active GitHub App installations")).toBeVisible();

      await page.getByRole("button", { name: "Usage & Cost", exact: true }).click();
      await expect(page.getByText("No usage records yet")).toBeVisible();
    } finally {
      await new Promise<void>((resolve) => web.server.close(() => resolve()));
      await api.close();
    }
  });
});
