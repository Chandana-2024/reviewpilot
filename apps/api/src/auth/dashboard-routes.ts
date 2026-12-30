import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { PersistenceUnit } from "../db/index.js";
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

  app.get("/api/dashboard/installations", async (request, reply) => {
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
            filePath: finding.filePath,
            line: finding.lineNumber,
            ruleId: finding.ruleId,
            title: finding.title,
            severity: finding.severity,
            description: finding.description,
            recommendation: finding.recommendation,
            source: finding.source
          }))
        }))
      };
    }
  );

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
      const repository = await client.getRepository(
        params.data.owner,
        params.data.repo
      );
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
        installationId: installation.installationId,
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
