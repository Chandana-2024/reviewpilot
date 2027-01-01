import type { PrismaClientLike } from "./client.js";
import {
  DatabaseUnavailableError,
  type RepositorySettingsRecord
} from "./types.js";

export interface RepositorySettingsInput {
  installationId: number;
  repositoryId: number;
  repositoryOwner: string;
  repositoryName: string;
  autoReviewEnabled?: boolean | undefined;
  minSeverity?: string | undefined;
  minConfidence?: number | undefined;
  maxComments?: number | undefined;
  reviewMode?: string | undefined;
  enableTypeCheck?: boolean | undefined;
  enableAstContext?: boolean | undefined;
  enableSemgrep?: boolean | undefined;
  enableGitleaks?: boolean | undefined;
  enableNpmAudit?: boolean | undefined;
  enableOsvScanner?: boolean | undefined;
  ignorePatterns?: string[] | undefined;
  includePatterns?: string[] | undefined;
  customInstructions?: string | null | undefined;
}

export interface EffectiveRepositorySettings {
  installationId: number;
  repositoryId: number;
  repositoryOwner: string;
  repositoryName: string;
  autoReviewEnabled: boolean;
  minSeverity: "Critical" | "High" | "Medium" | "Low" | "Info";
  minConfidence: number;
  maxComments: number;
  reviewMode: "changed-lines" | "full-file" | "hybrid";
  enableTypeCheck: boolean;
  enableAstContext: boolean;
  enableSemgrep: boolean;
  enableGitleaks: boolean;
  enableNpmAudit: boolean;
  enableOsvScanner: boolean;
  ignorePatterns: string[];
  includePatterns: string[];
  customInstructions: string | null;
  isDefault: boolean;
  updatedAt: Date | null;
}

export const DEFAULT_REPOSITORY_SETTINGS = {
  autoReviewEnabled: true,
  minSeverity: "Low" as const,
  minConfidence: 0.5,
  maxComments: 25,
  reviewMode: "changed-lines" as const,
  enableTypeCheck: true,
  enableAstContext: true,
  enableSemgrep: false,
  enableGitleaks: false,
  enableNpmAudit: false,
  enableOsvScanner: false,
  ignorePatterns: [] as string[],
  includePatterns: [] as string[],
  customInstructions: null as string | null
};

const VALID_SEVERITIES = new Set(["Critical", "High", "Medium", "Low", "Info"]);
const VALID_MODES = new Set(["changed-lines", "full-file", "hybrid"]);

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

export function buildDefaultRepositorySettings(params: {
  installationId: number;
  repositoryId: number;
  repositoryOwner: string;
  repositoryName: string;
}): EffectiveRepositorySettings {
  return {
    ...params,
    ...DEFAULT_REPOSITORY_SETTINGS,
    ignorePatterns: [],
    includePatterns: [],
    isDefault: true,
    updatedAt: null
  };
}

function toEffective(
  record: RepositorySettingsRecord
): EffectiveRepositorySettings {
  const minSeverity = VALID_SEVERITIES.has(record.minSeverity)
    ? (record.minSeverity as EffectiveRepositorySettings["minSeverity"])
    : DEFAULT_REPOSITORY_SETTINGS.minSeverity;
  const reviewMode = VALID_MODES.has(record.reviewMode)
    ? (record.reviewMode as EffectiveRepositorySettings["reviewMode"])
    : DEFAULT_REPOSITORY_SETTINGS.reviewMode;

  return {
    installationId: record.installationId,
    repositoryId: record.repositoryId,
    repositoryOwner: record.repositoryOwner,
    repositoryName: record.repositoryName,
    autoReviewEnabled: record.autoReviewEnabled,
    minSeverity,
    minConfidence: record.minConfidence,
    maxComments: record.maxComments,
    reviewMode,
    enableTypeCheck: record.enableTypeCheck,
    enableAstContext: record.enableAstContext,
    enableSemgrep: record.enableSemgrep,
    enableGitleaks: record.enableGitleaks,
    enableNpmAudit: record.enableNpmAudit,
    enableOsvScanner: record.enableOsvScanner,
    ignorePatterns: toStringArray(record.ignorePatterns),
    includePatterns: toStringArray(record.includePatterns),
    customInstructions: record.customInstructions ?? null,
    isDefault: false,
    updatedAt: record.updatedAt
  };
}

export interface RepositorySettingsRepository {
  findByRepository(
    installationId: number,
    repositoryId: number
  ): Promise<RepositorySettingsRecord | null>;
  getEffective(params: {
    installationId: number;
    repositoryId: number;
    repositoryOwner: string;
    repositoryName: string;
  }): Promise<EffectiveRepositorySettings>;
  upsert(input: RepositorySettingsInput): Promise<EffectiveRepositorySettings>;
}

