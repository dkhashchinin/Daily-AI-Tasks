import { describe, expect, it, vi } from "vitest";
import { decideBudgetLevel, BudgetWatcher, localDayKey } from "../src/budget";
import { delayUntilNext, zonedTime } from "../src/scheduler";
import { TelegramBot } from "../src/telegram-bot";
import { formatAlert, AlertProcessor } from "../src/alerts";
import { IncidentStore } from "../src/incidents";

const NOOP_LOGGER = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as never;

describe("budget.decideBudgetLevel", () => {
  it("classifies none/warning/critical", () => {
    expect(decideBudgetLevel(0, 100, 80).level).toBe("none");
    expect(decideBudgetLevel(50, 100, 80).level).toBe("none");
    expect(decideBudgetLevel(80, 100, 80).level).toBe("warning");
    expect(decideBudgetLevel(99, 100, 80).level).toBe("warning");
    expect(decideBudgetLevel(101, 100, 80).level).toBe("critical");
    expect(decideBudgetLevel(10, 0, 80).level).toBe("none"); // budget disabled
  });

  it("computes percent", () => {
    expect(decideBudgetLevel(25, 100, 80).percent).toBe(25);
  });
});

describe("localDayKey", () => {
  it("returns the calendar day in the given timezone", () => {
    // 2026-12-19 22:00 UTC == 2026-12-20 01:00 in Moscow
    expect(localDayKey(new Date("2026-12-19T22:00:00Z"), "Europe/Moscow")).toBe("2026-12-20");
    expect(localDayKey(new Date("2026-12-19T22:00:00Z"), "UTC")).toBe("2026-12-19");
  });
});

describe("scheduler", () => {
  it("zonedTime maps UTC instants to wall clock", () => {
    const z = zonedTime(new Date("2026-12-19T22:00:00Z"), "Europe/Moscow");
    expect(z).toEqual({ hour: 1, minute: 0, weekday: expect.any(Number) });
    expect(z.weekday).toBe(0); // Sunday (2026-12-20 01:00 in Moscow; 0=Sun)
  });

  it("delayUntilNext targets the next 09:00", () => {
    const now = new Date("2026-12-19T12:00:00Z"); // 15:00 Moscow
    const delay = delayUntilNext(now, "Europe/Moscow", "09:00", null);
    const minutes = Math.round(delay / 60_000);
    // 18 hours to the next 09:00
    expect(minutes).toBeGreaterThanOrEqual(18 * 60 - 2);
    expect(minutes).toBeLessThanOrEqual(18 * 60 + 2);
  });

  it("delayUntilNext for a weekday rolls a week when already passed", () => {
    const now = new Date("2026-12-19T12:00:00Z"); // Saturday, 15:00 Moscow
    const delay = delayUntilNext(now, "Europe/Moscow", "09:00", 1); // next Monday
    const minutes = Math.round(delay / 60_000);
    // Monday 09:00 Moscow = Monday 06:00 UTC = 42 hours away
    expect(minutes).toBeGreaterThanOrEqual(42 * 60 - 3);
    expect(minutes).toBeLessThanOrEqual(42 * 60 + 3);
  });
});

describe("TelegramBot routing", () => {
  function makeBot(overrides?: { agentText?: string }): TelegramBot {
    const reports = {
      help: () => ({ ok: true as const, text: "help-text" }),
      status: async () => ({ ok: true as const, text: "status-text" }),
      report: async () => ({ ok: true as const, text: "report-text" }),
      today: async () => ({ ok: true as const, text: "today-text" }),
      week: async () => ({ ok: true as const, text: "week-text" }),
      cost: async () => ({ ok: true as const, text: "cost-text" }),
      budgetStatus: async () => ({ ok: true as const, text: "budget-text" }),
      errors: async () => ({ ok: true as const, text: "errors-text" }),
      slow: async () => ({ ok: true as const, text: "slow-text" }),
      expensive: async () => ({ ok: true as const, text: "expensive-text" }),
      toolsStats: async () => ({ ok: true as const, text: "tools-text" }),
      server: async () => ({ ok: true as const, text: "server-text" }),
    };
    const agent = {
      answer: async () => ({ ok: true as const, text: overrides?.agentText ?? "agent-text" }),
      enabled: true,
    };
    return new TelegramBot(
      "token",
      {} as never,
      reports as never,
      agent as never,
      [42],
      { alertEvents: { labels: () => ({ inc: () => undefined }) } } as never,
      NOOP_LOGGER,
    );
  }

  it("routes commands to report handlers", async () => {
    const bot = makeBot();
    expect((await bot.buildAnswer("/status")).text).toBe("status-text");
    expect((await bot.buildAnswer("/report")).text).toBe("report-text");
    expect((await bot.buildAnswer("/today")).text).toBe("today-text");
    expect((await bot.buildAnswer("/week")).text).toBe("week-text");
    expect((await bot.buildAnswer("/cost")).text).toBe("cost-text");
    expect((await bot.buildAnswer("/budget")).text).toBe("budget-text");
    expect((await bot.buildAnswer("/errors")).text).toBe("errors-text");
    expect((await bot.buildAnswer("/slow")).text).toBe("slow-text");
    expect((await bot.buildAnswer("/expensive")).text).toBe("expensive-text");
    expect((await bot.buildAnswer("/tools")).text).toBe("tools-text");
    expect((await bot.buildAnswer("/server")).text).toBe("server-text");
    expect((await bot.buildAnswer("/start")).text).toBe("help-text");
    expect((await bot.buildAnswer("/help")).text).toBe("help-text");
    expect((await bot.buildAnswer("/nope")).text).toContain("Неизвестная команда");
  });

  it("sends free text through the agent loop", async () => {
    const bot = makeBot({ agentText: "свободный ответ" });
    const out = await bot.buildAnswer("сколько потратили за сегодня?");
    expect(out).toEqual({ ok: true, text: "свободный ответ" });
  });

  it("reports agent failures", async () => {
    const reports = { help: () => ({ ok: true as const, text: "h" }) };
    const agent = { answer: async () => ({ ok: false as const, error: "модель недоступна" }) };
    const bot = new TelegramBot(
      "token",
      {} as never,
      reports as never,
      agent as never,
      [42],
      { alertEvents: { labels: () => ({ inc: () => undefined }) } } as never,
      NOOP_LOGGER,
    );
    const out = await bot.buildAnswer("вопрос");
    expect(out).toEqual({ ok: false, text: "Не удалось ответить: модель недоступна" });
  });
});

