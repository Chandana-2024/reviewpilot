import type { PrismaClientLike } from "./client.js";
import type { InstallationRecord, InstallationStatus } from "./types.js";

export interface UpsertInstallationInput {
  installationId: number;
  accountLogin: string;
  accountType: string;
  status?: InstallationStatus | undefined;
}

export interface InstallationRepository {
  upsert(input: UpsertInstallationInput): Promise<InstallationRecord>;
  findByInstallationId(
    installationId: number
  ): Promise<InstallationRecord | null>;
  updateStatus(
    installationId: number,
    status: InstallationStatus
  ): Promise<InstallationRecord | null>;
}

export function createInstallationRepository(
  prisma: PrismaClientLike
): InstallationRepository {
  return {
    async upsert(input: UpsertInstallationInput): Promise<InstallationRecord> {
      const status: InstallationStatus = input.status ?? "ACTIVE";
      const deletedAt = status === "DELETED" ? new Date() : null;

      return (await prisma.installation.upsert({
        where: { installationId: input.installationId },
        create: {
          installationId: input.installationId,
          accountLogin: input.accountLogin,
          accountType: input.accountType,
          status,
          deletedAt
        },
        update: {
          accountLogin: input.accountLogin,
          accountType: input.accountType,
          status,
          deletedAt
        }
      })) as InstallationRecord;
    },

    async findByInstallationId(
      installationId: number
    ): Promise<InstallationRecord | null> {
      return (await prisma.installation.findUnique({
        where: { installationId }
      })) as InstallationRecord | null;
    },

    async updateStatus(
      installationId: number,
      status: InstallationStatus
    ): Promise<InstallationRecord | null> {
      const existing = await this.findByInstallationId(installationId);
      if (!existing) {
        return null;
      }

      return (await prisma.installation.update({
        where: { installationId },
        data: {
          status,
          deletedAt: status === "DELETED" ? new Date() : null
        }
      })) as InstallationRecord;
    }
  };
}