export function createRepositorySettingsRepository(
  prisma: PrismaClientLike
): RepositorySettingsRepository {
  return {
    async findByRepository(
      installationId: number,
      repositoryId: number
    ): Promise<RepositorySettingsRecord | null> {
      if (!prisma.repositorySettings) return null;
      return (await prisma.repositorySettings.findUnique({
        where: {
          installationId_repositoryId: { installationId, repositoryId }
        }
      })) as RepositorySettingsRecord | null;
    },

    async getEffective(params): Promise<EffectiveRepositorySettings> {
      const stored = await this.findByRepository(
        params.installationId,
        params.repositoryId
      );
      if (!stored) {
        return buildDefaultRepositorySettings(params);
      }
      return toEffective(stored);
    },

    async upsert(
      input: RepositorySettingsInput
    ): Promise<EffectiveRepositorySettings> {
      if (!prisma.repositorySettings) {
        throw new DatabaseUnavailableError(
          "PrismaClientLike is missing repositorySettings delegate."
        );
      }
      try {
        const updateData: Record<string, unknown> = {
          repositoryOwner: input.repositoryOwner,
          repositoryName: input.repositoryName
        };
        if (input.autoReviewEnabled !== undefined) {
          updateData.autoReviewEnabled = input.autoReviewEnabled;
        }
        if (input.minSeverity !== undefined) {
          updateData.minSeverity = input.minSeverity;
        }
        if (input.minConfidence !== undefined) {
          updateData.minConfidence = input.minConfidence;
        }
        if (input.maxComments !== undefined) {
          updateData.maxComments = input.maxComments;
        }
        if (input.reviewMode !== undefined) {
          updateData.reviewMode = input.reviewMode;
        }
        if (input.enableTypeCheck !== undefined) {
          updateData.enableTypeCheck = input.enableTypeCheck;
        }
        if (input.enableAstContext !== undefined) {
          updateData.enableAstContext = input.enableAstContext;
        }
        if (input.enableSemgrep !== undefined) {
          updateData.enableSemgrep = input.enableSemgrep;
        }
        if (input.enableGitleaks !== undefined) {
          updateData.enableGitleaks = input.enableGitleaks;
        }
        if (input.enableNpmAudit !== undefined) {
          updateData.enableNpmAudit = input.enableNpmAudit;
        }
        if (input.enableOsvScanner !== undefined) {
          updateData.enableOsvScanner = input.enableOsvScanner;
        }
        if (input.ignorePatterns !== undefined) {
          updateData.ignorePatterns = input.ignorePatterns;
        }
        if (input.includePatterns !== undefined) {
          updateData.includePatterns = input.includePatterns;
        }
        if (input.customInstructions !== undefined) {
          updateData.customInstructions =
            input.customInstructions === null
              ? null
              : input.customInstructions.trim() || null;
        }

        const saved = (await prisma.repositorySettings.upsert({
          where: {
            installationId_repositoryId: {
              installationId: input.installationId,
              repositoryId: input.repositoryId
            }
          },
          create: {
            installationId: input.installationId,
            repositoryId: input.repositoryId,
            repositoryOwner: input.repositoryOwner,
            repositoryName: input.repositoryName,
            autoReviewEnabled:
              input.autoReviewEnabled ??
              DEFAULT_REPOSITORY_SETTINGS.autoReviewEnabled,
            minSeverity:
              input.minSeverity ?? DEFAULT_REPOSITORY_SETTINGS.minSeverity,
            minConfidence:
              input.minConfidence ?? DEFAULT_REPOSITORY_SETTINGS.minConfidence,
            maxComments:
              input.maxComments ?? DEFAULT_REPOSITORY_SETTINGS.maxComments,
            reviewMode:
              input.reviewMode ?? DEFAULT_REPOSITORY_SETTINGS.reviewMode,
            enableTypeCheck:
              input.enableTypeCheck ??
              DEFAULT_REPOSITORY_SETTINGS.enableTypeCheck,
            enableAstContext:
              input.enableAstContext ??
              DEFAULT_REPOSITORY_SETTINGS.enableAstContext,
            enableSemgrep:
              input.enableSemgrep ?? DEFAULT_REPOSITORY_SETTINGS.enableSemgrep,
            enableGitleaks:
              input.enableGitleaks ??
              DEFAULT_REPOSITORY_SETTINGS.enableGitleaks,
            enableNpmAudit:
              input.enableNpmAudit ??
              DEFAULT_REPOSITORY_SETTINGS.enableNpmAudit,
            enableOsvScanner:
              input.enableOsvScanner ??
              DEFAULT_REPOSITORY_SETTINGS.enableOsvScanner,
            ignorePatterns: input.ignorePatterns ?? [],
            includePatterns: input.includePatterns ?? [],
            customInstructions:
              input.customInstructions?.trim() || null
          },
          update: updateData
        })) as RepositorySettingsRecord;

        return toEffective(saved);
      } catch (error) {
        if (error instanceof DatabaseUnavailableError) {
          throw error;
        }
        const raw = error instanceof Error ? error.message : String(error);
        throw new DatabaseUnavailableError(
          `Failed to save repository settings: ${raw}`
        );
      }
    }
  };
}
