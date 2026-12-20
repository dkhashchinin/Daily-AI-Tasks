import { describe, expect, it, vi } from "vitest";
import { ConfigService } from "../src/config/config.service";
import { BudgetService } from "../src/gateway/budget.service";

function makeConfig(budgetRub = 10): ConfigService {
  const service = Object.create(ConfigService.prototype) as ConfigService;
  Object.defineProperty(service, "env", {
    value: {
      AI_DAILY_BUDGET_RUB: budgetRub,
      AI_BUDGET_TIMEZONE: "Europe/Moscow",
      AI_BUDGET_WARNING_PERCENT: 60,
      AI_BUDGET_ECONOMY_PERCENT: 80,
    },
  });
  return service;
}

function makePrisma(databaseConfigured = true) {
  return {
    databaseConfigured,
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => [{ spentRub: 0, reservedRub: 0, unknownCostCalls: 0 }]),
  };
}

const metricsStub = { setBudgetGauges: vi.fn(), observeBudgetRejection: vi.fn() };
const loggerStub = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe("BudgetService", () => {
  it("reserves budget when the day row can cover the amount", async () => {
    const prisma = makePrisma();
    const budget = new BudgetService(prisma as never, makeConfig(10), metricsStub as never, loggerStub as never);
    const result = await budget.reserve(1.5);
    expect(result.ok).toBe(true);
    // ensureDay INSERT + conditional UPDATE reserve
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
  });

  it("rejects with status when remaining budget is insufficient", async () => {
    const prisma = makePrisma();
    (prisma.$executeRaw as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async (strings: TemplateStringsArray) => {
        const sql = strings.join(" ");
        if (sql.includes("reservedRub")) return 0; // conditional UPDATE not matched
        return 1; // INSERT ok
      },
    );
    prisma.$queryRaw = vi.fn(async () => [{ spentRub: 9.5, reservedRub: 0, unknownCostCalls: 0 }]);
    const budget = new BudgetService(prisma as never, makeConfig(10), metricsStub as never, loggerStub as never);
    const result = await budget.reserve(2);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("insufficient");
    expect(result.status?.mode).toBe("ECONOMY"); // 95% of budget: ECONOMY, RESTRICTED only at >=100%
    expect(result.status?.spentRub).toBe(9.5);
  });

  it("settles: releases the reserve, adds the actual cost, counts unknown-cost calls", async () => {
    const prisma = makePrisma();
    const budget = new BudgetService(prisma as never, makeConfig(10), metricsStub as never, loggerStub as never);
    await budget.settle(0.5, 0.2, true);
    const calls = prisma.$executeRaw.mock.calls as unknown as Array<[TemplateStringsArray, ...unknown[]]>;
    const lastCall = calls[calls.length - 1]!;
    const sql = lastCall[0].join(" ");
    expect(sql).toContain("reservedRub");
    expect(sql).toContain("unknownCostCalls");
  });

  it("fails open when the DB is unavailable and reports disabled status", async () => {
    const prisma = makePrisma();
    prisma.$executeRaw = vi.fn(async () => {
      throw new Error("db down");
    });
    const budget = new BudgetService(prisma as never, makeConfig(10), metricsStub as never, loggerStub as never);
    const reserve = await budget.reserve(1);
    expect(reserve.ok).toBe(true);
    expect(reserve.reason).toBe("db_unavailable");
    const status = await budget.getStatus(true);
    expect(status.enabled).toBe(false);
    expect(status.mode).toBe("NORMAL");
  });

  it("short-circuits when the budget is disabled (0 RUB or no DB)", async () => {
    const prisma = makePrisma(false);
    const budget = new BudgetService(prisma as never, makeConfig(0), metricsStub as never, loggerStub as never);
    expect(budget.enabled).toBe(false);
    const reserve = await budget.reserve(5);
    expect(reserve.ok).toBe(true);
    expect(reserve.reason).toBe("budget_disabled");
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(budget.cachedMode()).toBeNull();
  });
});
