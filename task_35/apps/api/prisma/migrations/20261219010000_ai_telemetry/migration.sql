-- Task 3: AI telemetry tables. Metadata only (ids, tokens, costs, latency,
-- statuses, tool names) — no prompt/response/user/portfolio content.

-- AlterTable: extend ToolCallLog with telemetry links and coarse status.
ALTER TABLE "ToolCallLog" ADD COLUMN "aiRequestId" TEXT;
ALTER TABLE "ToolCallLog" ADD COLUMN "status" TEXT;
ALTER TABLE "ToolCallLog" ADD COLUMN "errorType" TEXT;

-- CreateTable
CREATE TABLE "AiRequest" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source" TEXT NOT NULL,
    "callType" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "totalLatencyMs" INTEGER,
    "totalCostRub" DOUBLE PRECISION,
    "modelCallCount" INTEGER NOT NULL DEFAULT 0,
    "toolCallCount" INTEGER NOT NULL DEFAULT 0,
    "errorType" TEXT,
    CONSTRAINT "AiRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiModelCall" (
    "id" TEXT NOT NULL,
    "aiRequestId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "callType" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "cachedTokens" INTEGER,
    "costInputRub" DOUBLE PRECISION,
    "costOutputRub" DOUBLE PRECISION,
    "costTotalRub" DOUBLE PRECISION,
    "costStatus" TEXT NOT NULL DEFAULT 'unknown',
    "latencyMs" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "errorType" TEXT,
    "errorMessage" TEXT,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "agentIteration" INTEGER,
    CONSTRAINT "AiModelCall_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RagSearchLog" (
    "id" TEXT NOT NULL,
    "aiRequestId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "durationMs" INTEGER NOT NULL,
    "embeddingLatencyMs" INTEGER NOT NULL,
    "chunksReturned" INTEGER NOT NULL,
    "contextChars" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    CONSTRAINT "RagSearchLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ModelPricing" (
    "id" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "priceInputPer1M" DOUBLE PRECISION NOT NULL,
    "priceOutputPer1M" DOUBLE PRECISION NOT NULL,
    "priceCachedPer1M" DOUBLE PRECISION,
    "priceEmbeddingPer1M" DOUBLE PRECISION,
    "currency" TEXT NOT NULL DEFAULT 'RUB',
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ModelPricing_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ToolCallLog_aiRequestId_idx" ON "ToolCallLog"("aiRequestId");

-- CreateIndex
CREATE INDEX "AiRequest_createdAt_idx" ON "AiRequest"("createdAt");

-- CreateIndex
CREATE INDEX "AiRequest_callType_createdAt_idx" ON "AiRequest"("callType", "createdAt");

-- CreateIndex
CREATE INDEX "AiRequest_status_idx" ON "AiRequest"("status");

-- CreateIndex
CREATE INDEX "AiModelCall_createdAt_idx" ON "AiModelCall"("createdAt");

-- CreateIndex
CREATE INDEX "AiModelCall_model_callType_idx" ON "AiModelCall"("model", "callType");

-- CreateIndex
CREATE INDEX "AiModelCall_aiRequestId_idx" ON "AiModelCall"("aiRequestId");

-- CreateIndex
CREATE INDEX "AiModelCall_status_idx" ON "AiModelCall"("status");

-- CreateIndex
CREATE INDEX "RagSearchLog_createdAt_idx" ON "RagSearchLog"("createdAt");

-- CreateIndex
CREATE INDEX "RagSearchLog_aiRequestId_idx" ON "RagSearchLog"("aiRequestId");

-- CreateIndex
CREATE UNIQUE INDEX "ModelPricing_model_effectiveFrom_key" ON "ModelPricing"("model", "effectiveFrom");

-- CreateIndex
CREATE INDEX "ModelPricing_model_idx" ON "ModelPricing"("model");

-- AddForeignKey
ALTER TABLE "ToolCallLog" ADD CONSTRAINT "ToolCallLog_aiRequestId_fkey" FOREIGN KEY ("aiRequestId") REFERENCES "AiRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiModelCall" ADD CONSTRAINT "AiModelCall_aiRequestId_fkey" FOREIGN KEY ("aiRequestId") REFERENCES "AiRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RagSearchLog" ADD CONSTRAINT "RagSearchLog_aiRequestId_fkey" FOREIGN KEY ("aiRequestId") REFERENCES "AiRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;
