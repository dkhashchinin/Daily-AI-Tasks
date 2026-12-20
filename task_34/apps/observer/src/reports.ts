import type { InternalApiClient } from "./internal-api";
import type { TelegramClient } from "./telegram";
import type { ObserverConfig } from "./config";

type Outcome = { ok: true; text: string } | { ok: false; error: string };

interface UsageResponse {
  totals?: { calls?: number; inputTokens?: number; outputTokens?: number; cachedTokens?: number; errorCalls?: number };
  byModel?: Array<{ model: string; calls: number; inputTokens: number; outputTokens: number }>;
  error?: string;
}
interface CostsResponse {
  totalCostRub?: number | null;
  unknownShare?: number | null;
  avgCostPerRequestRub?: number | null;
  extrapolatedCostPer100RequestsRub?: number | null;
  byDay?: Array<{ day: string; costRub: number; calls?: number }>;
  error?: string;
}
interface BudgetStatusResponse {
  enabled?: boolean;
  day?: string;
  budgetRub?: number;
  spentRub?: number;
  reservedRub?: number;
  usedPercent?: number;
  mode?: string;
  error?: string;
}
interface LatencyResponse {
  modelCalls?: Array<{ callType: string; avgMs?: number | null; p50Ms?: number | null; p95Ms?: number | null }>;
  aiRequests?: Array<{ requests: number; avgMs?: number | null; p50Ms?: number | null; p95Ms?: number | null }>;
  error?: string;
}
interface ErrorsResponse {
  totalCalls?: number;
  totalErrors?: number;
  errorShare?: number | null;
  byErrorTypeAndCallType?: Array<{ errorType: string; callType: string; errors: number }>;
  error?: string;
}
interface ToolsResponse {
  tools?: Array<{ tool: string; calls: number; errors: number; avgMs?: number | null }>;
  confirmations?: Record<string, number>;
  error?: string;
}
interface ServerResponse {
  available?: boolean;
  cpuPercent?: number | null;
  memoryUsedMb?: number | null;
  memoryAvailableMb?: number | null;
  diskFreePercent?: number | null;
  load1?: number | null;
  error?: string;
}
interface HealthResponse {
  status?: string;
  databaseConfigured?: boolean;
  aiConfigured?: boolean;
  brokerMode?: string;
  error?: string;
}
interface TopRequestsResponse {
  requests?: Array<{
    id: string;
    createdAt: string;
    callType: string;
    source: string;
    totalCostRub?: number | null;
    totalLatencyMs?: number | null;
    errorType?: string | null;
  }>;
  error?: string;
}

function fmtRub(v: number | null | undefined): string {
  return v === null || v === undefined ? "—" : `${v.toFixed(2)} ₽`;
}
function fmtMs(v: number | null | undefined): string {
  return v === null || v === undefined ? "—" : `${Math.round(v)} мс`;
}
function fmtPct(v: number | null | undefined): string {
  return v === null || v === undefined ? "—" : `${(v * 100).toFixed(1)}%`;
}

function hasError(data: unknown): data is { error: string } {
  return typeof data === "object" && data !== null && "error" in data;
}

/**
 * Report and command texts (task 3, section 6). All handlers return plain
 * text (no markup) so Telegram rendering can't break on special characters.
 */
export class ReportService {
  constructor(
    private readonly api: InternalApiClient,
    private readonly telegram: TelegramClient,
    private readonly config: ObserverConfig,
  ) {}

  async sendToReportChat(text: string): Promise<void> {
    await this.telegram.sendMessage(text);
  }

