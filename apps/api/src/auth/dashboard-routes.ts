import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  DuplicateFeedbackError,
  type PersistenceUnit
} from "../db/index.js";
import type { GitHubInstallationClient } from "../github/index.js";
import type { DashboardSessionRepository } from "./dashboard-session.js";
import {
  hasValidDashboardCsrfToken,
  resolveDashboardSession
} from "./dashboard-session.js";

export interface DashboardGitHubClientFactory {
  forInstallation(installationId: number): GitHubInstallationClient;
}

export interface DashboardRoutesOptions {
  sessionRepository: DashboardSessionRepository;
  persistence: PersistenceUnit;
  githubClientFactory: DashboardGitHubClientFactory;
}

const InstallationParamsSchema = z.object({
  installationId: z.coerce.number().int().positive()
});
const RepositoryParamsSchema = InstallationParamsSchema.extend({
  owner: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/),
  repo: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/)
});
const PullRequestParamsSchema = RepositoryParamsSchema.extend({
  pullNumber: z.coerce.number().int().positive()
});
const FindingParamsSchema = z.object({
  findingId: z.string().trim().min(1).max(128)
});
const FindingFeedbackBodySchema = z
  .object({
    verdict: z.enum([
      "HELPFUL",
      "NOT_HELPFUL",
      "CORRECT",
      "INCORRECT",
      "FALSE_POSITIVE"
    ]),
    explanation: z.string().trim().max(1000).optional()
  })
  .strict();
const SafePatternSchema = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .refine((p) => !p.includes("..") && !/[\r\n\0]/.test(p), {
    message: "Invalid glob pattern."
  });
const RepositorySettingsBodySchema = z
  .object({
    autoReviewEnabled: z.boolean().optional(),
    minSeverity: z.enum(["Critical", "High", "Medium", "Low", "Info"]).optional(),
    minConfidence: z.number().finite().min(0).max(1).optional(),
    maxComments: z.number().int().min(0).max(200).optional(),
    reviewMode: z.enum(["changed-lines", "full-file", "hybrid"]).optional(),
    enableTypeCheck: z.boolean().optional(),
    enableAstContext: z.boolean().optional(),
    enableSemgrep: z.boolean().optional(),
    enableGitleaks: z.boolean().optional(),
    enableNpmAudit: z.boolean().optional(),
    enableOsvScanner: z.boolean().optional(),
    ignorePatterns: z.array(SafePatternSchema).max(50).optional(),
    includePatterns: z.array(SafePatternSchema).max(50).optional(),
    customInstructions: z.string().trim().max(2000).nullable().optional()
  })
  .strict();

const DASHBOARD_READ_ROUTE_CONFIG = {
  rateLimit: { max: 120, timeWindow: "1 minute" }
};

