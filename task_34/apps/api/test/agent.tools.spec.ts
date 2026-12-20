import { describe, expect, it, vi } from "vitest";
import { ConfigService } from "../src/config/config.service";
import type { PortfolioService } from "../src/portfolio/portfolio.service";
import type { PriceHistoryService } from "../src/portfolio/price-history.service";
import type { RagService } from "../src/rag/rag.service";
import { ToolsRegistry } from "../src/agent/tools/tools.registry";
import { resolveInstrument } from "../src/agent/tools/resolve-instrument";

function makeConfig(): ConfigService {
  const service = Object.create(ConfigService.prototype) as ConfigService;
  Object.defineProperty(service, "env", {
    value: {
      BROKER_MODE: "mock",
      KNOWLEDGE_TOP_K: 5,
      KNOWLEDGE_RELEVANCE_THRESHOLD: 0.3,
    },
  });
  return service;
}

const DEMO_RESPONSE = {
  portfolio: {
    isDemo: true,
    name: "Демо-портфель",
    currency: "RUB",
    positions: [
      {
        ticker: "SBER",
        name: "Сбербанк",
        assetType: "stock" as const,
        quantity: 100,
        averagePrice: { amountMinor: 250_00, currency: "RUB" },
        currentPrice: { amountMinor: 315_00, currency: "RUB" },
        currency: "RUB",
      },
      {
        ticker: "LKOH",
        name: "Лукойл",
        assetType: "stock" as const,
        quantity: 4,
        averagePrice: { amountMinor: 7000_00, currency: "RUB" },
        currentPrice: { amountMinor: 6500_00, currency: "RUB" },
        currency: "RUB",
      },
    ],
  },
  summary: {
    totalValue: { amountMinor: 644_253_25, currency: "RUB" },
    investedValue: { amountMinor: 600_000_00, currency: "RUB" },
    profitOrLoss: { amountMinor: 44_253_25, currency: "RUB" },
    profitOrLossPercent: 7.38,
    positionsCount: 2,
    positions: [
      {
        ticker: "SBER",
        name: "Сбербанк",
        assetType: "stock" as const,
        sector: "Финансы",
        quantity: 100,
        averagePrice: { amountMinor: 250_00, currency: "RUB" },
        currentPrice: { amountMinor: 315_00, currency: "RUB" },
        marketValue: { amountMinor: 3_150_000, currency: "RUB" },
        profitOrLoss: { amountMinor: 650_000, currency: "RUB" },
        profitOrLossPercent: 26,
        weightPercent: 48.88,
      },
      {
        ticker: "LKOH",
        name: "Лукойл",
        assetType: "stock" as const,
        sector: "Нефть и газ",
        quantity: 4,
        averagePrice: { amountMinor: 7000_00, currency: "RUB" },
        currentPrice: { amountMinor: 6500_00, currency: "RUB" },
        marketValue: { amountMinor: 2_600_000, currency: "RUB" },
        profitOrLoss: { amountMinor: -200_000, currency: "RUB" },
        profitOrLossPercent: -7.14,
        weightPercent: 4.04,
      },
    ],
    assetAllocation: [],
    sectorAllocation: [],
  },
  dataMode: "mock" as const,
  requestId: "test-req",
};

function makePortfolioService(): PortfolioService {
  return { getPortfolioResponse: vi.fn(async () => DEMO_RESPONSE) } as unknown as PortfolioService;
}

function makeRegistry(prismaOverrides: Record<string, unknown> = {}) {
  const prisma = {
    watchlistItem: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "wl-1",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        ...data,
      })),
      ...(prismaOverrides.watchlistItem as object | undefined),
    },
    note: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "note-1",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        ...data,
      })),
    },
    priceAlert: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "alert-1",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        direction: data.direction,
        ...data,
      })),
    },
  };
  const rag = { search: vi.fn(async () => []) } as unknown as RagService;
  const priceHistory = {
    history: vi.fn(
      (
        ticker: string,
        name: string,
        currentPriceRub: number,
        days: number,
      ) => ({
        ticker,
        name,
        isDemo: true as const,
        note: "demo",
        periodDays: days,
        points: [],
        firstCloseRub: currentPriceRub,
        lastCloseRub: currentPriceRub,
        changePercent: 0,
      }),
    ),
  } as unknown as PriceHistoryService;
  const registry = new ToolsRegistry(
    makePortfolioService(),
    priceHistory,
    rag,
    prisma as never,
    makeConfig(),
  );
  return { registry, prisma, rag, priceHistory };
}