describe("alerts + incidents", () => {
  it("formatAlert distinguishes firing and resolved", () => {
    const firing = formatAlert({
      status: "firing",
      labels: { alertname: "ApiDown", severity: "critical", job: "investai-api" },
      annotations: { summary: "s" },
      startsAt: "2026-12-19T10:00:00Z",
      fingerprint: "fp1",
    });
    expect(firing.text).toContain("🔴 Критический алерт: ApiDown");
    expect(firing.status).toBe("firing");

    const resolved = formatAlert({ status: "resolved", labels: { alertname: "ApiDown" }, fingerprint: "fp1" });
    expect(resolved.text).toContain("✅ Алерт устранён");
    expect(resolved.status).toBe("resolved");
  });

  it("opens incidents on firing and resolves them on resolved", async () => {
    const incidents = new IncidentStore("", NOOP_LOGGER);
    const open = vi.spyOn(incidents, "open").mockResolvedValue("incident-1");
    const resolve = vi.spyOn(incidents, "resolve").mockResolvedValue(true);
    const mark = vi.spyOn(incidents, "markResolvedNotified").mockResolvedValue(undefined);

    const telegram = { sendMessage: vi.fn(async () => "sent" as const) };
    const metrics = {
      telegramMessages: { labels: () => ({ inc: () => undefined }) },
      alertEvents: { labels: () => ({ inc: () => undefined }) },
    };
    const processor = new AlertProcessor(telegram as never, metrics as never, NOOP_LOGGER, incidents);

    const forwarded = await processor.handleWebhook({
      alerts: [
        {
          status: "firing",
          labels: { alertname: "ApiDown", severity: "critical" },
          fingerprint: "fp-1",
          startsAt: "2026-12-19T10:00:00Z",
        },
        {
          status: "resolved",
          labels: { alertname: "ApiDown" },
          fingerprint: "fp-1",
        },
      ],
    });
    expect(forwarded).toBe(2);
    expect(telegram.sendMessage).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ fingerprint: "fp-1" }));
    expect(resolve).toHaveBeenCalledWith("fp-1", expect.any(Date));
    expect(mark).toHaveBeenCalledWith("fp-1", expect.any(Date));
  });
});

describe("BudgetWatcher", () => {
  it("notifies once per level per day and opens an incident", async () => {
    const api = { get: vi.fn(async () => ({ totalCostRub: 90 })) };
    const telegram = { sendMessage: vi.fn(async () => "sent" as const) };
    const incidents = new IncidentStore("", NOOP_LOGGER);
    const open = vi.spyOn(incidents, "open").mockResolvedValue("i1");
    const metrics = {
      telegramMessages: { labels: () => ({ inc: () => undefined }) },
      alertEvents: { labels: () => ({ inc: () => undefined }) },
    };
    const watcher = new BudgetWatcher(
      api as never,
      telegram as never,
      incidents,
      metrics as never,
      NOOP_LOGGER,
      100,
      80,
      "Europe/Moscow",
    );
    const now = new Date("2026-12-19T10:00:00Z");

    await watcher.check(now);
    await watcher.check(now); // dedup within the same day+level
    expect(telegram.sendMessage).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]?.[0].fingerprint).toContain("budget-warning-");

    // Crossing 100% notifies again (new level).
    (api.get as ReturnType<typeof vi.fn>).mockResolvedValue({ totalCostRub: 150 });
    await watcher.check(now);
    expect(telegram.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("does nothing when the API is unavailable", async () => {
    const api = { get: vi.fn(async () => ({ error: "boom" })) };
    const telegram = { sendMessage: vi.fn(async () => "sent" as const) };
    const incidents = new IncidentStore("", NOOP_LOGGER);
    const open = vi.spyOn(incidents, "open").mockResolvedValue("i1");
    const watcher = new BudgetWatcher(
      api as never,
      telegram as never,
      incidents,
      {
        telegramMessages: { labels: () => ({ inc: () => undefined }) },
        alertEvents: { labels: () => ({ inc: () => undefined }) },
      } as never,
      NOOP_LOGGER,
      100,
      80,
      "UTC",
    );
    await watcher.check(new Date());
    expect(telegram.sendMessage).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
});
