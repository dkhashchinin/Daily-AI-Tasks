import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigService } from "../src/config/config.service";
import { StructuredLogger } from "../src/common/logger";
import { AgentService } from "../src/agent/agent.service";
import { ToolsRegistry } from "../src/agent/tools/tools.registry";
import { TelemetryService } from "../src/telemetry/telemetry.service";
import { UserLimitsService } from "../src/gateway/user-limits.service";
import { DirectAnswersService } from "../src/gateway/direct-answers.service";
import { BudgetService } from "../src/gateway/budget.service";
import { caches } from "../src/gateway/gateway.module";
import type { AgentCompletion } from "../src/agent/agent-llm.provider";
import type { PortfolioService } from "../src/portfolio/portfolio.service";
import type { PriceHistoryService } from "../src/portfolio/price-history.service";
import type { RagService } from "../src/rag/rag.service";

function makeConfig(): ConfigService {
  const service = Object.create(ConfigService.prototype) as ConfigService;
  Object.defineProperty(service, "env", {
    value: {
      BROKER_MODE: "mock",
      AGENT_MAX_ITERATIONS: 3,
      AGENT_TIMEOUT_MS: 60_000,
      PENDING_ACTION_TTL_MS: 300_000,
      KNOWLEDGE_TOP_K: 5,
      KNOWLEDGE_RELEVANCE_THRESHOLD: 0.3,
      EMBEDDING_DIMENSIONS: 1536,
      AI_AGENT_MODEL: "test-agent-model",
      AI_MAX_OUTPUT_TOKENS: 1200,
      AI_MAX_MESSAGE_LENGTH: 3000,
      AI_HISTORY_MESSAGE_LIMIT: 8,
      AI_CACHE_AGENT_TTL_MS: 600_000,
      AI_DIRECT_ENABLED: true,
    },
  });
  return service;
}

function makeTelemetryStub(): TelemetryService {
  const stub = {
    startAiRequest: vi.fn(async () => null),
    finishAiRequest: vi.fn(async () => undefined),
    recordModelCall: vi.fn(async () => null),
    recordRagSearch: vi.fn(async () => undefined),
    observeToolCall: vi.fn(),
    observeAgentRequest: vi.fn(),
    observeCache: vi.fn(),
    observeRoute: vi.fn(),
  };
  return stub as unknown as TelemetryService;
}

function makeLimitsStub(): UserLimitsService {
  return {
    admit: vi.fn(() => ({ allowed: true, remaining: 9 })),
    complete: vi.fn(),
  } as unknown as UserLimitsService;
}

function makeDirectAnswersStub(): DirectAnswersService {
  return {
    tryAnswer: vi.fn(async () => null),
  } as unknown as DirectAnswersService;
}

function makeBudgetStub(): BudgetService {
  return {
    cachedMode: vi.fn(() => null),
  } as unknown as BudgetService;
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
    ],
  },
  summary: {
    totalValue: { amountMinor: 644_253_25, currency: "RUB" },
    investedValue: { amountMinor: 600_000_00, currency: "RUB" },
    profitOrLoss: { amountMinor: 44_253_25, currency: "RUB" },
    profitOrLossPercent: 7.38,
    positionsCount: 1,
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
    ],
    assetAllocation: [],
    sectorAllocation: [],
  },
  dataMode: "mock" as const,
  requestId: "test-req",
};

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const PENDING_ID = "22222222-2222-4222-8222-222222222222";

interface PendingRow {
  id: string;
  userId: string;
  sessionId: string | null;
  tool: string;
  argsJson: string;
  description: string;
  status: string;
  resultJson: string | null;
  error: string | null;
  expiresAt: Date;
  createdAt: Date;
}