describe("ToolsRegistry", () => {
  it("exposes exactly 12 tools with provider-ready schemas", () => {
    const { registry } = makeRegistry();
    expect(registry.names().sort()).toEqual(
      [
        "add_to_watchlist",
        "calculate_allocation",
        "create_note",
        "create_price_alert",
        "delete_note",
        "delete_price_alert",
        "get_portfolio",
        "get_positions",
        "get_price_history",
        "get_user_lists",
        "remove_from_watchlist",
        "search_knowledge_base",
      ].sort(),
    );
    for (const spec of registry.listForProvider()) {
      expect(spec.type).toBe("function");
      expect(spec.function.description.length).toBeGreaterThan(10);
      expect(spec.function.parameters).toHaveProperty("properties");
      expect(spec.function.parameters).not.toHaveProperty("$schema");
    }
  });

  it("marks mutating tools so the loop can defer them to confirmation", () => {
    const { registry } = makeRegistry();
    for (const name of ["get_portfolio", "get_positions", "calculate_allocation", "get_price_history", "search_knowledge_base", "get_user_lists"]) {
      expect(registry.get(name)?.mutates).toBe(false);
      expect(registry.get(name)?.handler).toBeDefined();
    }
    for (const name of ["add_to_watchlist", "create_note", "create_price_alert", "remove_from_watchlist", "delete_note", "delete_price_alert"]) {
      const tool = registry.get(name);
      expect(tool?.mutates).toBe(true);
      expect(tool?.describe).toBeDefined();
    }
  });

  it("get_positions filters and sorts losers first", async () => {
    const { registry } = makeRegistry();
    const result = (await registry.get("get_positions")?.handler?.(
      { assetType: "stock", losersOnly: true },
      { requestId: "r", userId: "u", dataMode: "mock" },
    )) as { total: number; positions: Array<{ ticker: string }> };
    expect(result.total).toBe(1);
    expect(result.positions[0]?.ticker).toBe("LKOH");
  });

  it("get_portfolio reports rubles, not kopecks", async () => {
    const { registry } = makeRegistry();
    const result = (await registry.get("get_portfolio")?.handler?.({}, {
      requestId: "r",
      userId: "u",
      dataMode: "mock",
    })) as { totalValue: { amount: number }; positionsCount: number };
    expect(result.totalValue.amount).toBeCloseTo(644_253.25, 1);
    expect(result.positionsCount).toBe(2);
  });

  it("get_price_history resolves a Russian name and stays deterministic", async () => {
    const { registry, priceHistory } = makeRegistry();
    await registry.get("get_price_history")?.handler?.({ instrument: "Сбербанк", days: 30 }, {
      requestId: "r",
      userId: "u",
      dataMode: "mock",
    });
    // Positions in this fixture have no id, so the 5th arg is undefined.
    expect(priceHistory.history).toHaveBeenCalledWith("SBER", "Сбербанк", 315, 30, undefined);
  });

  it("get_price_history honestly fails for an unknown ticker", async () => {
    const { registry } = makeRegistry();
    await expect(
      registry.get("get_price_history")?.handler?.({ instrument: "XYZQQ" }, {
        requestId: "r",
        userId: "u",
        dataMode: "mock",
      }),
    ).rejects.toThrow(/не найден/i);
  });

  it("search_knowledge_base formats refs and warns when nothing found", async () => {
    const { registry, rag } = makeRegistry();
    (rag.search as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { documentSlug: "my-investment-strategy", documentTitle: "Моя инвестиционная стратегия", chunkIndex: 2, text: "Облигации ≥25%", similarity: 0.87 },
    ]);
    const result = (await registry.get("search_knowledge_base")?.handler?.({ query: "доля облигаций" }, {
      requestId: "r",
      userId: "u",
      dataMode: "mock",
    })) as { results: Array<{ ref: number }>; citationsNote: string };
    expect(result.results[0]?.ref).toBe(1);
    expect(result.citationsNote).toContain("[1]");

    const empty = (await registry.get("search_knowledge_base")?.handler?.({ query: "абракадабра" }, {
      requestId: "r",
      userId: "u",
      dataMode: "mock",
    })) as { results: unknown[]; citationsNote: string };
    expect(empty.results).toHaveLength(0);
    expect(empty.citationsNote).toContain("не придумывай");
  });

  it("add_to_watchlist creates the item or reports it already exists", async () => {
    const { registry, prisma } = makeRegistry();
    const created = (await registry.get("add_to_watchlist")?.handler?.({ instrument: "SBER" }, {
      requestId: "r",
      userId: "u1",
      dataMode: "mock",
    })) as { created: boolean; ticker: string };
    expect(created).toMatchObject({ created: true, ticker: "SBER" });
    expect(prisma.watchlistItem.create).toHaveBeenCalled();

    (prisma.watchlistItem.findUnique as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ id: "wl-1" });
    const again = (await registry.get("add_to_watchlist")?.handler?.({ instrument: "SBER" }, {
      requestId: "r",
      userId: "u1",
      dataMode: "mock",
    })) as { created: boolean; alreadyPresent: boolean };
    expect(again).toEqual({ created: false, alreadyPresent: true, ticker: "SBER", name: "Сбербанк" });
  });

  it("add_to_watchlist refuses unknown instruments without creating anything", async () => {
    const { registry, prisma } = makeRegistry();
    await expect(
      registry.get("add_to_watchlist")?.handler?.({ instrument: "NOTREAL" }, {
        requestId: "r",
        userId: "u1",
        dataMode: "mock",
      }),
    ).rejects.toThrow(/не найден/i);
    expect(prisma.watchlistItem.create).not.toHaveBeenCalled();
  });

  it("create_price_alert stores price in minor units", async () => {
    const { registry, prisma } = makeRegistry();
    const result = (await registry.get("create_price_alert")?.handler?.(
      { instrument: "Сбербанк", direction: "above", priceRub: 320.5 },
      { requestId: "r", userId: "u1", dataMode: "mock" },
    )) as { priceRub: number };
    expect(result.priceRub).toBe(320.5);
    expect(prisma.priceAlert.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ ticker: "SBER", direction: "above", priceMinor: 32050, currency: "RUB" }),
    });
  });
});

