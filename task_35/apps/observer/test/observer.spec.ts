import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadObserverConfig } from "../src/config";
import { formatAlert, renderWebhookPayload, AlertProcessor } from "../src/alerts";
import { collectSummary, formatSummary, DEFAULT_QUERIES } from "../src/summary";
import { PrometheusClient } from "../src/prometheus";
import { ObserverMetrics } from "../src/metrics";
import { Logger } from "../src/logger";beforeEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("loadObserverConfig", () => {
  it("applies safe defaults and clamps the interval", () => {
    vi.stubEnv("OBSERVER_TELEGRAM_BOT_TOKEN", "123:abc");
    vi.stubEnv("OBSERVER_TELEGRAM_CHAT_ID", "-10042");
    vi.stubEnv("OBSERVER_INTERVAL_MINUTES", "1");
    const config = loadObserverConfig();
    expect(config.promUrl).toBe("http://prometheus:9090");
    expect(config.intervalMinutes).toBe(5); // clamped minimum
    expect(config.telegramBotToken).toBe("123:abc");
    expect(config.dailyBudgetRub).toBe(0);
    expect(config.port).toBe(9101);
  });

  it("reads the daily budget when positive", () => {
    vi.stubEnv("OBSERVER_DAILY_BUDGET_RUB", "150");
    expect(loadObserverConfig().dailyBudgetRub).toBe(150);
  });
});

describe("alerts", () => {
  it("formats a firing critical alert with annotations", () => {
    const notification = formatAlert({
      status: "firing",
      labels: { alertname: "ApiDown", severity: "critical", job: "investai-api" },
      annotations: { summary: "API недоступен", description: "Нет метрик" },
      startsAt: "2026-12-19T10:00:00Z",
      fingerprint: "fp-1",
    });
    expect(notification.text).toContain("🔴 Критический алерт: ApiDown");
    expect(notification.text).toContain("job: investai-api");
    expect(notification.text).toContain("состояние: firing");
    expect(notification.fingerprint).toBe("fp-1");
  });

  it("formats a resolved alert with a green marker", () => {
    const notification = formatAlert({
      status: "resolved",
      labels: { alertname: "HostMemoryPressure" },
    });
    expect(notification.text).toContain("✅ Алерт устранён: HostMemoryPressure");
  });

  it("renders and skips empty webhook payloads", () => {
    expect(renderWebhookPayload({ alerts: [] })).toEqual([]);
    expect(renderWebhookPayload({})).toEqual([]);
    expect(renderWebhookPayload({ alerts: [{ status: "firing", labels: { alertname: "X" } }] })).toHaveLength(1);
  });

  it("deduplicates repeated alerts by fingerprint+text", async () => {
    const telegram = {
      configured: true,
      sendMessage: vi.fn(async () => "sent" as const),
    };
    const processor = new AlertProcessor(telegram as never, new ObserverMetrics(), new Logger("error"));
    const payload = { alerts: [{ status: "firing", labels: { alertname: "ApiDown" }, fingerprint: "fp-1" }] };

    const first = await processor.handleWebhook(payload);
    const second = await processor.handleWebhook(payload);

    expect(first).toBe(1);
    expect(second).toBe(0); // deduplicated, not re-sent
    expect(telegram.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe("summary", () => {
  it("builds a compact Russian digest with AI and host sections", () => {
    const text = formatSummary({
      downTargets: [],
      http5xxPerMin: 0,
      httpP95Seconds: 0.4,
      requestsPerMin: 3.5,
      modelCalls24h: 12,
      modelErrors24h: 0,
      tokens24h: 4500,
      cost24hRub: 1.5,
      cost30dRub: 12.3,
      toolCalls24h: 7,
      ragSearches24h: 5,
      agentRequests24h: 3,
      hostMemoryPercent: 62.4,
      hostDiskPercent: 41.1,
      dailyBudgetRub: 100,
      budgetWarning: null,
      errors: [],
    });
    expect(text).toContain("InvestAI — сводка");
    expect(text).toContain("✅ API: 3.50 запрос/мин");
    expect(text).toContain("Вызовы моделей: 12 (ошибок: 0)");
    expect(text).toContain("Расход: 1.50 ₽");
    expect(text).toContain("Расход за 30 дней: 12.30 ₽");
  });

  it("adds a warning line when the budget is exceeded", () => {
    const text = formatSummary({
      downTargets: ["node (10.0.0.2:9100)"],
      http5xxPerMin: 1.2,
      httpP95Seconds: 6,
      requestsPerMin: 10,
      modelCalls24h: null,
      modelErrors24h: null,
      tokens24h: null,
      cost24hRub: 105,
      cost30dRub: null,
      toolCalls24h: null,
      ragSearches24h: null,
      agentRequests24h: null,
      hostMemoryPercent: 90,
      hostDiskPercent: 95,
      dailyBudgetRub: 100,
      budgetWarning: "⚠️ Расход ИИ за 24ч 105.00 ₽ — превышен дневной лимит 100 ₽",
      errors: ["cost30d"],
    });
    expect(text).toContain("превышен дневной лимит");
    expect(text).toContain("⚠️ Недоступны задачи Prometheus: node (10.0.0.2:9100)");
    expect(text).toContain("(не удалось получить: cost30d)");
  });

  it("collectSummary never throws when Prometheus is unreachable", async () => {
    const logger = new Logger("error");
    const prom = new PrometheusClient("http://127.0.0.1:1", logger, (async () => {
      throw new Error("refused");
    }) as never);
    const snapshot = await collectSummary(prom, DEFAULT_QUERIES, 0);
    expect(snapshot.cost24hRub).toBeNull();
    expect(snapshot.errors.length).toBeGreaterThan(0);
  });
});
