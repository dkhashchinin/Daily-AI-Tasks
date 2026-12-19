#!/usr/bin/env node
// Task 3, section 8: baseline run — 10 fixed scenarios x 2 runs against the
// deployed API with source=baseline. Produces reports/baseline/baseline.json,
// baseline.csv and baseline.md (per-scenario cost/latency + extrapolation to
// 100 requests).
//
// Usage:
//   BASELINE_API_URL=http://localhost:3000/api/v1 \
//   BASELINE_INTERNAL_URL=http://localhost:3000 \
//   MONITORING_API_SECRET=... \
//   node scripts/run-baseline.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = process.env.BASELINE_OUT_DIR ?? join(root, "reports", "baseline");

const API_URL = (process.env.BASELINE_API_URL ?? "http://localhost:3000/api/v1").replace(/\/+$/, "");
const INTERNAL_URL = (process.env.BASELINE_INTERNAL_URL ?? "").replace(/\/+$/, "");
const SECRET = process.env.MONITORING_API_SECRET ?? "";
const PACE_MS = Number(process.env.BASELINE_PACE_MS ?? 7000);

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
const RUNS_PER_SCENARIO = 2;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runScenario(scenario, run) {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  let httpStatus = 0;
  let requestId = "";
  let answerPreview = "";
  let error = null;
  try {
    const res = await fetch(`${API_URL}/agent/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-source": "baseline" },
      body: JSON.stringify({ message: scenario.prompt, sessionId: randomUUID() }),
      signal: AbortSignal.timeout(120_000),
    });
    httpStatus = res.status;
    requestId = res.headers.get("x-request-id") ?? "";
    const body = await res.json().catch(() => ({}));
    answerPreview = (body?.reply ?? body?.message ?? JSON.stringify(body)).slice(0, 160);
    if (!res.ok) error = `HTTP ${res.status}`;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const latencyMs = Date.now() - t0;
  return { ...scenario, run, startedAt, httpStatus, requestId, latencyMs, answerPreview, error, costRub: null, modelCalls: null, toolCalls: null, status: null };
}

async function enrichWithTrace(row) {
  if (!INTERNAL_URL || !SECRET || !row.requestId) return;
  try {
    const res = await fetch(`${INTERNAL_URL}/internal/monitoring/request-trace?requestId=${encodeURIComponent(row.requestId)}`, {
      headers: { "x-monitoring-secret": SECRET },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return;
    const trace = await res.json();
    row.costRub = trace.request?.totalCostRub ?? null;
    row.modelCalls = trace.request?.modelCallCount ?? null;
    row.toolCalls = trace.request?.toolCallCount ?? null;
    row.status = trace.request?.status ?? null;
  } catch {
    // attribution is best-effort
  }
}

function toCsv(rows) {
  const header = "scenario_id,scenario,run,http_status,latency_ms,cost_rub,model_calls,tool_calls,request_id,status,error";
  const lines = rows.map((r) =>
    [
      r.id,
      `"${r.prompt.replace(/"/g, '""')}"`,
      r.run,
      r.httpStatus,
      r.latencyMs,
      r.costRub ?? "",
      r.modelCalls ?? "",
      r.toolCalls ?? "",
      r.requestId,
      r.status ?? "",
      r.error ?? "",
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
    return {
      id,
      prompt: list[0].prompt,
      runs: list.length,
      errors: list.filter((r) => r.error).length,
      avgLatencyMs: Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length),
      p95LatencyMs: latencies[Math.max(0, Math.ceil(latencies.length * 0.95) - 1)],
      avgCostRub: costs.length > 0 ? Number((costs.reduce((a, b) => a + b, 0) / costs.length).toFixed(4)) : null,
    };
  });
  const totalLatencies = rows.map((r) => r.latencyMs).sort((a, b) => a - b);
  const totalCosts = rows.map((r) => r.costRub).filter((c) => typeof c === "number");
  const avgCostPerRequest = totalCosts.length > 0 ? totalCosts.reduce((a, b) => a + b, 0) / totalCosts.length : null;
  return {
    apiBaseUrl: API_URL,
    generatedAt: new Date().toISOString(),
    totalRequests: rows.length,
    totalErrors: rows.filter((r) => r.error).length,
    p50LatencyMs: totalLatencies[Math.max(0, Math.ceil(totalLatencies.length * 0.5) - 1)],
    p95LatencyMs: totalLatencies[Math.max(0, Math.ceil(totalLatencies.length * 0.95) - 1)],
    avgLatencyMs: Math.round(totalLatencies.reduce((a, b) => a + b, 0) / totalLatencies.length),
    avgCostPerRequestRub: avgCostPerRequest === null ? null : Number(avgCostPerRequest.toFixed(4)),
    extrapolatedCostPer100RequestsRub: avgCostPerRequest === null ? null : Number((avgCostPerRequest * 100).toFixed(2)),
    scenarios,
  };
}

function toMarkdown(summary) {
  const lines = [
    "# Baseline: 10 сценариев x 2 запуска (source=baseline)",
    "",
    `Сгенерировано: ${summary.generatedAt} · API: ${summary.apiBaseUrl}`,
    "",
    `Запросов: ${summary.totalRequests}, ошибок: ${summary.totalErrors}`,
    `Латентность: p50 ${summary.p50LatencyMs} мс · p95 ${summary.p95LatencyMs} мс · avg ${summary.avgLatencyMs} мс`,
    `Средняя стоимость запроса: ${summary.avgCostPerRequestRub ?? "—"} ₽`,
    `Экстраполяция на 100 запросов: ${summary.extrapolatedCostPer100RequestsRub ?? "—"} ₽`,
    "",
    "| Сценарий | Промпт | Ошибки | avg, мс | p95, мс | Стоимость запроса, ₽ |",
    "|---|---|---|---|---|---|",
  ];
  for (const s of summary.scenarios) {
    lines.push(`| ${s.id} | ${s.prompt} | ${s.errors}/${s.runs} | ${s.avgLatencyMs} | ${s.p95LatencyMs} | ${s.avgCostRub ?? "—"} |`);
  }
  lines.push("", "> Стоимость запроса берётся из request-trace (Internal Monitoring API); \"—\" означает, что атрибуция недоступна.");
  return lines.join("\n");
}

async function main() {
  console.log(`Baseline: ${SCENARIOS.length} scenarios x ${RUNS_PER_SCENARIO} runs -> ${API_URL}`);
  const rows = [];
  for (const scenario of SCENARIOS) {
    for (let run = 1; run <= RUNS_PER_SCENARIO; run++) {
      const row = await runScenario(scenario, run);
      rows.push(row);
      console.log(
        `  [${scenario.id} #${run}] HTTP ${row.httpStatus} ${row.latencyMs} ms ${row.error ?? ""}`,
      );
      await enrichWithTrace(row);
      if (PACE_MS > 0) await sleep(PACE_MS); // stay under the per-IP rate limit
    }
  }
  const summary = summarize(rows);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "baseline.json"), JSON.stringify({ summary, rows }, null, 2), "utf8");
  writeFileSync(join(outDir, "baseline.csv"), toCsv(rows), "utf8");
  writeFileSync(join(outDir, "baseline.md"), toMarkdown(summary), "utf8");
  console.log(`Wrote ${outDir}{baseline.json,baseline.csv,baseline.md}`);
  if (summary.totalErrors > 0) process.exitCode = 1;
}

await main();