describe("resolveInstrument", () => {
  it("matches ticker, name and aliases case-insensitively", () => {
    expect(resolveInstrument({ query: "sber", positions: [] })?.ticker).toBe("SBER");
    expect(resolveInstrument({ query: "Сбербанк", positions: [] })?.ticker).toBe("SBER");
    expect(resolveInstrument({ query: "  ГАЗПРОМ  ", positions: [] })?.ticker).toBe("GAZP");
    expect(resolveInstrument({ query: "ОФЗ", positions: [] })).toBeNull();
  });

  it("prefers portfolio positions over the static catalog", () => {
    const positions = [
      {
        ticker: "GAZP",
        name: "Газпром",
        assetType: "stock" as const,
        quantity: 10,
        averagePrice: { amountMinor: 1, currency: "RUB" },
        currentPrice: { amountMinor: 1, currency: "RUB" },
        currency: "RUB",
      },
    ];
    expect(resolveInstrument({ query: "газпром", positions })?.ticker).toBe("GAZP");
  });

  it("does not invent instruments (no last-resort ticker acceptance)", () => {
    expect(resolveInstrument({ query: "MAVSUPERSTOCK", positions: [] })).toBeNull();
    expect(resolveInstrument({ query: "", positions: [] })).toBeNull();
  });
});
