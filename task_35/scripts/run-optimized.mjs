#!/usr/bin/env node
// Task 4, section 12: after-optimization run — the SAME 10 scenarios x 2 runs
// as the Day-33 baseline, now through the optimized gateway (cache, routing,
// coalescing). Run 1 is cold, run 2 is warm (identical prompt -> cache hit
// within TTL). Produces reports/optimized/optimized.json/.csv/.md plus a
// gateway snapshot (cache/routing/budget stats) captured via the Internal
// Monitoring API.
//
// Usage (on the VPS or against the deployed API):
//   OPTIMIZED_API_URL=http://localhost:3000/api/v1 \
//   OPTIMIZED_INTERNAL_URL=http://localhost:3000 \
//   MONITORING_API_SECRET=... \
//   node scripts/run-optimized.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = process.env.OPTIMIZED_OUT_DIR ?? join(root, "reports", "optimized");

const API_URL = (process.env.OPTIMIZED_API_URL ?? "http://localhost:3000/api/v1").replace(/\/+$/, "");
const INTERNAL_URL = (process.env.OPTIMIZED_INTERNAL_URL ?? "").replace(/\/+$/, "");
const SECRET = process.env.MONITORING_API_SECRET ?? "";
const PACE_MS = Number(process.env.OPTIMIZED_PACE_MS ?? 5000);
const RUNS_PER_SCENARIO = Number(process.env.OPTIMIZED_RUNS ?? 2);

// MUST stay identical to scripts/run-baseline.mjs for a fair comparison.
const SCENARIOS = [
  { id: "portfolio-overview", prompt: "Покажи мой портфель" },
  { id: "portfolio-value", prompt: "Какова текущая стоимость моего портфеля?" },
  { id: "forecast", prompt: "Сделай краткий прогноз по портфелю на неделю" },
  { id: "diversification", prompt: "Насколько диверсифицирован мой портфель?" },
  { id: "kb-dividend", prompt: "Что такое дивидендная доходность и как её считать?" },
  { id: "kb-risk", prompt: "Объясни, что такое риск-профиль инвестора" },
  { id: "tool-price-history", prompt: "Покажи историю цен SBER за последние 30 дней" },
  { id: "portfolio-holdings", prompt: "Какие инструменты входят в мой портфель и их доли?" },
  { id: "kb-rag", prompt: "Как работает поиск по базе знаний в этой системе?" },
  { id: "advice-bonds", prompt: "Стоит ли увеличить долю облигаций в портфеле?" },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runScenario(scenario, run) {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  let httpStatus = 0;
  let requestId = "";
  let answerPreview = "";
  let error = null;
  let cached = false;
  let route = null;
  let fallbackUsed = null;
  let retryAfterSeconds = null;
  let degraded = null;
  try {
    const res = await fetch(`${API_URL}/agent/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-source": "optimized" },
      body: JSON.stringify({ message: scenario.prompt }),
      signal: AbortSignal.timeout(120_000),
    });
    httpStatus = res.status;
    requestId = res.headers.get("x-request-id") ?? "";
    retryAfterSeconds = res.headers.get("retry-after");
    const body = await res.json().catch(() => ({}));
    answerPreview = (body?.reply ?? body?.message ?? JSON.stringify(body)).slice(0, 160);
    const diagnostics = body?.diagnostics ?? null;
    route = diagnostics?.route ?? null;
    fallbackUsed = typeof diagnostics?.fallbackUsed === "boolean" ? diagnostics.fallbackUsed : null;
    cached = body?.cached === true;
    if (body?.fallback && typeof body.fallback === "object") {
      degraded = body.fallback.kind ?? "fallback";
    }
    if (!res.ok) error = `HTTP ${res.status}`;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const latencyMs = Date.now() - t0;
  return {
    ...scenario,
    run,
    startedAt,
    httpStatus,
    requestId,
    latencyMs,
    cached,
    route,
    fallbackUsed,
    degraded,
    retryAfterSeconds,
    answerPreview,
    error,
    costRub: null,
    modelCalls: null,
    status: null,
  };
}

async function enrichWithTrace(row) {
  if (!INTERNAL_URL || !SECRET || !row.requestId) return;
  try {
    const res = await fetch(
      `${INTERNAL_URL}/internal/monitoring/request-trace?requestId=${encodeURIComponent(row.requestId)}`,
      { headers: { "x-monitoring-secret": SECRET }, signal: AbortSignal.timeout(15_000) },
    );
    if (!res.ok) return;
    const trace = await res.json();
    row.costRub = trace.totalCostRub ?? null;
    row.modelCalls = trace.modelCallCount ?? null;
    row.status = trace.status ?? null;
  } catch {
    // attribution is best-effort
  }
}

async function fetchInternal(path) {
  if (!INTERNAL_URL || !SECRET) return null;
  try {
    const res = await fetch(`${INTERNAL_URL}/internal/monitoring/${path}`, {
      headers: { "x-monitoring-secret": SECRET },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function toCsv(rows) {
  const header =
    "scenario_id,run,http_status,latency_ms,cached,route,fallback_used,degraded,cost_rub,model_calls,request_id,error";
  const lines = rows.map((r) =>
    [
      r.id,
      r.run,
      r.httpStatus,
      r.latencyMs,
      r.cached,
      r.route ?? "",
      r.fallbackUsed ?? "",
      r.degraded ?? "",
      r.costRub ?? "",
      r.modelCalls ?? "",
      r.requestId,
      `"${(r.error ?? "").replace(/"/g, '""')}"`,
    ].join(","),
  );
  return [header, ...lines].join("\n");
}