function makeHarness() {
  const pendings = new Map<string, PendingRow>();
  const createdMessages: Array<Record<string, unknown>> = [];

  const prisma = {
    databaseConfigured: true,
    chatSession: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === SESSION_ID ? { id: SESSION_ID, userId: "u", createdAt: new Date() } : null,
      ),
      create: vi.fn(async () => ({ id: SESSION_ID, userId: "u", createdAt: new Date() })),
    },
    chatMessage: {
      findMany: vi.fn(async () => []),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        createdMessages.push(data);
        return { id: "msg", ...data, createdAt: new Date() };
      }),
    },
    pendingAction: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => pendings.get(where.id) ?? null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: PENDING_ID,
          userId: data.userId as string,
          sessionId: (data.sessionId as string | null) ?? null,
          tool: data.tool as string,
          argsJson: data.argsJson as string,
          description: data.description as string,
          status: "pending",
          resultJson: null,
          error: null,
          expiresAt: data.expiresAt as Date,
          createdAt: new Date(),
        };
        pendings.set(row.id, row);
        return { ...row };
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<PendingRow> }) => {
        const row = pendings.get(where.id);
        if (!row) throw new Error("row not found");
        Object.assign(row, data);
        return { ...row };
      }),
      updateMany: vi.fn(async ({ where, data }: { where: { id: string; status: string }; data: { status: string } }) => {
        const row = pendings.get(where.id);
        if (!row || row.status !== where.status) return { count: 0 };
        row.status = data.status;
        return { count: 1 };
      }),
    },
    toolCallLog: { create: vi.fn(async () => ({})) },
    watchlistItem: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "wl-1",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        ...data,
      })),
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
        ...data,
      })),
    },
  };

  const portfolioService = { getPortfolioResponse: vi.fn(async () => DEMO_RESPONSE) } as unknown as PortfolioService;
  const rag = { search: vi.fn(async () => []) } as unknown as RagService;
  const priceHistory = {
    history: vi.fn((ticker: string, name: string, price: number, days: number) => ({
      ticker,
      name,
      isDemo: true as const,
      note: "demo",
      periodDays: days,
      points: [],
      firstCloseRub: price,
      lastCloseRub: price,
      changePercent: 0,
    })),
  } as unknown as PriceHistoryService;

  const registry = new ToolsRegistry(
    portfolioService,
    priceHistory,
    rag,
    prisma as never,
    makeConfig(),
  );

  let llmCalls = 0;
  const completions: AgentCompletion[] = [];
  const llm = {
    model: "test-agent-model",
    configured: true,
    chat: vi.fn(async (): Promise<AgentCompletion> => {
      const next = completions[Math.min(llmCalls, completions.length - 1)]!;
      llmCalls += 1;
      return next;
    }),
  };

  const service = new AgentService(
    prisma as never,
    makeConfig(),
    llm as never,
    registry,
    makeTelemetryStub(),
    new StructuredLogger(),
    makeLimitsStub(),
    makeDirectAnswersStub(),
    makeBudgetStub(),
  );

  function completion(c: Partial<AgentCompletion>): void {
    completions.push({
      content: c.content ?? null,
      toolCalls: c.toolCalls ?? [],
      model: "test-agent-model",
      usage: null,
      latencyMs: 5,
      finishReason: "stop",
      fallbackUsed: false,
      attempts: 1,
      queueWaitMs: 0,
      costRub: c.costRub ?? null,
    });
  }

  return { service, llm, prisma, pendings, completion, createdMessages, portfolioService };
}

beforeEach(() => {
  vi.restoreAllMocks();
  // Task 4: keep the module-level agent cache isolated between tests.
  caches.agent.clear();
});

describe("AgentService.chat", () => {
  it("answers a read-only question in a single iteration using tool data", async () => {
    const h = makeHarness();
    h.completion({
      toolCalls: [{ id: "c1", name: "get_portfolio", argumentsJson: "{}" }],
    });
    h.completion({ content: "В портфеле одна позиция: Сбербанк." });

    const res = await h.service.chat("Покажи портфель", undefined);

    expect(res.sessionId).toBe(SESSION_ID);
    expect(res.iterations).toBe(2);
    expect(res.message).toContain("Сбербанк");
    expect(res.pendingAction).toBeNull();
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]).toMatchObject({ name: "get_portfolio", ok: true });
    // user + assistant messages persisted
    expect(h.createdMessages).toHaveLength(2);
  });

  it("creates a PendingAction instead of executing a mutating tool", async () => {
    const h = makeHarness();
    h.completion({
      toolCalls: [{ id: "c1", name: "add_to_watchlist", argumentsJson: '{"instrument":"Сбербанк"}' }],
    });
    h.completion({ content: "Добавить Сбербанк в наблюдение? Подтвердите." });

    const res = await h.service.chat("Добавь Сбербанк в наблюдение", undefined);

    expect(res.pendingAction).not.toBeNull();
    expect(res.pendingAction?.tool).toBe("add_to_watchlist");
    expect(res.pendingAction?.description).toContain("Сбербанк");
    // NOT executed: no watchlist row yet
    expect(h.prisma.watchlistItem.create).not.toHaveBeenCalled();
    // the model received a pending_confirmation marker, not a created row
    const calls = h.llm.chat.mock.calls as unknown as Array<
      [Array<{ role: string; content: string }>]
    >;
    const toolMsg = calls
      .flatMap((c) => c[0])
      .find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("pending_confirmation");
    expect(toolMsg?.content).toContain("НЕ выполнено");
  });

  it("serves repeated identical tool calls from the loop-guard cache", async () => {
    const h = makeHarness();
    h.completion({
      toolCalls: [
        { id: "c1", name: "get_portfolio", argumentsJson: "{}" },
        { id: "c2", name: "get_portfolio", argumentsJson: "{}" },
      ],
    });
    h.completion({ content: "Готово." });

    const res = await h.service.chat("Портфель", undefined);
    expect(res.toolCalls).toHaveLength(2);
    expect(res.toolCalls[1]?.error).toContain("защита от цикла");
    expect(h.portfolioService.getPortfolioResponse).toHaveBeenCalledTimes(1);
  });

  it("caches a fresh-turn answer grounded only in the knowledge base", async () => {
    const h = makeHarness();
    h.completion({
      toolCalls: [{ id: "c1", name: "search_knowledge_base", argumentsJson: '{"query":"диверсификация"}' }],
    });
    h.completion({ content: "Диверсификация — распределение риска между активами." });

    const first = await h.service.chat("Что такое диверсификация?", undefined);
    expect(first.diagnostics?.route).toBe("standard");

    const second = await h.service.chat("Что такое диверсификация?", undefined);
    expect(second.diagnostics?.route).toBe("cache");
    expect(second.diagnostics?.modelCalls).toBe(0);
    expect(second.message).toContain("Диверсификация");
  });

  it("never caches answers grounded in live portfolio data", async () => {
    const h = makeHarness();
    h.completion({
      toolCalls: [{ id: "c1", name: "get_portfolio", argumentsJson: "{}" }],
    });
    h.completion({ content: "В портфеле одна позиция." });
    await h.service.chat("Покажи портфель", undefined);

    h.completion({ content: "В портфеле одна позиция." });
    const second = await h.service.chat("Покажи портфель", undefined);
    expect(second.diagnostics?.route).toBe("standard");
  });

  it("reports unknown tools honestly and keeps answering", async () => {
    const h = makeHarness();
    h.completion({
      toolCalls: [{ id: "c1", name: "delete_everything", argumentsJson: "{}" }],
    });
    h.completion({ content: "Такого инструмента нет." });

    const res = await h.service.chat("удали всё", undefined);
    expect(res.toolCalls[0]).toMatchObject({ ok: false });
    expect(res.message).toContain("Такого инструмента нет");
  });

  it("returns an honest partial answer when the iteration budget is exhausted", async () => {
    const h = makeHarness();
    h.completion({
      toolCalls: [{ id: "c1", name: "get_portfolio", argumentsJson: "{}" }],
    });
    // no more distinct completions: every iteration repeats the same tool call
    const res = await h.service.chat("Портфель", undefined);
    expect(res.iterations).toBe(3); // AGENT_MAX_ITERATIONS
    expect(res.message).toContain("Не удалось получить окончательный ответ");
  });
});

