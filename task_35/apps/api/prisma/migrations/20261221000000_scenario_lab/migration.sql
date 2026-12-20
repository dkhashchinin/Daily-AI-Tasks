-- Task 5: Scenario Lab — saved «Что, если?» scenarios.
-- Full snapshot is persisted with each scenario so results stay
-- reproducible after restarts and portfolio changes.

CREATE TABLE "SavedScenario" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "parametersJson" TEXT NOT NULL,
    "sourceText" TEXT,
    "snapshotId" TEXT NOT NULL,
    "snapshotJson" TEXT NOT NULL,
    "dataMode" TEXT NOT NULL,
    "baseValueMinor" INTEGER NOT NULL,
    "simulatedValueMinor" INTEGER NOT NULL,
    "percentChange" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SavedScenario_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SavedScenario_userId_updatedAt_idx" ON "SavedScenario"("userId", "updatedAt");

ALTER TABLE "SavedScenario" ADD CONSTRAINT "SavedScenario_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
