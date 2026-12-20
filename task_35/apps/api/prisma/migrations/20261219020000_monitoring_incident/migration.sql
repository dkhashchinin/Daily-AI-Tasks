-- Task 3, section 8: monitoring incidents (written by the Observer only)
-- and section 4: httpRequestId link for the request-trace endpoint.

ALTER TABLE "AiRequest" ADD COLUMN "httpRequestId" TEXT;
CREATE INDEX "AiRequest_httpRequestId_idx" ON "AiRequest"("httpRequestId");

CREATE TABLE "MonitoringIncident" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "resolvedNotifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MonitoringIncident_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MonitoringIncident_fingerprint_startedAt_key" ON "MonitoringIncident"("fingerprint", "startedAt");
CREATE INDEX "MonitoringIncident_status_idx" ON "MonitoringIncident"("status");
CREATE INDEX "MonitoringIncident_type_idx" ON "MonitoringIncident"("type");
