import { describe, expect, it, vi } from "vitest";
import { ConfigService } from "../src/config/config.service";
import { BudgetService } from "../src/gateway/budget.service";
import { ModelRouter } from "../src/gateway/model-router";

function makeConfig(): ConfigService {
  const service = Object.create(ConfigService.prototype) as ConfigService;
  Object.defineProperty(service, "env", {
    value: {
      AI_MODEL: "gpt-standard",
      AI_ECONOMY_MODEL: "gpt-economy",
      AI_DIRECT_ENABLED: true,
    },
  });
  return service;
}

function makeBudget(mode: string | null = null): BudgetService {
  return { cachedMode: vi.fn(() => mode) } as unknown as BudgetService;
}

describe("ModelRouter", () => {
  it("routes simple factual questions to deterministic direct answers", () => {
    const router = new ModelRouter(makeConfig(), makeBudget());
    expect(router.routeForChat("сколько стоит мой портфель?")).toEqual({
      route: "direct",
      answerKind: "portfolio_value",
    });
    expect(router.routeForChat("сколько позиций в портфеле?")).toEqual({
      route: "direct",
      answerKind: "positions_count",
    });
    expect(router.routeForChat("самая прибыльная позиция?")).toEqual({
      route: "direct",
      answerKind: "top_gainer",
    });
    expect(router.routeForChat("что в моем избранном?")).toEqual({
      route: "direct",
      answerKind: "watchlist",
    });
  });

  it("matches the portfolio-value question with filler words between 'сколько' and 'стоит'", () => {
    const router = new ModelRouter(makeConfig(), makeBudget());
    expect(router.routeForChat("Сколько сейчас стоит мой портфель?")).toEqual({
      route: "direct",
      answerKind: "portfolio_value",
    });
    expect(router.routeForChat("Сколько сегодня стоит портфель?")).toEqual({
      route: "direct",
      answerKind: "portfolio_value",
    });
    expect(router.routeForChat("Почём мой портфель?")).toEqual({
      route: "direct",
      answerKind: "portfolio_value",
    });
  });

  it("does not direct-answer stock-price questions with the portfolio total", () => {
    const router = new ModelRouter(makeConfig(), makeBudget());
    expect(router.routeForChat("Сколько стоит акция Сбербанка?").route).toBe("standard");
    expect(router.routeForChat("Сколько стоит SBER?").route).toBe("standard");
  });

  it("never routes mutating or complex intents directly", () => {
    const router = new ModelRouter(makeConfig(), makeBudget());
    // "добавь" (mutating) — must reach the agent even with direct keywords.
    expect(router.routeForChat("добавь, сколько стоит портфель").route).toBe("standard");
    expect(router.isAgentRequired("добавь SBER в избранное")).toBe(true);
    // "анализ" (complex) — never a direct answer.
    expect(router.routeForChat("сколько стоит портфель, сделай анализ").route).toBe("standard");
    expect(router.isAgentRequired("проанализируй риски портфеля")).toBe(true);
  });

  it("selects the economy model when the budget is in WARNING/ECONOMY mode", () => {
    const routerNormal = new ModelRouter(makeConfig(), makeBudget("NORMAL"));
    expect(routerNormal.routeForNoToolCall()).toEqual({
      route: "standard",
      model: "gpt-standard",
      reason: "default",
    });
    const routerEconomy = new ModelRouter(makeConfig(), makeBudget("ECONOMY"));
    const decision = routerEconomy.routeForNoToolCall();
    expect(decision).toEqual({
      route: "economy",
      model: "gpt-economy",
      reason: "budget mode ECONOMY",
    });
    const routerRestricted = new ModelRouter(makeConfig(), makeBudget("RESTRICTED"));
    expect(routerRestricted.routeForNoToolCall().route).toBe("standard");
  });
});
