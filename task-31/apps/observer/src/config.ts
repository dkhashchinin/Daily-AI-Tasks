export interface ObserverConfig {
  promUrl: string;
  telegramBotToken: string;
  telegramChatId: string;
  intervalMinutes: number;
  /** 0 disables the daily-spend warning. */
  dailyBudgetRub: number;
  /** Budget level (percent) that triggers the first warning. */
  budgetWarningPercent: number;
  port: number;
  /** Optional shared secret that Alertmanager must pass as Bearer token. */
  webhookToken: string;
  logLevel: "debug" | "info" | "warn" | "error";

  // --- Task 3, sections 4-6 ---
  /** Base URL of the API for the Internal Monitoring API. */
  apiUrl: string;
  /** Shared secret for X-Monitoring-Secret. */
  monitoringSecret: string;
  /** OpenAI-compatible endpoint used for the observer agent. */
  aiBaseUrl: string;
  aiApiKey: string;
  /** Model for the observer agent loop (required to enable free questions). */
  aiObserverModel: string;
  /** Max agent loop iterations per question. */
  agentMaxIterations: number;
  /** Comma-separated Telegram user ids allowed to talk to the bot. */
  telegramAllowedUserIds: number[];
  /** "HH:MM" in timezone for the daily report. */
  dailyReportTime: string;
  /** Weekday (mon..sun) for the weekly report. */
  weeklyReportDay: "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
  /** IANA timezone used for schedules and "today"/"week" windows. */
  timezone: string;
  /** Postgres DSN for MonitoringIncident writes (optional). */
  databaseUrl: string;

  // --- Task 4: gateway-aware observer ---
  /** Max concurrent observer AI requests (gateway protection, default 1). */
  observerMaxConcurrent: number;
}

const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

function int(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(raw)));
}

function str(name: string, fallback = ""): string {
  return (process.env[name] ?? fallback).trim();
}

function parseReportTime(value: string): string {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return m ? `${m[1]}:${m[2]}` : "09:00";
}

export function loadObserverConfig(): ObserverConfig {
  const logLevel = str("OBSERVER_LOG_LEVEL", "info");
  return {
    promUrl: str("OBSERVER_PROM_URL", "http://prometheus:9090").replace(/\/+$/, ""),
    telegramBotToken: str("TELEGRAM_BOT_TOKEN", str("OBSERVER_TELEGRAM_BOT_TOKEN")),
    telegramChatId: str("TELEGRAM_REPORT_CHAT_ID", str("OBSERVER_TELEGRAM_CHAT_ID")),
    intervalMinutes: int("OBSERVER_INTERVAL_MINUTES", 30, 5, 24 * 60),
    dailyBudgetRub: (() => {
      const raw = Number(str("AI_DAILY_BUDGET_RUB", str("OBSERVER_DAILY_BUDGET_RUB")));
      return Number.isFinite(raw) && raw > 0 ? raw : 0;
    })(),
    budgetWarningPercent: (() => {
      const raw = Number(str("AI_BUDGET_WARNING_PERCENT", "80"));
      return Number.isFinite(raw) && raw > 0 && raw < 100 ? raw : 80;
    })(),
    port: int("OBSERVER_PORT", 9101, 1, 65535),
    webhookToken: str("OBSERVER_WEBHOOK_TOKEN"),
    logLevel: (["debug", "info", "warn", "error"] as const).includes(
      logLevel as ObserverConfig["logLevel"],
    )
      ? (logLevel as ObserverConfig["logLevel"])
      : "info",

    apiUrl: str("MONITORING_API_URL", "http://api:3000").replace(/\/+$/, ""),
    monitoringSecret: str("MONITORING_API_SECRET"),
    aiBaseUrl: str("AI_BASE_URL"),
    aiApiKey: str("AI_API_KEY"),
    aiObserverModel: str("AI_OBSERVER_MODEL"),
    agentMaxIterations: int("OBSERVER_AGENT_MAX_ITERATIONS", 6, 1, 12),
    telegramAllowedUserIds: str("TELEGRAM_ALLOWED_USER_IDS")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0),
    dailyReportTime: parseReportTime(str("OBSERVER_DAILY_REPORT_TIME", "09:00")),
    weeklyReportDay: WEEKDAYS.includes(str("OBSERVER_WEEKLY_REPORT_DAY", "mon") as Weekday)
      ? (str("OBSERVER_WEEKLY_REPORT_DAY", "mon") as Weekday)
      : "mon",
    timezone: str("OBSERVER_TIMEZONE", "Europe/Moscow"),
    databaseUrl: str("DATABASE_URL"),

    observerMaxConcurrent: int("AI_OBSERVER_MAX_CONCURRENT", 1, 1, 10),
  };
}