export async function registerDashboardRoutes(
  app: FastifyInstance,
  options: DashboardRoutesOptions
): Promise<void> {
  async function getSession(request: FastifyRequest) {
    const session = await resolveDashboardSession(
      request,
      options.sessionRepository
    );
    return session;
  }

  async function getActiveInstallation(
    installationId: number,
    allowedIds: readonly number[]
  ) {
    if (!allowedIds.includes(installationId)) return null;
    const installation =
      await options.persistence.installations.findByInstallationId(
        installationId
      );
    if (!installation || installation.status !== "ACTIVE") return null;
    return installation;
  }

  app.get(
    "/api/dashboard/installations",
    { config: DASHBOARD_READ_ROUTE_CONFIG },
    async (request, reply) => {
    const session = await getSession(request);
    if (!session) return reply.code(401).send({ error: "Authentication required." });

    const installations = [];
    for (const installationId of session.installationIds) {
      const record = await getActiveInstallation(
        installationId,
        session.installationIds
      );
      if (record) {
        installations.push({
          id: record.installationId,
          accountLogin: record.accountLogin,
          accountType: record.accountType
        });
      }
    }
    return { installations };
  });

  app.get<{ Params: { installationId: string } }>(
    "/api/dashboard/installations/:installationId/repositories",
    { config: DASHBOARD_READ_ROUTE_CONFIG },
    async (request, reply) => {
      const params = InstallationParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({ error: "Invalid installation ID." });
      }
      const session = await getSession(request);
      if (!session) return reply.code(401).send({ error: "Authentication required." });
      const installation = await getActiveInstallation(
        params.data.installationId,
        session.installationIds
      );
      if (!installation) {
        return reply.code(404).send({ error: "Installation not found." });
      }

      const client = options.githubClientFactory.forInstallation(
        installation.installationId
      );
      if (!client.listInstallationRepositories) {
        return reply.code(503).send({ error: "Repository listing is unavailable." });
      }
      return {
        repositories: await client.listInstallationRepositories()
      };
    }
  );

  app.get<{
    Params: { installationId: string; owner: string; repo: string };
  }>(
    "/api/dashboard/installations/:installationId/repositories/:owner/:repo/pulls",
    { config: DASHBOARD_READ_ROUTE_CONFIG },
    async (request, reply) => {
      const params = RepositoryParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({ error: "Invalid repository identifiers." });
      }
      const session = await getSession(request);
      if (!session) return reply.code(401).send({ error: "Authentication required." });
      const installation = await getActiveInstallation(
        params.data.installationId,
        session.installationIds
      );
      if (!installation) {
        return reply.code(404).send({ error: "Installation not found." });
      }

      const client = options.githubClientFactory.forInstallation(
        installation.installationId
      );
      const repositories = await client.listInstallationRepositories?.();
      if (!repositories) {
        return reply.code(503).send({ error: "Repository listing is unavailable." });
      }
      const repository = repositories.find(
        (item) =>
          item.owner.toLowerCase() === params.data.owner.toLowerCase() &&
          item.name.toLowerCase() === params.data.repo.toLowerCase()
      );
      if (!repository) {
        return reply.code(404).send({ error: "Repository not found." });
      }
      if (!client.listOpenPullRequests) {
        return reply.code(503).send({ error: "Pull request listing is unavailable." });
      }
      return {
        pullRequests: await client.listOpenPullRequests(
          repository.owner,
          repository.name
        )
      };
    }
  );

  app.get<{ Querystring: { limit?: string } }>(
    "/api/dashboard/reviews",
    { config: DASHBOARD_READ_ROUTE_CONFIG },
    async (request, reply) => {
      const session = await getSession(request);
      if (!session) return reply.code(401).send({ error: "Authentication required." });
      const requestedLimit = Number(request.query.limit ?? 25);
      if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) {
        return reply.code(400).send({ error: "limit must be an integer from 1 to 100." });
      }

      const activeIds: number[] = [];
      for (const installationId of session.installationIds) {
        if (
          await getActiveInstallation(installationId, session.installationIds)
        ) {
          activeIds.push(installationId);
        }
      }
      const reviews = await options.persistence.reviewResults.listRecentForInstallations(
        activeIds,
        requestedLimit
      );
      return {
        reviews: reviews.map(({ reviewJob, findings, ...result }) => ({
          ...result,
          repository:
            reviewJob?.repositoryOwner && reviewJob.repositoryName
              ? `${reviewJob.repositoryOwner}/${reviewJob.repositoryName}`
              : "Unknown repository",
          findings: findings.map((finding) => ({
            id: finding.findingKey,
            dbId: finding.id,
            filePath: finding.filePath,
            line: finding.lineNumber,
            startLine: finding.startLine ?? null,
            endLine: finding.endLine ?? null,
            ruleId: finding.ruleId,
            title: finding.title,
            severity: finding.severity,
            confidence: finding.confidence,
            evidence: finding.evidence ?? null,
            description: finding.description,
            recommendation: finding.recommendation,
            suggestedReplacement: finding.suggestedReplacement ?? null,
            model: finding.model ?? null,
            promptVersion: finding.promptVersion ?? null,
            verificationStatus: finding.verificationStatus ?? null,
            feedbackState: finding.feedbackState ?? "PENDING",
            category: finding.category ?? null,
            analyzer: finding.analyzer ?? null,
            source: finding.source
          }))
        }))
      };
    }
  );

  app.get<{ Params: { findingId: string } }>(
    "/api/dashboard/findings/:findingId/feedback",
    { config: DASHBOARD_READ_ROUTE_CONFIG },
    async (request, reply) => {
      const params = FindingParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({ error: "Invalid finding ID." });
      }
      const session = await getSession(request);
      if (!session) {
        return reply.code(401).send({ error: "Authentication required." });
      }

      const context = await options.persistence.findingFeedback.findFindingWithContext(
        params.data.findingId
      );
      if (!context) {
        return reply.code(404).send({ error: "Finding not found." });
      }
      const installation = await getActiveInstallation(
        context.reviewResult.installationId,
        session.installationIds
      );
      if (!installation) {
        return reply.code(404).send({ error: "Finding not found." });
      }

      const feedback = await options.persistence.findingFeedback.listByFindingId(
        context.finding.id
      );
      return {
        findingId: context.finding.id,
        feedbackState: context.finding.feedbackState ?? "PENDING",
        feedback
      };
    }
  );

  app.post<{ Params: { findingId: string } }>(
    "/api/dashboard/findings/:findingId/feedback",
    async (request, reply) => {
      const params = FindingParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({ error: "Invalid finding ID." });
      }
      const session = await getSession(request);
      if (!session) {
        return reply.code(401).send({ error: "Authentication required." });
      }
      if (!hasValidDashboardCsrfToken(request)) {
        return reply.code(403).send({ error: "Invalid CSRF token." });
      }

      const body = FindingFeedbackBodySchema.safeParse(request.body);
      if (!body.success) {
        return reply.code(400).send({
          error: "Invalid feedback payload.",
          details: body.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message
          }))
        });
      }

      const context = await options.persistence.findingFeedback.findFindingWithContext(
        params.data.findingId
      );
      if (!context) {
        return reply.code(404).send({ error: "Finding not found." });
      }
      const installation = await getActiveInstallation(
        context.reviewResult.installationId,
        session.installationIds
      );
      if (!installation) {
        return reply.code(404).send({ error: "Finding not found." });
      }

      try {
        const result = await options.persistence.findingFeedback.submitFeedback({
          findingId: context.finding.id,
          installationId: context.reviewResult.installationId,
          repositoryId: context.reviewResult.repositoryId,
          pullRequestNumber: context.reviewResult.pullRequestNumber,
          githubUserId: session.githubUserId,
          githubLogin: session.githubLogin,
          verdict: body.data.verdict,
          explanation: body.data.explanation
        });
        return reply.code(201).send(result);
      } catch (error) {
        if (error instanceof DuplicateFeedbackError) {
          return reply.code(409).send({
            error: error.message,
            code: error.code
          });
        }
        throw error;
      }
    }
  );

  async function resolveAuthorizedRepository(
    installationId: number,
    owner: string,
    repo: string,
    allowedInstallationIds: readonly number[]
  ) {
    const installation = await getActiveInstallation(
      installationId,
      allowedInstallationIds
    );
    if (!installation) {
      return { ok: false as const, error: "Installation not found.", status: 404 as const };
    }
    const client = options.githubClientFactory.forInstallation(
      installation.installationId
    );
    const repositories = await client.listInstallationRepositories?.();
    if (!repositories) {
      return {
        ok: false as const,
        error: "Repository listing is unavailable.",
        status: 503 as const
      };
    }
    const repository = repositories.find(
      (item) =>
        item.owner.toLowerCase() === owner.toLowerCase() &&
        item.name.toLowerCase() === repo.toLowerCase()
    );
    if (!repository) {
      return { ok: false as const, error: "Repository not found.", status: 404 as const };
    }
    return { ok: true as const, installation, repository };
  }

  app.get<{
    Params: { installationId: string; owner: string; repo: string };
  }>(
    "/api/dashboard/installations/:installationId/repositories/:owner/:repo/settings",
    { config: DASHBOARD_READ_ROUTE_CONFIG },
    async (request, reply) => {
      const params = RepositoryParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({ error: "Invalid repository identifiers." });
      }
      const session = await getSession(request);
      if (!session) {
        return reply.code(401).send({ error: "Authentication required." });
      }

      const resolved = await resolveAuthorizedRepository(
        params.data.installationId,
        params.data.owner,
        params.data.repo,
        session.installationIds
      );
      if (!resolved.ok) {
        return reply.code(resolved.status).send({ error: resolved.error });
      }

      const settings = await options.persistence.repositorySettings.getEffective({
        installationId: resolved.installation.installationId,
        repositoryId: resolved.repository.id,
        repositoryOwner: resolved.repository.owner,
        repositoryName: resolved.repository.name
      });
      return { settings };
    }
  );

  app.put<{
    Params: { installationId: string; owner: string; repo: string };
  }>(
    "/api/dashboard/installations/:installationId/repositories/:owner/:repo/settings",
    async (request, reply) => {
      const params = RepositoryParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({ error: "Invalid repository identifiers." });
      }
      const session = await getSession(request);
      if (!session) {
        return reply.code(401).send({ error: "Authentication required." });
      }
      if (!hasValidDashboardCsrfToken(request)) {
        return reply.code(403).send({ error: "Invalid CSRF token." });
      }

      const body = RepositorySettingsBodySchema.safeParse(request.body);
      if (!body.success) {
        return reply.code(400).send({
          error: "Invalid repository settings payload.",
          details: body.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message
          }))
        });
      }

      const resolved = await resolveAuthorizedRepository(
        params.data.installationId,
        params.data.owner,
        params.data.repo,
        session.installationIds
      );
      if (!resolved.ok) {
        return reply.code(resolved.status).send({ error: resolved.error });
      }

      const settings = await options.persistence.repositorySettings.upsert({
        installationId: resolved.installation.installationId,
        repositoryId: resolved.repository.id,
        repositoryOwner: resolved.repository.owner,
        repositoryName: resolved.repository.name,
        ...body.data
      });
      return reply.code(200).send({ settings });
    }
  );

  app.get<{ Querystring: { limit?: string } }>(
    "/api/dashboard/usage",
    { config: DASHBOARD_READ_ROUTE_CONFIG },
    async (request, reply) => {
      const session = await getSession(request);
      if (!session) {
        return reply.code(401).send({ error: "Authentication required." });
      }
      const requestedLimit = Number(request.query.limit ?? 100);
      if (
        !Number.isInteger(requestedLimit) ||
        requestedLimit < 1 ||
        requestedLimit > 200
      ) {
        return reply
          .code(400)
          .send({ error: "limit must be an integer from 1 to 200." });
      }

      const activeIds: number[] = [];
      for (const installationId of session.installationIds) {
        if (
          await getActiveInstallation(installationId, session.installationIds)
        ) {
          activeIds.push(installationId);
        }
      }

      const records =
        await options.persistence.reviewUsage.listForInstallations(
          activeIds,
          requestedLimit
        );

      const statusCounts = { completed: 0, failed: 0, superseded: 0, other: 0 };
      let inputTokens: number | null = null;
      let outputTokens: number | null = null;
      let totalTokens: number | null = null;
      let estimatedCostUsd: number | null = null;
      const durationsMs: number[] = [];
      const byModel = new Map<
        string,
        {
          provider: string;
          model: string;
          reviews: number;
          inputTokens: number | null;
          outputTokens: number | null;
          totalTokens: number | null;
          estimatedCostUsd: number | null;
        }
      >();
      const dailyVolume = new Map<
        string,
        { date: string; completed: number; failed: number; superseded: number }
      >();

      for (const rec of records) {
        if (rec.reviewStatus === "COMPLETED") statusCounts.completed += 1;
        else if (rec.reviewStatus === "FAILED") statusCounts.failed += 1;
        else if (rec.reviewStatus === "SUPERSEDED") statusCounts.superseded += 1;
        else statusCounts.other += 1;

        if (typeof rec.inputTokens === "number") {
          inputTokens = (inputTokens ?? 0) + rec.inputTokens;
        }
        if (typeof rec.outputTokens === "number") {
          outputTokens = (outputTokens ?? 0) + rec.outputTokens;
        }
        if (typeof rec.totalTokens === "number") {
          totalTokens = (totalTokens ?? 0) + rec.totalTokens;
        }
        if (typeof rec.estimatedCostUsd === "number") {
          estimatedCostUsd = Number(
            ((estimatedCostUsd ?? 0) + rec.estimatedCostUsd).toFixed(8)
          );
        }
        if (typeof rec.reviewDurationMs === "number") {
          durationsMs.push(rec.reviewDurationMs);
        }

        const day = new Date(rec.createdAt).toISOString().slice(0, 10);
        const dayEntry = dailyVolume.get(day) ?? {
          date: day,
          completed: 0,
          failed: 0,
          superseded: 0
        };
        if (rec.reviewStatus === "COMPLETED") dayEntry.completed += 1;
        else if (rec.reviewStatus === "FAILED") dayEntry.failed += 1;
        else if (rec.reviewStatus === "SUPERSEDED") dayEntry.superseded += 1;
        dailyVolume.set(day, dayEntry);

        const provider = rec.llmProvider ?? "deterministic-only";
        const model = rec.llmDetectorModel ?? rec.llmVerifierModel ?? "none";
        const modelKey = `${provider}::${model}`;
        const modelEntry = byModel.get(modelKey) ?? {
          provider,
          model,
          reviews: 0,
          inputTokens: null,
          outputTokens: null,
          totalTokens: null,
          estimatedCostUsd: null
        };
        modelEntry.reviews += 1;
        if (typeof rec.inputTokens === "number") {
          modelEntry.inputTokens =
            (modelEntry.inputTokens ?? 0) + rec.inputTokens;
        }
        if (typeof rec.outputTokens === "number") {
          modelEntry.outputTokens =
            (modelEntry.outputTokens ?? 0) + rec.outputTokens;
        }
        if (typeof rec.totalTokens === "number") {
          modelEntry.totalTokens =
            (modelEntry.totalTokens ?? 0) + rec.totalTokens;
        }
        if (typeof rec.estimatedCostUsd === "number") {
          modelEntry.estimatedCostUsd = Number(
            ((modelEntry.estimatedCostUsd ?? 0) + rec.estimatedCostUsd).toFixed(
              8
            )
          );
        }
        byModel.set(modelKey, modelEntry);
      }

      const sortedDurations = [...durationsMs].sort((a, b) => a - b);
      const meanLatencyMs =
        sortedDurations.length > 0
          ? Math.round(
              sortedDurations.reduce((sum, v) => sum + v, 0) /
                sortedDurations.length
            )
          : null;
      const medianLatencyMs =
        sortedDurations.length > 0
          ? sortedDurations[Math.floor(sortedDurations.length / 2)]!
          : null;
      const p95LatencyMs =
        sortedDurations.length > 0
          ? sortedDurations[
              Math.min(
                sortedDurations.length - 1,
                Math.ceil(sortedDurations.length * 0.95) - 1
              )
            ]!
          : null;

      return {
        totalRecords: records.length,
        statusCounts,
        tokens: {
          inputTokens,
          outputTokens,
          totalTokens
        },
        estimatedCostUsd,
        latency: {
          meanLatencyMs,
          medianLatencyMs,
          p95LatencyMs
        },
        byModel: [...byModel.values()],
        dailyVolume: [...dailyVolume.values()].sort((a, b) =>
          a.date.localeCompare(b.date)
        ),
        records
      };
    }
  );

  app.get(
    "/api/dashboard/benchmarks",
    { config: DASHBOARD_READ_ROUTE_CONFIG },
    async (request, reply) => {
    const session = await getSession(request);
    if (!session) {
      return reply.code(401).send({ error: "Authentication required." });
    }

    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const readJsonIfExists = (filePath: string): unknown | null => {
      try {
        if (!existsSync(filePath)) return null;
        return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      } catch {
        return null;
      }
    };

    const detReportPath = path.resolve(
      currentDir,
      "../../../../benchmark-reports/benchmark-deterministic.json"
    );
    const detBaselinePath = path.resolve(
      currentDir,
      "../../benchmark/baseline.deterministic.json"
    );
    const liveReportPath = path.resolve(
      currentDir,
      "../../../../benchmark-reports/benchmark-live.json"
    );

    const deterministic =
      readJsonIfExists(detReportPath) ?? readJsonIfExists(detBaselinePath);
    const live = readJsonIfExists(liveReportPath);

    return {
      deterministic,
      live
    };
  });

  app.post<{
    Params: {
      installationId: string;
      owner: string;
      repo: string;
      pullNumber: string;
    };
  }>(
    "/api/dashboard/installations/:installationId/repositories/:owner/:repo/pulls/:pullNumber/review",
    async (request, reply) => {
      const params = PullRequestParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({ error: "Invalid pull request identifiers." });
      }
      const session = await getSession(request);
      if (!session) return reply.code(401).send({ error: "Authentication required." });
      if (!hasValidDashboardCsrfToken(request)) {
        return reply.code(403).send({ error: "Invalid CSRF token." });
      }
      const resolved = await resolveAuthorizedRepository(
        params.data.installationId,
        params.data.owner,
        params.data.repo,
        session.installationIds
      );
      if (!resolved.ok) {
        return reply.code(resolved.status).send({ error: resolved.error });
      }

      const client = options.githubClientFactory.forInstallation(
        resolved.installation.installationId
      );
      const repository = resolved.repository;
      const pullRequest = await client.getPullRequest(
        repository.owner,
        repository.name,
        params.data.pullNumber
      );
      if (pullRequest.state !== "open") {
        return reply.code(409).send({ error: "Only open pull requests can be reviewed." });
      }

      const recorded = await options.persistence.recordWebhookDeliveryWithOutbox({
        event: "pull_request",
        action: "synchronize",
        deliveryId: `dashboard-${randomUUID()}`,
        installationId: resolved.installation.installationId,
        repository: {
          id: repository.id,
          owner: repository.owner,
          name: repository.name,
          fullName: repository.fullName,
          defaultBranch: repository.defaultBranch,
          isPrivate: repository.isPrivate
        },
        pullRequest: {
          id: pullRequest.id,
          number: pullRequest.number,
          title: pullRequest.title,
          state: pullRequest.state,
          draft: pullRequest.draft,
          baseSha: pullRequest.baseSha,
          baseRef: pullRequest.baseRef,
          headSha: pullRequest.headSha,
          headRef: pullRequest.headRef
        }
      });
      return reply.code(202).send({
        accepted: true,
        duplicate: recorded.duplicateJob,
        jobId: recorded.jobId,
        status: recorded.reviewJobStatus ?? "PENDING"
      });
    }
  );
}
