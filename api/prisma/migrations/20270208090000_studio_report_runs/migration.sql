CREATE TABLE "StudioReportRun" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "reportKey" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "occurrence" TEXT NOT NULL,
    "configVersion" INTEGER NOT NULL,
    "versionId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),
    "failureCode" TEXT,
    "result" JSONB,
    CONSTRAINT "StudioReportRun_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "StudioReportRun_companyId_reportKey_occurrence_key" ON "StudioReportRun"("companyId", "reportKey", "occurrence");
CREATE INDEX "StudioReportRun_status_nextAttemptAt_idx" ON "StudioReportRun"("status", "nextAttemptAt");
CREATE INDEX "StudioReportRun_companyId_nextAttemptAt_idx" ON "StudioReportRun"("companyId", "nextAttemptAt");
CREATE INDEX "StudioReportRun_result_idx" ON "StudioReportRun"("companyId", "reportKey", "locationId", "configVersion", "status", "occurrence");
