CREATE TABLE "DashboardSession" (
    "id" TEXT NOT NULL,
    "sessionTokenHash" TEXT NOT NULL,
    "githubUserId" TEXT NOT NULL,
    "githubLogin" TEXT NOT NULL,
    "installationIds" JSONB NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DashboardSession_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DashboardSession_sessionTokenHash_key" ON "DashboardSession"("sessionTokenHash");
CREATE INDEX "DashboardSession_expiresAt_idx" ON "DashboardSession"("expiresAt");
CREATE INDEX "DashboardSession_githubUserId_idx" ON "DashboardSession"("githubUserId");
