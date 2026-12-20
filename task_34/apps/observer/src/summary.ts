import type { Logger } from "./logger";
import type { PrometheusClient, PromQueryResult } from "./prometheus";

export interface SummaryQueries {
  up: string;
  http5xxRate: string;
  httpP95: string;
  requestsPerMin: string;
  modelCalls24h: string;
  modelErrors24h: string;
  tokens24h: string;
  cost24h: string;
  cost30d: string;
  toolCalls24h: string;
  ragSearches24h: string;
  agentRequests24h: string;
  hostMemoryUsedPercent: string;
  hostDiskUsedPercent: string;
}

export const DEFAULT_QUERIES: SummaryQueries = {
  up: "up",
  http5xxRate: 'sum(rate(http_requests_total{status=~"5.."}[15m]))',
  httpP95: 'histogram_quantile(0.95, sum(rate(http_request_duration_seconds_bucket[15m])) by (le))',
  requestsPerMin: 'sum(rate(http_requests_total[5m])) * 60',
  modelCalls24h: 'sum(increase(ai_model_calls_total[24h]))',
  modelErrors24h: 'sum(increase(ai_errors_total[24h]))',
  tokens24h: 'sum(increase(ai_tokens_total[24h]))',
  cost24h: 'sum(increase(ai_cost_rub_total[24h]))',
  cost30d: 'sum(increase(ai_cost_rub_total[30d]))',
  toolCalls24h: 'sum(increase(agent_tool_calls_total[24h]))',
  ragSearches24h: 'sum(increase(rag_searches_total[24h]))',
  agentRequests24h: 'sum(increase(agent_requests_total[24h]))',
  hostMemoryUsedPercent:
    '100 * (1 - (node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes))',
  hostDiskUsedPercent:
    '100 * (1 - (node_filesystem_avail_bytes{mountpoint="/",fstype!~"tmpfs|overlay"} / node_filesystem_size_bytes{mountpoint="/",fstype!~"tmpfs|overlay"}))',
};

export interface SummarySnapshot {
  downTargets: string[];
  http5xxPerMin: number | null;
  httpP95Seconds: number | null;
  requestsPerMin: number | null;
  modelCalls24h: number | null;
  modelErrors24h: number | null;
  tokens24h: number | null;
  cost24hRub: number | null;
  cost30dRub: number | null;
  toolCalls24h: number | null;
  ragSearches24h: number | null;
  agentRequests24h: number | null;
  hostMemoryPercent: number | null;
  hostDiskPercent: number | null;
  dailyBudgetRub: number;
  /** Set when spend crossed the 80%/100% budget thresholds. */
  budgetWarning: string | null;
  errors: string[];
}

function num(result: PromQueryResult, digits = 2): number | null {
  if (result.value === null) return null;
  return Number(result.value.toFixed(digits));
}

/**
 * Runs all summary queries and computes the daily-budget warning. Never
 * throws: failed queries become nulls listed in `errors`.
 */
