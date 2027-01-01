-- CreateEnum
CREATE TYPE "FindingVerificationStatus" AS ENUM ('VERIFIED', 'REJECTED', 'UNCERTAIN', 'UNAVAILABLE');

-- CreateEnum
CREATE TYPE "FindingFeedbackState" AS ENUM ('PENDING', 'ACCEPTED', 'DISMISSED', 'FALSE_POSITIVE', 'RESOLVED');

-- CreateEnum
CREATE TYPE "FindingFeedbackVerdict" AS ENUM ('HELPFUL', 'NOT_HELPFUL', 'CORRECT', 'INCORRECT', 'FALSE_POSITIVE');

-- AlterTable (additive, backward-compatible with existing ReviewResult rows)
ALTER TABLE "ReviewResult"
  ADD COLUMN "dimensionScores" JSONB,
  ADD COLUMN "limitedConfidence" JSONB,
  ADD COLUMN "reviewStatus" TEXT NOT NULL DEFAULT 'COMPLETED',
  ADD COLUMN "completedAt" TIMESTAMP(3),
  ADD COLUMN "llmProvider" TEXT,
  ADD COLUMN "llmDetectorModel" TEXT,
  ADD COLUMN "llmVerifierModel" TEXT,
  ADD COLUMN "reviewDurationMs" INTEGER,
  ADD COLUMN "inputTokens" INTEGER,
  ADD COLUMN "outputTokens" INTEGER,
  ADD COLUMN "totalTokens" INTEGER,
  ADD COLUMN "estimatedCostUsd" DOUBLE PRECISION;

-- AlterTable (additive, backward-compatible with existing ReviewFinding rows)
ALTER TABLE "ReviewFinding"
  ADD COLUMN "startLine" INTEGER,
  ADD COLUMN "endLine" INTEGER,
  ADD COLUMN "evidence" TEXT,
  ADD COLUMN "suggestedReplacement" TEXT,
  ADD COLUMN "model" TEXT,
  ADD COLUMN "promptVersion" TEXT,
  ADD COLUMN "verificationStatus" "FindingVerificationStatus",
  ADD COLUMN "feedbackState" "FindingFeedbackState" NOT NULL DEFAULT 'PENDING';

-- CreateTable
CREATE TABLE "FindingFeedback" (
    "id" TEXT NOT NULL,
    "reviewFindingId" TEXT NOT NULL,
    "installationId" INTEGER NOT NULL,
    "repositoryId" INTEGER NOT NULL,
    "pullRequestNumber" INTEGER NOT NULL,
    "githubUserId" TEXT NOT NULL,
    "githubLogin" TEXT NOT NULL,
    "verdict" "FindingFeedbackVerdict" NOT NULL,
    "explanation" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FindingFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RepositorySettings" (
    "id" TEXT NOT NULL,
    "installationId" INTEGER NOT NULL,
    "repositoryId" INTEGER NOT NULL,
    "repositoryOwner" TEXT NOT NULL,
    "repositoryName" TEXT NOT NULL,
    "autoReviewEnabled" BOOLEAN NOT NULL DEFAULT true,
    "minSeverity" TEXT NOT NULL DEFAULT 'Low',
    "minConfidence" DOUBLE PRECISION NOT NULL DEFAULT 0.5,
    "maxComments" INTEGER NOT NULL DEFAULT 25,
    "reviewMode" TEXT NOT NULL DEFAULT 'changed-lines',
    "enableTypeCheck" BOOLEAN NOT NULL DEFAULT true,
    "enableAstContext" BOOLEAN NOT NULL DEFAULT true,
    "enableSemgrep" BOOLEAN NOT NULL DEFAULT false,
    "enableGitleaks" BOOLEAN NOT NULL DEFAULT false,
    "enableNpmAudit" BOOLEAN NOT NULL DEFAULT false,
    "enableOsvScanner" BOOLEAN NOT NULL DEFAULT false,
    "ignorePatterns" JSONB NOT NULL DEFAULT '[]',
    "includePatterns" JSONB NOT NULL DEFAULT '[]',
    "customInstructions" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RepositorySettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReviewUsageRecord" (
    "id" TEXT NOT NULL,
    "reviewJobId" TEXT NOT NULL,
    "installationId" INTEGER NOT NULL,
    "repositoryId" INTEGER NOT NULL,
    "pullRequestNumber" INTEGER NOT NULL,
    "reviewStatus" TEXT NOT NULL,
    "llmProvider" TEXT,
    "llmDetectorModel" TEXT,
    "llmVerifierModel" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "totalTokens" INTEGER,
    "estimatedCostUsd" DOUBLE PRECISION,
    "reviewDurationMs" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReviewUsageRecord_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ReviewResult_installationId_repositoryId_createdAt_idx" ON "ReviewResult"("installationId", "repositoryId", "createdAt");

-- CreateIndex
CREATE INDEX "ReviewFinding_reviewResultId_feedbackState_idx" ON "ReviewFinding"("reviewResultId", "feedbackState");

-- CreateIndex
CREATE UNIQUE INDEX "FindingFeedback_reviewFindingId_githubUserId_key" ON "FindingFeedback"("reviewFindingId", "githubUserId");

-- CreateIndex
CREATE INDEX "FindingFeedback_installationId_repositoryId_idx" ON "FindingFeedback"("installationId", "repositoryId");

-- CreateIndex
CREATE INDEX "FindingFeedback_reviewFindingId_verdict_idx" ON "FindingFeedback"("reviewFindingId", "verdict");

-- CreateIndex
CREATE INDEX "FindingFeedback_githubUserId_idx" ON "FindingFeedback"("githubUserId");

-- CreateIndex
CREATE UNIQUE INDEX "RepositorySettings_installationId_repositoryId_key" ON "RepositorySettings"("installationId", "repositoryId");

-- CreateIndex
CREATE INDEX "RepositorySettings_installationId_idx" ON "RepositorySettings"("installationId");

-- CreateIndex
CREATE INDEX "RepositorySettings_repositoryId_idx" ON "RepositorySettings"("repositoryId");

-- CreateIndex
CREATE UNIQUE INDEX "ReviewUsageRecord_reviewJobId_key" ON "ReviewUsageRecord"("reviewJobId");

-- CreateIndex
CREATE INDEX "ReviewUsageRecord_installationId_repositoryId_createdAt_idx" ON "ReviewUsageRecord"("installationId", "repositoryId", "createdAt");

-- CreateIndex
CREATE INDEX "ReviewUsageRecord_reviewStatus_createdAt_idx" ON "ReviewUsageRecord"("reviewStatus", "createdAt");

-- AddForeignKey
ALTER TABLE "FindingFeedback" ADD CONSTRAINT "FindingFeedback_reviewFindingId_fkey" FOREIGN KEY ("reviewFindingId") REFERENCES "ReviewFinding"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReviewUsageRecord" ADD CONSTRAINT "ReviewUsageRecord_reviewJobId_fkey" FOREIGN KEY ("reviewJobId") REFERENCES "ReviewJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;
