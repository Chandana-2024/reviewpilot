import type { PrismaClientLike } from "./client.js";
import type {
  WebhookDeliveryRecord,
  WebhookDeliveryStatus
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
  findByDeliveryId(deliveryId: string): Promise<WebhookDeliveryRecord | null>;
  markProcessed(deliveryId: string): Promise<WebhookDeliveryRecord>;
  markIgnored(deliveryId: string): Promise<WebhookDeliveryRecord>;
  markFailed(
    deliveryId: string,
    errorCode: string
  ): Promise<WebhookDeliveryRecord>;
}

export function createWebhookDeliveryRepository(
  prisma: PrismaClientLike
): WebhookDeliveryRepository {
  return {
    async create(
      input: CreateWebhookDeliveryInput
    ): Promise<WebhookDeliveryRecord> {
      return (await prisma.webhookDelivery.create({
        data: {
          deliveryId: input.deliveryId,
          event: input.event,
          action: input.action,
          installationId: input.installationId,
          repositoryId: input.repositoryId ?? null,
          pullRequestNumber: input.pullRequestNumber ?? null,
          headSha: input.headSha ?? null,
          status: input.status ?? "RECEIVED",
          installationRefId: input.installationRefId ?? null
        }
      })) as WebhookDeliveryRecord;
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