describe("AgentService.confirm", () => {
  it("executes the pending action exactly once and is idempotent", async () => {
    const h = makeHarness();
    h.completion({
      toolCalls: [{ id: "c1", name: "add_to_watchlist", argumentsJson: '{"instrument":"SBER"}' }],
    });
    h.completion({ content: "Подтвердите добавление." });
    await h.service.chat("Добавь SBER в наблюдение", undefined);

    h.completion({ content: "Готово: добавлено." });
    const first = await h.service.confirm(PENDING_ID);
    expect(first.status).toBe("executed");
    expect(h.prisma.watchlistItem.create).toHaveBeenCalledTimes(1);

    const second = await h.service.confirm(PENDING_ID);
    expect(second.status).toBe("already_executed");
    expect(h.prisma.watchlistItem.create).toHaveBeenCalledTimes(1);
  });

  it("refuses to confirm a cancelled action (409)", async () => {
    const h = makeHarness();
    h.completion({
      toolCalls: [{ id: "c1", name: "add_to_watchlist", argumentsJson: '{"instrument":"SBER"}' }],
    });
    h.completion({ content: "Подтвердите." });
    await h.service.chat("Добавь SBER", undefined);
    await h.service.cancel(PENDING_ID);

    await expect(h.service.confirm(PENDING_ID)).rejects.toMatchObject({
      code: "ACTION_NOT_PENDING",
      status: 409,
    });
  });

  it("marks an expired action and refuses confirmation (409 ACTION_EXPIRED)", async () => {
    const h = makeHarness();
    h.completion({
      toolCalls: [{ id: "c1", name: "add_to_watchlist", argumentsJson: '{"instrument":"SBER"}' }],
    });
    h.completion({ content: "Подтвердите." });
    await h.service.chat("Добавь SBER", undefined);
    const row = h.pendings.get(PENDING_ID)!;
    row.expiresAt = new Date(Date.now() - 1000);

    await expect(h.service.confirm(PENDING_ID)).rejects.toMatchObject({
      code: "ACTION_EXPIRED",
      status: 409,
    });
    expect(row.status).toBe("expired");
  });

  it("404 for an unknown action id", async () => {
    const h = makeHarness();
    await expect(h.service.confirm("33333333-3333-4333-8333-333333333333")).rejects.toMatchObject({
      code: "ACTION_NOT_FOUND",
      status: 404,
    });
  });
});

describe("AgentService.cancel", () => {
  it("cancels a pending action without executing it", async () => {
    const h = makeHarness();
    h.completion({
      toolCalls: [{ id: "c1", name: "add_to_watchlist", argumentsJson: '{"instrument":"SBER"}' }],
    });
    h.completion({ content: "Подтвердите." });
    await h.service.chat("Добавь SBER", undefined);

    h.completion({ content: "Отменено." });
    const res = await h.service.cancel(PENDING_ID);
    expect(res.status).toBe("cancelled");
    expect(h.prisma.watchlistItem.create).not.toHaveBeenCalled();
    expect(h.pendings.get(PENDING_ID)?.status).toBe("cancelled");

    await expect(h.service.cancel(PENDING_ID)).rejects.toMatchObject({
      code: "ACTION_NOT_PENDING",
      status: 409,
    });
  });
});
