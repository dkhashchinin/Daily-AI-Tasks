-- Task 4 section 8: daily AI budget ledger.
-- One row per budget day (YYYY-MM-DD in AI_BUDGET_TIMEZONE); reserve/spend
-- accounting uses atomic conditional UPDATEs against these columns.

CREATE TABLE "AiBudgetDay" (
    "id" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "budgetRub" DOUBLE PRECISION NOT NULL,
    "reservedRub" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "spentRub" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "unknownCostCalls" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AiBudgetDay_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AiBudgetDay_day_key" ON "AiBudgetDay"("day");
CREATE INDEX "AiBudgetDay_day_idx" ON "AiBudgetDay"("day");
