-- AlterEnum
ALTER TYPE "OutboxEventStatus" ADD VALUE 'PROCESSING';

-- AlterTable
ALTER TABLE "ReviewJob" ADD COLUMN     "sequence" SERIAL NOT NULL;

-- AlterTable
ALTER TABLE "OutboxEvent" ADD COLUMN     "leaseExpiresAt" TIMESTAMP(3),
ADD COLUMN     "lockedAt" TIMESTAMP(3),
ADD COLUMN     "lockedBy" TEXT,
ADD COLUMN     "nextRetryAt" TIMESTAMP(3),
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateTable
CREATE TABLE "ReviewResult" (
    "id" TEXT NOT NULL,
    "reviewJobId" TEXT NOT NULL,
    "installationId" INTEGER NOT NULL,
    "repositoryId" INTEGER NOT NULL,
    "pullRequestNumber" INTEGER NOT NULL,
    "headSha" TEXT NOT NULL,
    "riskLevel" TEXT NOT NULL,
    "codeStrengthScore" INTEGER NOT NULL,
    "summary" TEXT NOT NULL,
    "aiReviewStatus" TEXT NOT NULL,
    "aiReviewMessage" TEXT,
    "filesReviewedCount" INTEGER NOT NULL DEFAULT 0,
    "totalFindingsCount" INTEGER NOT NULL DEFAULT 0,
    "presentedFindingsCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReviewResult_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReviewFinding" (
    "id" TEXT NOT NULL,
    "reviewResultId" TEXT NOT NULL,
    "findingKey" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "confidence" DOUBLE PRECISION,
    "filePath" TEXT NOT NULL,
    "lineNumber" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "recommendation" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "category" TEXT,
    "analyzer" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReviewFinding_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ReviewResult_reviewJobId_key" ON "ReviewResult"("reviewJobId");

-- CreateIndex
CREATE INDEX "ReviewResult_repositoryId_pullRequestNumber_createdAt_idx" ON "ReviewResult"("repositoryId", "pullRequestNumber", "createdAt");

-- CreateIndex
CREATE INDEX "ReviewResult_headSha_idx" ON "ReviewResult"("headSha");

-- CreateIndex
CREATE INDEX "ReviewFinding_reviewResultId_severity_idx" ON "ReviewFinding"("reviewResultId", "severity");

-- CreateIndex
CREATE INDEX "ReviewFinding_filePath_lineNumber_idx" ON "ReviewFinding"("filePath", "lineNumber");

-- CreateIndex
CREATE UNIQUE INDEX "ReviewFinding_reviewResultId_findingKey_key" ON "ReviewFinding"("reviewResultId", "findingKey");

-- CreateIndex
CREATE INDEX "ReviewJob_installationId_repositoryId_pullRequestNumber_cre_idx" ON "ReviewJob"("installationId", "repositoryId", "pullRequestNumber", "createdAt", "sequence", "id");

-- CreateIndex
CREATE INDEX "OutboxEvent_status_leaseExpiresAt_idx" ON "OutboxEvent"("status", "leaseExpiresAt");

-- CreateIndex
CREATE INDEX "OutboxEvent_status_nextRetryAt_createdAt_idx" ON "OutboxEvent"("status", "nextRetryAt", "createdAt");

-- AddForeignKey
ALTER TABLE "ReviewResult" ADD CONSTRAINT "ReviewResult_reviewJobId_fkey" FOREIGN KEY ("reviewJobId") REFERENCES "ReviewJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReviewFinding" ADD CONSTRAINT "ReviewFinding_reviewResultId_fkey" FOREIGN KEY ("reviewResultId") REFERENCES "ReviewResult"("id") ON DELETE CASCADE ON UPDATE CASCADE;
