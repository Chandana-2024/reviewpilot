-- CreateEnum
CREATE TYPE "PrPublicationStatus" AS ENUM ('PENDING', 'PUBLISHING', 'PUBLISHED', 'FAILED');

-- CreateEnum
CREATE TYPE "PrCommentKind" AS ENUM ('SUMMARY', 'INLINE');

-- CreateEnum
CREATE TYPE "PrCommentStatus" AS ENUM ('ACTIVE', 'RESOLVED', 'OUTDATED', 'FAILED');

-- AlterTable
ALTER TABLE "ReviewResult" ADD COLUMN     "publicationAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "publicationErrorCode" TEXT,
ADD COLUMN     "publicationLeaseExpiresAt" TIMESTAMP(3),
ADD COLUMN     "publicationLockOwner" TEXT,
ADD COLUMN     "publicationStatus" "PrPublicationStatus" NOT NULL DEFAULT 'PENDING',
ADD COLUMN     "publishedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "PullRequestComment" (
    "id" TEXT NOT NULL,
    "installationId" INTEGER NOT NULL,
    "repositoryId" INTEGER NOT NULL,
    "pullRequestNumber" INTEGER NOT NULL,
    "kind" "PrCommentKind" NOT NULL,
    "commentKey" TEXT NOT NULL,
    "findingKey" TEXT,
    "headSha" TEXT NOT NULL,
    "filePath" TEXT,
    "lineNumber" INTEGER,
    "githubCommentId" TEXT,
    "githubReviewId" TEXT,
    "bodyHash" TEXT NOT NULL,
    "status" "PrCommentStatus" NOT NULL DEFAULT 'ACTIVE',
    "reviewResultId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PullRequestComment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PullRequestComment_repositoryId_pullRequestNumber_status_idx" ON "PullRequestComment"("repositoryId", "pullRequestNumber", "status");

-- CreateIndex
CREATE INDEX "PullRequestComment_reviewResultId_idx" ON "PullRequestComment"("reviewResultId");

-- CreateIndex
CREATE UNIQUE INDEX "PullRequestComment_repositoryId_pullRequestNumber_kind_comm_key" ON "PullRequestComment"("repositoryId", "pullRequestNumber", "kind", "commentKey");

-- CreateIndex
CREATE INDEX "ReviewResult_publicationStatus_publicationLeaseExpiresAt_idx" ON "ReviewResult"("publicationStatus", "publicationLeaseExpiresAt");

-- AddForeignKey
ALTER TABLE "PullRequestComment" ADD CONSTRAINT "PullRequestComment_reviewResultId_fkey" FOREIGN KEY ("reviewResultId") REFERENCES "ReviewResult"("id") ON DELETE SET NULL ON UPDATE CASCADE;