  async status(): Promise<Outcome> {
    const [health, server, errors] = (await Promise.all([
      this.api.get("health"),
      this.api.get("server"),
      this.api.get("errors", { hours: "24" }),
    ])) as [HealthResponse, ServerResponse, ErrorsResponse];

    const lines: string[] = ["📊 Статус InvestAI"];
    if (hasError(health)) lines.push(`API: недоступно (${health.error})`);
    else
      lines.push(
        `API: ${health.status ?? "?"}, БД: ${health.databaseConfigured ? "настроена" : "нет"}, AI: ${health.aiConfigured ? "настроен" : "нет"}, брокер: ${health.brokerMode ?? "?"}`,
      );
    if (hasError(server) || !server.available) lines.push("Сервер: Prometheus недоступен");
    else
      lines.push(
        `Сервер: CPU ${server.cpuPercent?.toFixed(0) ?? "—"}%, RAM ${server.memoryUsedMb?.toFixed(0) ?? "—"} МБ занято, диск свободно ${server.diskFreePercent?.toFixed(0) ?? "—"}%`,
      );
    if (!hasError(errors)) {
      lines.push(
        `Ошибки AI (24ч): ${errors.totalErrors ?? 0} из ${errors.totalCalls ?? 0} (${fmtPct(errors.errorShare)})`,
      );
    }
    return { ok: true, text: lines.join("\n") };
  }

  async today(): Promise<Outcome> {
    const [usage, costs, latency, budget] = (await Promise.all([
      this.api.get("ai-usage", { hours: "24" }),
      this.api.get("ai-costs", { hours: "24" }),
      this.api.get("latency", { hours: "24" }),
      this.api.get("budget-status"),
    ])) as [UsageResponse, CostsResponse, LatencyResponse, BudgetStatusResponse];

    const lines: string[] = ["📅 Сводка за 24 часа"];
    if (hasError(usage)) lines.push(`Использование: недоступно (${usage.error})`);
    else {
      const t = usage.totals ?? {};
      lines.push(
        `Вызовы AI: ${t.calls ?? 0} (ошибок: ${t.errorCalls ?? 0}); токены: вход ${t.inputTokens ?? 0}, выход ${t.outputTokens ?? 0}, кэш ${t.cachedTokens ?? 0}`,
      );
      for (const m of usage.byModel ?? []) {
        lines.push(`  • ${m.model}: ${m.calls} выз., ${m.inputTokens}/${m.outputTokens} ток.`);
      }
    }
    if (hasError(costs)) lines.push(`Затраты: недоступно (${costs.error})`);
    else
      lines.push(
        `Затраты: ${fmtRub(costs.totalCostRub)}; средний запрос ${fmtRub(costs.avgCostPerRequestRub)}; на 100 запросов ~${fmtRub(costs.extrapolatedCostPer100RequestsRub)}`,
      );
    if (!hasError(latency)) {
      const req = latency.aiRequests?.[0];
      if (req) lines.push(`Латентность запросов: p50 ${fmtMs(req.p50Ms)}, p95 ${fmtMs(req.p95Ms)}`);
    }
    // Task 4: budget spend report straight from the gateway ledger.
    if (!hasError(budget) && budget.enabled !== false && typeof budget.budgetRub === "number") {
      const spent = Number(budget.spentRub ?? 0);
      const reserved = Number(budget.reservedRub ?? 0);
      const percent = budget.usedPercent ?? (budget.budgetRub > 0 ? (spent / budget.budgetRub) * 100 : 0);
      const mode = budget.mode ?? "unknown";
      lines.push(
        `Бюджет сегодня: ${spent.toFixed(2)} / ${budget.budgetRub.toFixed(2)} ₽ (${percent.toFixed(0)}%), резерв ${reserved.toFixed(2)} ₽, режим ${mode}`,
      );
    }
    return { ok: true, text: lines.join("\n") };
  }

  async week(): Promise<Outcome> {
    const [costs, compare] = (await Promise.all([
      this.api.get("ai-costs", { hours: 24 * 7 + "" }),
      this.api.get("compare", { metric: "cost", hours: `${24 * 7}` }),
    ])) as [CostsResponse, { delta?: Record<string, { current: number | null; previous: number | null; changePercent: number | null }>; error?: string }];

    const lines: string[] = ["🗓 Сводка за 7 дней"];
    if (hasError(costs)) lines.push(`Затраты: недоступно (${costs.error})`);
    else
      lines.push(
        `Затраты: ${fmtRub(costs.totalCostRub)}; средний запрос ${fmtRub(costs.avgCostPerRequestRub)}`,
      );
    if (hasError(compare)) lines.push(`Сравнение: недоступно (${compare.error})`);
    else {
      const c = compare.delta?.totalCostRub;
      if (c) {
        const pct = c.changePercent === null ? "—" : `${c.changePercent.toFixed(0)}%`;
        lines.push(`Предыдущие 7 дней: ${fmtRub(c.previous)} (изменение ${pct})`);
      }
    }
    return { ok: true, text: lines.join("\n") };
  }

