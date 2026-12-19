export interface ObserverConfig {
  promUrl: string;
  telegramBotToken: string;
  telegramChatId: string;
  intervalMinutes: number;
  /** 0 disables the daily-spend warning. */
  dailyBudgetRub: number;
  port: number;
  /** Optional shared secret that Alertmanager must pass as Bearer token. */
  webhookToken: string;
  logLevel: "debug" | "info" | "warn" | "error";
}

function int(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(raw)));
}

export function loadObserverConfig(): ObserverConfig {
  const logLevel = (process.env.OBSERVER_LOG_LEVEL ?? "info").trim();
  return {
    promUrl: (process.env.OBSERVER_PROM_URL ?? "http://prometheus:9090").replace(/\/+$/, ""),
    telegramBotToken: (process.env.OBSERVER_TELEGRAM_BOT_TOKEN ?? "").trim(),
    telegramChatId: (process.env.OBSERVER_TELEGRAM_CHAT_ID ?? "").trim(),
    intervalMinutes: int("OBSERVER_INTERVAL_MINUTES", 30, 5, 24 * 60),
    dailyBudgetRub: (() => {
      const raw = Number(process.env.OBSERVER_DAILY_BUDGET_RUB);
      return Number.isFinite(raw) && raw > 0 ? raw : 0;
    })(),
    port: int("OBSERVER_PORT", 9101, 1, 65535),
    webhookToken: (process.env.OBSERVER_WEBHOOK_TOKEN ?? "").trim(),
    logLevel: (["debug", "info", "warn", "error"] as const).includes(
      logLevel as ObserverConfig["logLevel"],
    )
      ? (logLevel as ObserverConfig["logLevel"])
      : "info",
  };
}
