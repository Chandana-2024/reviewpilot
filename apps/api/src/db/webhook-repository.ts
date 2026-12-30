import type { PrismaClientLike } from "./client.js";
import {
  isUniqueConstraintError,
  type WebhookDeliveryRecord,
  type WebhookDeliveryStatus
} from "./types.js";

export interface CreateWebhookDeliveryInput {
  deliveryId: string;
  event: string;
  action: string;
  installationId: number;
  repositoryId?: number | null | undefined;
  pullRequestNumber?: number | null | undefined;
  headSha?: string | null | undefined;
  status?: WebhookDeliveryStatus | undefined;
  installationRefId?: string | null | undefined;
}

export interface WebhookDeliveryRepository {
  create(input: CreateWebhookDeliveryInput): Promise<WebhookDeliveryRecord>;
  createIfNotExists(
    input: CreateWebhookDeliveryInput
  ): Promise<{ created: boolean }>;
  findByDeliveryId(deliveryId: string): Promise<WebhookDeliveryRecord | null>;
  markProcessed(deliveryId: string): Promise<WebhookDeliveryRecord>;
  markIgnored(deliveryId: string): Promise<WebhookDeliveryRecord>;
  markFailed(
    deliveryId: string,
    errorCode: string
  ): Promise<WebhookDeliveryRecord>;
}

function buildDeliveryData(input: CreateWebhookDeliveryInput) {
  return {
    deliveryId: input.deliveryId,
    event: input.event,
    action: input.action,
    installationId: input.installationId,
    repositoryId: input.repositoryId ?? null,
    pullRequestNumber: input.pullRequestNumber ?? null,
    headSha: input.headSha ?? null,
    status: input.status ?? "RECEIVED",
    installationRefId: input.installationRefId ?? null
  };
}

export function createWebhookDeliveryRepository(
  prisma: PrismaClientLike
): WebhookDeliveryRepository {
  return {
    async create(
      input: CreateWebhookDeliveryInput
    ): Promise<WebhookDeliveryRecord> {
      return (await prisma.webhookDelivery.create({
        data: buildDeliveryData(input)
      })) as WebhookDeliveryRecord;
    },

    async createIfNotExists(
      input: CreateWebhookDeliveryInput
    ): Promise<{ created: boolean }> {
      // Check first so normal redeliveries avoid triggering a PostgreSQL unique-constraint error.
      const existing = await this.findByDeliveryId(input.deliveryId);
      if (existing) {
        return { created: false };
      }

      const data = buildDeliveryData(input);

      // Use INSERT ... ON CONFLICT DO NOTHING when supported so concurrent duplicate
      // deliveries never abort the surrounding PostgreSQL transaction with 23505/25P02.
      if (typeof prisma.webhookDelivery.createMany === "function") {
        const result = await prisma.webhookDelivery.createMany({
          data: [data],
          skipDuplicates: true
        });
        return { created: result.count > 0 };
      }

      try {
        await prisma.webhookDelivery.create({ data });
        return { created: true };
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          return { created: false };
        }
        throw error;
      }
    },

    async findByDeliveryId(
      deliveryId: string
    ): Promise<WebhookDeliveryRecord | null> {
      return (await prisma.webhookDelivery.findUnique({
        where: { deliveryId }
      })) as WebhookDeliveryRecord | null;
    },

    async markProcessed(deliveryId: string): Promise<WebhookDeliveryRecord> {
      return (await prisma.webhookDelivery.update({
        where: { deliveryId },
        data: {
          status: "PROCESSED",
          processedAt: new Date(),
          errorCode: null
        }
      })) as WebhookDeliveryRecord;
    },

    async markIgnored(deliveryId: string): Promise<WebhookDeliveryRecord> {
      return (await prisma.webhookDelivery.update({
        where: { deliveryId },
        data: {
          status: "IGNORED",
          processedAt: new Date()
        }
      })) as WebhookDeliveryRecord;
    },

    async markFailed(
      deliveryId: string,
      errorCode: string
    ): Promise<WebhookDeliveryRecord> {
      return (await prisma.webhookDelivery.update({
        where: { deliveryId },
        data: {
          status: "FAILED",
          processedAt: new Date(),
          errorCode
        }
      })) as WebhookDeliveryRecord;
    }
  };
}