  async report(): Promise<Outcome> {
    const today = await this.today();
    const week = await this.week();
    if (!today.ok) return today;
    if (!week.ok) return today; // daily report survives a week-compare failure
    return { ok: true, text: `${today.text}\n\n${week.text}` };
  }

  async cost(): Promise<Outcome> {
    const costs = (await this.api.get("ai-costs", { hours: "24" })) as CostsResponse;
    if (hasError(costs)) return { ok: false, error: costs.error };
    const lines = ["💰 Затраты AI (24 часа)"];
    lines.push(`Всего: ${fmtRub(costs.totalCostRub)}`);
    lines.push(`Доля вызовов без цены: ${fmtPct(costs.unknownShare)}`);
    lines.push(`Средний запрос: ${fmtRub(costs.avgCostPerRequestRub)}`);
    lines.push(`Экстраполяция на 100 запросов: ${fmtRub(costs.extrapolatedCostPer100RequestsRub)}`);
    for (const d of costs.byDay ?? []) lines.push(`  • ${d.day}: ${fmtRub(d.costRub)}`);
    return { ok: true, text: lines.join("\n") };
  }

  async budgetStatus(): Promise<Outcome> {
    if (this.config.dailyBudgetRub <= 0) return { ok: true, text: "Бюджет не настроен (AI_DAILY_BUDGET_RUB=0)." };
    // Task 4: prefer the precise gateway budget ledger over the cost-window approximation.
    const budget = (await this.api.get("budget-status")) as BudgetStatusResponse;
    if (!hasError(budget) && typeof budget.budgetRub === "number") {
      const spent = Number(budget.spentRub ?? 0);
      const percent = budget.usedPercent ?? (budget.budgetRub > 0 ? (spent / budget.budgetRub) * 100 : 0);
      const bar = percent >= 100 ? "🔴 исчерпан" : percent >= this.config.budgetWarningPercent ? "🟠 близко к лимиту" : "🟢 в норме";
      return {
        ok: true,
        text:
          `Бюджет AI (${budget.day ?? "сегодня"}): ${spent.toFixed(2)} / ${budget.budgetRub.toFixed(2)} ₽ (${percent.toFixed(0)}%) — ${bar}` +
          `\nЗарезервировано: ${Number(budget.reservedRub ?? 0).toFixed(2)} ₽; режим: ${budget.mode ?? "unknown"}`,
      };
    }
    const costs = (await this.api.get("ai-costs", { hours: "24" })) as CostsResponse;
    if (hasError(costs)) return { ok: false, error: costs.error };
    const spent = Number(costs.totalCostRub ?? 0);
    const percent = (spent / this.config.dailyBudgetRub) * 100;
    const bar = percent >= 100 ? "🔴 исчерпан" : percent >= this.config.budgetWarningPercent ? "🟠 близко к лимиту" : "🟢 в норме";
    return {
      ok: true,
      text: `Бюджет AI (24ч): ${spent.toFixed(2)} / ${this.config.dailyBudgetRub.toFixed(2)} ₽ (${percent.toFixed(0)}%) — ${bar}`,
    };
  }

  async errors(): Promise<Outcome> {
    const data = (await this.api.get("errors", { hours: "24" })) as ErrorsResponse;
    if (hasError(data)) return { ok: false, error: data.error };
    const lines = ["🚨 Ошибки AI (24 часа)"];
    lines.push(`Ошибок: ${data.totalErrors ?? 0} из ${data.totalCalls ?? 0} (${fmtPct(data.errorShare)})`);
    for (const e of data.byErrorTypeAndCallType ?? []) {
      lines.push(`  • ${e.errorType} [${e.callType}]: ${e.errors}`);
    }
    return { ok: true, text: lines.join("\n") };
  }

