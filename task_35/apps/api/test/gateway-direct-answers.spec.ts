import { describe, expect, it, vi } from "vitest";
import { ConfigService } from "../src/config/config.service";
import { BudgetService } from "../src/gateway/budget.service";
import { ModelRouter } from "../src/gateway/model-router";
import { DirectAnswersService } from "../src/gateway/direct-answers.service";
import type { PortfolioService } from "../src/portfolio/portfolio.service";

const SUMMARY = {
  totalValue: { amountMinor: 1_234_567, currency: "RUB" },
  investedValue: { amountMinor: 1_100_000, currency: "RUB" },
  profitOrLoss: { amountMinor: 134_567, currency: "RUB" },
  profitOrLossPercent: 12.24,
  positionsCount: 3,
  positions: [
    {
      ticker: "SBER",
      name: "Сбербанк",
      assetType: "stock" as const,
      sector: "Финансы",
      quantity: 10,
      averagePrice: { amountMinor: 25_000, currency: "RUB" },
      currentPrice: { amountMinor: 30_000, currency: "RUB" },
      marketValue: { amountMinor: 300_000, currency: "RUB" },
      profitOrLoss: { amountMinor: 50_000, currency: "RUB" },
      profitOrLossPercent: 20,
      weightPercent: 24.3,
    },
    {
      ticker: "LKOH",
      name: "Лукойл",
      assetType: "stock" as const,
      sector: "Нефть и газ",
      quantity: 5,
      averagePrice: { amountMinor: 100_000, currency: "RUB" },
      currentPrice: { amountMinor: 90_000, currency: "RUB" },
      marketValue: { amountMinor: 450_000, currency: "RUB" },
      profitOrLoss: { amountMinor: -50_000, currency: "RUB" },
      profitOrLossPercent: -10,
      weightPercent: 36.45,
    },
  ],
  assetAllocation: [],
  sectorAllocation: [],
};

function makeConfig(): ConfigService {
  const service = Object.create(ConfigService.prototype) as ConfigService;
  Object.defineProperty(service, "env", {
    value: { AI_MODEL: "m", AI_ECONOMY_MODEL: "e", AI_DIRECT_ENABLED: true },
  });
  return service;
}

function makeService(overrides: { watchlist?: Array<{ ticker: string; name: string }> } = {}) {
  const portfolio = {
    getPortfolioResponse: vi.fn(async () => ({
      summary: SUMMARY,
      dataMode: "mock",
      requestId: "req-1",
    })),
  } as unknown as PortfolioService;
  const prisma = {
    watchlistItem: { findMany: vi.fn(async () => overrides.watchlist ?? []) },
  };
  const router = new ModelRouter(makeConfig(), { cachedMode: () => null } as unknown as BudgetService);
  const metrics = { observeRoute: vi.fn() };
  return {
    service: new DirectAnswersService(
      portfolio,
      prisma as never,
      router,
      metrics as never,
    ),
    portfolio,
    prisma,
    metrics,
  };
}

describe("DirectAnswersService", () => {
  it("answers portfolio value from backend-of-record data", async () => {
    const { service, portfolio } = makeService();
    const answer = await service.tryAnswer("сколько стоит мой портфель?", "user-1");
    expect(answer).not.toBeNull();
    expect(answer!.kind).toBe("portfolio_value");
    // Intl ru-RU uses a non-breaking space as the thousands separator.
    expect(answer!.answer.replace(/[\u00A0\u202F]/g, " ")).toContain("12 345,67");
    expect(answer!.answer).toContain("3 позиций");
    expect(answer!.answer).toContain("mock");
    expect(portfolio.getPortfolioResponse).toHaveBeenCalledTimes(1);
  });

  it("answers top gainer and top loser", async () => {
    const { service } = makeService();
    const gainer = await service.tryAnswer("самая прибыльная позиция?", "user-1");
    expect(gainer!.kind).toBe("top_gainer");
    expect(gainer!.answer).toContain("SBER");
    expect(gainer!.answer).toContain("+20");

    const loser = await service.tryAnswer("самая убыточная позиция?", "user-1");
    expect(loser!.kind).toBe("top_loser");
    expect(loser!.answer).toContain("LKOH");
    expect(loser!.answer).toContain("-10");
  });

  it("answers the watchlist from the DB and degrades to null on DB errors", async () => {
    const { service, prisma } = makeService({
      watchlist: [
        { ticker: "SBER", name: "Сбербанк" },
        { ticker: "GAZP", name: "Газпром" },
      ],
    });
    const answer = await service.tryAnswer("что в моем избранном?", "user-9");
    expect(answer!.kind).toBe("watchlist");
    expect(answer!.answer).toContain("SBER (Сбербанк)");
    expect(prisma.watchlistItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "user-9" } }),
    );

    prisma.watchlistItem.findMany = vi.fn(async () => {
      throw new Error("db down");
    });
    const degraded = await service.tryAnswer("что в моем избранном?", "user-9");
    expect(degraded).toBeNull();
  });

  it("returns null for non-direct, mutating and complex questions", async () => {
    const { service, portfolio } = makeService();
    expect(await service.tryAnswer("расскажи анекдот", "user-1")).toBeNull();
    expect(await service.tryAnswer("добавь SBER в избранное", "user-1")).toBeNull();
    expect(await service.tryAnswer("сделай анализ рисков портфеля", "user-1")).toBeNull();
    expect(portfolio.getPortfolioResponse).not.toHaveBeenCalled();
  });
});