function summarize(rows) {
  const byScenario = new Map();
  for (const r of rows) {
    if (!byScenario.has(r.id)) byScenario.set(r.id, []);
    byScenario.get(r.id).push(r);
  }
  const scenarios = [...byScenario.entries()].map(([id, list]) => {
    const latencies = list.map((r) => r.latencyMs).sort((a, b) => a - b);
    const costs = list.map((r) => r.costRub).filter((c) => typeof c === "number");
    const cold = list.find((r) => r.run === 1);
    const warm = list.find((r) => r.run === 2);
    return {
      id,
      runs: list.length,
      errors: list.filter((r) => r.error).length,
      cacheHits: list.filter((r) => r.cached).length,
      degraded: list.filter((r) => r.degraded).length,
      avgLatencyMs: Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length),
      p95LatencyMs: latencies[Math.max(0, Math.ceil(latencies.length * 0.95) - 1)],
      coldLatencyMs: cold?.latencyMs ?? null,
      warmLatencyMs: warm?.latencyMs ?? null,
      avgCostRub: costs.length > 0 ? Number((costs.reduce((a, b) => a + b, 0) / costs.length).toFixed(4)) : null,
    };
  });
  const totalLatencies = rows.map((r) => r.latencyMs).sort((a, b) => a - b);
  const totalCosts = rows.map((r) => r.costRub).filter((c) => typeof c === "number");
  const avgCost = totalCosts.length > 0 ? totalCosts.reduce((a, b) => a + b, 0) / totalCosts.length : null;
  return {
    apiBaseUrl: API_URL,
    generatedAt: new Date().toISOString(),
    totalRequests: rows.length,
    totalErrors: rows.filter((r) => r.error).length,
    cacheHits: rows.filter((r) => r.cached).length,
    directRoutes: rows.filter((r) => r.route === "direct").length,
    fallbacks: rows.filter((r) => r.degraded).length,
    p50LatencyMs: totalLatencies[Math.max(0, Math.ceil(totalLatencies.length * 0.5) - 1)],
    p95LatencyMs: totalLatencies[Math.max(0, Math.ceil(totalLatencies.length * 0.95) - 1)],
    avgLatencyMs: Math.round(totalLatencies.reduce((a, b) => a + b, 0) / totalLatencies.length),
    avgCostPerRequestRub: avgCost === null ? null : Number(avgCost.toFixed(4)),
    extrapolatedCostPer100RequestsRub: avgCost === null ? null : Number((avgCost * 100).toFixed(2)),
    scenarios,
  };
}

function toMarkdown(summary, snapshot) {
  const lines = [
    "# After-optimization: 10 сценариев x 2 запуска (source=optimized)",
    "",
    `Сгенерировано: ${summary.generatedAt} · API: ${summary.apiBaseUrl}`,
    "",
    `Запросов: ${summary.totalRequests}, ошибок: ${summary.totalErrors}, cache-хитов: ${summary.cacheHits}, degraded: ${summary.fallbacks}`,
    `Латентность: p50 ${summary.p50LatencyMs} мс · p95 ${summary.p95LatencyMs} мс · avg ${summary.avgLatencyMs} мс`,
    `Средняя стоимость запроса: ${summary.avgCostPerRequestRub ?? "—"} ₽`,
    `Экстраполяция на 100 запросов: ${summary.extrapolatedCostPer100RequestsRub ?? "—"} ₽`,
    "",
    "| Сценарий | Ошибки | cache | cold, мс | warm, мс | avg, мс | p95, мс | Стоимость, ₽ |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const s of summary.scenarios) {
    lines.push(
      `| ${s.id} | ${s.errors}/${s.runs} | ${s.cacheHits}/${s.runs} | ${s.coldLatencyMs ?? "—"} | ${s.warmLatencyMs ?? "—"} | ${s.avgLatencyMs} | ${s.p95LatencyMs} | ${s.avgCostRub ?? "—"} |`,
    );
  }
  lines.push("", "## Снимок шлюза после прогона", "");
  if (snapshot) {
    lines.push("```json", JSON.stringify(snapshot, null, 2), "```");
  } else {
    lines.push("> Снимок недоступен (INTERNAL_URL/SECRET не заданы).");
  }
  lines.push("", "> Сравнение с baseline Дня 33: `GET /internal/monitoring/compare-baseline`.");
  return lines.join("\n");
}

async function main() {
  console.log(`Optimized run: ${SCENARIOS.length} scenarios x ${RUNS_PER_SCENARIO} runs -> ${API_URL}`);
  const rows = [];
  for (const scenario of SCENARIOS) {
    for (let run = 1; run <= RUNS_PER_SCENARIO; run++) {
      const row = await runScenario(scenario, run);
      rows.push(row);
      await enrichWithTrace(row);
      console.log(
        `  [${scenario.id} #${run}] HTTP ${row.httpStatus} ${row.latencyMs} ms` +
          `${row.cached ? " CACHED" : ""}${row.route ? ` route=${row.route}` : ""}${row.degraded ? ` degraded=${row.degraded}` : ""} ${row.error ?? ""}`,
      );
      if (PACE_MS > 0) await sleep(PACE_MS);
    }
  }
  const snapshot = {
    cacheStats: await fetchInternal("cache-stats"),
    routingStats: await fetchInternal("routing-stats"),
    budgetStatus: await fetchInternal("budget-status"),
    reliabilityStats: await fetchInternal("reliability-stats"),
  };
  const summary = summarize(rows);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "optimized.json"), JSON.stringify({ summary, rows, snapshot }, null, 2), "utf8");
  writeFileSync(join(outDir, "optimized.csv"), toCsv(rows), "utf8");
  writeFileSync(join(outDir, "optimized.md"), toMarkdown(summary, snapshot), "utf8");
  console.log(`Wrote ${outDir}{optimized.json,optimized.csv,optimized.md}`);
  if (summary.totalErrors > 0) process.exitCode = 1;
}

await main();
