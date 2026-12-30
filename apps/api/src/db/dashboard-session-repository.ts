import {
  type DashboardSessionRecord,
  type DashboardSessionRepository
} from "../auth/dashboard-session.js";
import type { PrismaClientLike } from "./client.js";

interface StoredDashboardSession {
  sessionTokenHash: string;
  githubUserId: string;
  githubLogin: string;
  installationIds: unknown;
  expiresAt: Date;
}

export function createDashboardSessionRepository(
  prisma: PrismaClientLike
): DashboardSessionRepository {
  if (!prisma.dashboardSession) {
    throw new Error("Prisma dashboardSession delegate is unavailable.");
  }
  const sessions = prisma.dashboardSession;

  return {
    async create(input: DashboardSessionRecord): Promise<void> {
      await sessions.deleteMany?.({
        where: { expiresAt: { lte: new Date() } }
      });
      await sessions.create({
        data: {
          sessionTokenHash: input.sessionTokenHash,
          githubUserId: input.githubUserId,
          githubLogin: input.githubLogin,
          installationIds: input.installationIds,
          expiresAt: input.expiresAt
        }
      });
    },

    async findByTokenHash(
      tokenHash: string
    ): Promise<DashboardSessionRecord | null> {
      const stored = (await sessions.findUnique({
        where: { sessionTokenHash: tokenHash }
      })) as StoredDashboardSession | null;
      if (!stored) return null;
      const ids = Array.isArray(stored.installationIds)
        ? stored.installationIds.filter(
            (id): id is number =>
              typeof id === "number" && Number.isSafeInteger(id) && id > 0
          )
        : [];
      return {
        sessionTokenHash: stored.sessionTokenHash,
        githubUserId: stored.githubUserId,
        githubLogin: stored.githubLogin,
        installationIds: ids,
        expiresAt: stored.expiresAt
      };
    },

    async deleteByTokenHash(tokenHash: string): Promise<void> {
      await sessions.deleteMany({
        where: { sessionTokenHash: tokenHash }
      });
    }
  };
}