export async function collectSummary(
  prom: PrometheusClient,
  queries: SummaryQueries,
  dailyBudgetRub: number,
): Promise<SummarySnapshot> {
  const errors: string[] = [];
  const get = async (name: string, query: string): Promise<PromQueryResult> => {
    const result = await prom.queryScalar(query);
    if (result.value === null && result.timestampMs === null) errors.push(name);
    return result;
  };

  const [http5xx, p95, rpm, calls, aiErrors, tokens, cost24h, cost30d, tools, rag, agent, mem, disk] =
    await Promise.all([
      get("http5xxRate", queries.http5xxRate),
      get("httpP95", queries.httpP95),
      get("requestsPerMin", queries.requestsPerMin),
      get("modelCalls24h", queries.modelCalls24h),
      get("modelErrors24h", queries.modelErrors24h),
      get("tokens24h", queries.tokens24h),
      get("cost24h", queries.cost24h),
      get("cost30d", queries.cost30d),
      get("toolCalls24h", queries.toolCalls24h),
      get("ragSearches24h", queries.ragSearches24h),
      get("agentRequests24h", queries.agentRequests24h),
      get("hostMemory", queries.hostMemoryUsedPercent),
      get("hostDisk", queries.hostDiskUsedPercent),
    ]);

  const downTargets: string[] = [];
  const downVectors = await prom.queryVectors('up == 0');
  for (const v of downVectors) {
    const job = v.labels.job ?? "unknown";
    const instance = v.labels.instance ? ` (${v.labels.instance})` : "";
    downTargets.push(`${job}${instance}`);
  }

  let budgetWarning: string | null = null;
  const spent = cost24h.value;
  if (dailyBudgetRub > 0 && spent !== null) {
    const percent = (spent / dailyBudgetRub) * 100;
    if (percent >= 100) {
      budgetWarning = `⚠️ Расход ИИ за 24ч ${spent.toFixed(2)} ₽ — превышен дневной лимит ${dailyBudgetRub} ₽`;
    } else if (percent >= 80) {
      budgetWarning = `⚠️ Расход ИИ за 24ч ${spent.toFixed(2)} ₽ — ${percent.toFixed(0)}% дневного лимита ${dailyBudgetRub} ₽`;
    }
  }

  return {
    downTargets,
    http5xxPerMin: num(http5xx, 4),
    httpP95Seconds: num(p95, 3),
    requestsPerMin: num(rpm, 1),
    modelCalls24h: num(calls, 0),
    modelErrors24h: num(aiErrors, 0),
    tokens24h: num(tokens, 0),
    cost24hRub: num(cost24h, 4),
    cost30dRub: num(cost30d, 2),
    toolCalls24h: num(tools, 0),
    ragSearches24h: num(rag, 0),
    agentRequests24h: num(agent, 0),
    hostMemoryPercent: num(mem, 1),
    hostDiskPercent: num(disk, 1),
    dailyBudgetRub,
    budgetWarning,
    errors,
  };
}

/** Renders the compact Russian digest sent to Telegram. */
export function formatSummary(snapshot: SummarySnapshot, now = new Date()): string {
  const dash = (v: number | null, unit = "", digits = 2): string =>
    v === null ? "н/д" : `${v.toFixed(digits)}${unit}`;
  const int = (v: number | null): string => (v === null ? "н/д" : Math.round(v).toString());

  const lines: string[] = [];
  lines.push(`<b>InvestAI — сводка</b> ${now.toISOString().replace("T", " ").slice(0, 16)} UTC`);
  lines.push("");
  lines.push(
    snapshot.http5xxPerMin !== null && snapshot.http5xxPerMin > 0.5
      ? `🟠 API: ${dash(snapshot.requestsPerMin)} запрос/мин, 5xx: ${dash(snapshot.http5xxPerMin, "", 3)}/мин, p95: ${dash(snapshot.httpP95Seconds, " с")}`
      : `✅ API: ${dash(snapshot.requestsPerMin)} запрос/мин, p95: ${dash(snapshot.httpP95Seconds, " с")}, ошибок 5xx нет`,
  );

  const mem = snapshot.hostMemoryPercent;
  const disk = snapshot.hostDiskPercent;
  const memOk = mem === null || mem < 85;
  const diskOk = disk === null || disk < 90;
  lines.push(
    memOk && diskOk
      ? `✅ VPS: RAM ${dash(mem, "%", 1)}, диск ${dash(disk, "%", 1)}`
      : `🟠 VPS: RAM ${dash(mem, "%", 1)}, диск ${dash(disk, "%", 1)}`,
  );
  lines.push("");
  lines.push("<b>ИИ за 24 часа</b>");
  lines.push(`• Вызовы моделей: ${int(snapshot.modelCalls24h)} (ошибок: ${int(snapshot.modelErrors24h)})`);
  lines.push(`• Токены: ${int(snapshot.tokens24h)}`);
  lines.push(`• Расход: ${dash(snapshot.cost24hRub, " ₽")}`);
  lines.push(`• Обращения к агенту: ${int(snapshot.agentRequests24h)}, инструменты: ${int(snapshot.toolCalls24h)}, RAG: ${int(snapshot.ragSearches24h)}`);
  lines.push(`• Расход за 30 дней: ${dash(snapshot.cost30dRub, " ₽")}`);

  if (snapshot.budgetWarning) {
    lines.push("");
    lines.push(snapshot.budgetWarning);
  }
  if (snapshot.downTargets.length > 0) {
    lines.push("");
    lines.push(`⚠️ Недоступны задачи Prometheus: ${snapshot.downTargets.join(", ")}`);
  }
  if (snapshot.errors.length > 0) {
    lines.push("");
    lines.push(`(не удалось получить: ${snapshot.errors.join(", ")})`);
  }
  return lines.join("\n");
}