  async slow(): Promise<Outcome> {
    const data = (await this.api.get("latency", { hours: "24" })) as LatencyResponse;
    if (hasError(data)) return { ok: false, error: data.error };
    const lines = ["🐢 Латентности AI (24 часа)"];
    for (const m of data.modelCalls ?? []) {
      lines.push(`  • ${m.callType}: avg ${fmtMs(m.avgMs)}, p50 ${fmtMs(m.p50Ms)}, p95 ${fmtMs(m.p95Ms)}`);
    }
    for (const r of data.aiRequests ?? []) {
      lines.push(`  • запросы целиком: avg ${fmtMs(r.avgMs)}, p95 ${fmtMs(r.p95Ms)} (${r.requests} шт.)`);
    }
    return { ok: true, text: lines.join("\n") };
  }

  async expensive(): Promise<Outcome> {
    const data = (await this.api.get("top-requests", { hours: "24", metric: "cost", limit: "10" })) as TopRequestsResponse;
    if (hasError(data)) return { ok: false, error: data.error };
    const lines = ["💸 Топ-10 дорогих AI-запросов (24 часа)"];
    for (const r of data.requests ?? []) {
      const at = r.createdAt ? r.createdAt.replace("T", " ").slice(0, 16) : "";
      lines.push(
        `  • ${r.id.slice(0, 8)} ${fmtRub(r.totalCostRub)} ${fmtMs(r.totalLatencyMs)} ${r.callType}/${r.source} ${at}${r.errorType ? ` (${r.errorType})` : ""}`,
      );
    }
    return { ok: true, text: lines.join("\n") };
  }

  async toolsStats(): Promise<Outcome> {
    const data = (await this.api.get("tools", { hours: "24" })) as ToolsResponse;
    if (hasError(data)) return { ok: false, error: data.error };
    const lines = ["🧰 Инструменты агента (24 часа)"];
    for (const t of data.tools ?? []) {
      lines.push(`  • ${t.tool}: ${t.calls} выз., ошибок ${t.errors}, avg ${fmtMs(t.avgMs)}`);
    }
    const c = data.confirmations ?? {};
    if (Object.keys(c).length > 0) {
      lines.push(
        `Подтверждения: выполнено ${c.confirmed ?? 0}, ждут ${c.pending ?? 0}, отменено ${c.cancelled ?? 0}, истекло ${c.expired ?? 0}`,
      );
    }
    return { ok: true, text: lines.join("\n") };
  }

  async server(): Promise<Outcome> {
    const data = (await this.api.get("server")) as ServerResponse;
    if (hasError(data)) return { ok: false, error: data.error };
    if (!data.available) return { ok: false, error: "Prometheus недоступен" };
    const lines = ["🖥 Сервер"];
    lines.push(`CPU: ${data.cpuPercent?.toFixed(0) ?? "—"}%`);
    lines.push(
      `RAM: занято ${data.memoryUsedMb?.toFixed(0) ?? "—"} МБ, доступно ${data.memoryAvailableMb?.toFixed(0) ?? "—"} МБ`,
    );
    lines.push(`Диск: свободно ${data.diskFreePercent?.toFixed(0) ?? "—"}%`);
    lines.push(`Load (1м): ${data.load1?.toFixed(2) ?? "—"}`);
    return { ok: true, text: lines.join("\n") };
  }

  help(): { ok: true; text: string } {
    return {
      ok: true,
      text: [
        "InvestAI Observer — команды:",
        "/status — состояние API и сервера",
        "/report — полный дневной отчёт",
        "/today — сводка за 24 часа",
        "/week — сводка за 7 дней",
        "/cost — затраты на AI",
        "/budget — состояние бюджета",
        "/errors — ошибки AI",
        "/slow — латентности",
        "/expensive — топ дорогих запросов",
        "/tools — статистика инструментов",
        "/server — нагрузка сервера",
        "Свободный вопрос — ответит AI-агент с доступом к телеметрии.",
      ].join("\n"),
    };
  }
}
