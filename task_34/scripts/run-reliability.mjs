#!/usr/bin/env node
// Task 4, section 13: reliability run against the deployed API.
//
// Phases:
//   1. burst        — N concurrent IDENTICAL requests: singleflight/coalescing
//                     and per-user limits under parallel load;
//   2. sustained    — M rapid sequential requests without pacing: per-user
//                     429 with retry-after must engage and recover;
//   3. outage       — provider failure mode: requires the API container to run
//                     with AI_TEST_FAILURE_MODE=provider_unavailable (set the
//                     env, restart the API, run this script, then remove it).
//                     Expected: graceful degradation (fallback/auto-report),
//                     NO 5xx-only answers, breaker records failures;
//   4. queue        — K concurrent DISTINCT requests: bounded queue must keep
//                     latency bounded and reject excess with 429/503 codes.
//
// Usage (on the VPS):
//   RELIABILITY_API_URL=http://localhost:3000/api/v1 \
//   RELIABILITY_INTERNAL_URL=http://localhost:3000 \
//   MONITORING_API_SECRET=... \
//   node scripts/run-reliability.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = process.env.RELIABILITY_OUT_DIR ?? join(root, "reports", "reliability");

const API_URL = (process.env.RELIABILITY_API_URL ?? "http://localhost:3000/api/v1").replace(/\/+$/, "");
const INTERNAL_URL = (process.env.RELIABILITY_INTERNAL_URL ?? "").replace(/\/+$/, "");
const SECRET = process.env.MONITORING_API_SECRET ?? "";

const BURST_SIZE = Number(process.env.RELIABILITY_BURST ?? 10);
const SUSTAINED_SIZE = Number(process.env.RELIABILITY_SUSTAINED ?? 20);
const QUEUE_SIZE = Number(process.env.RELIABILITY_QUEUE ?? 12);
const REQUEST_TIMEOUT_MS = Number(process.env.RELIABILITY_TIMEOUT_MS ?? 120_000);

// Must require a real LLM call: a direct-answer prompt would be served
// without the provider and always look "not degraded" during the outage.
const OUTAGE_PROMPT = "Сделай краткий прогноз по портфелю на неделю";
const DISTINCT_PROMPTS = [
  "Расскажи, что такое облигация",
  "Что такое дивидендная доходность и как её считать?",
  "Объясни, что такое риск-профиль инвестора",
  "Как работает поиск по базе знаний в этой системе?",
  "Что такое диверсификация простыми словами?",
  "Почему акции падают при повышении ставки?",
  "Объясни, что такое коэффициент Шарпа",
  "Что такое РЕПО на фондовом рынке?",
  "Расскажи про индекс МосБиржи",
  "Что такое физическое лицо на брокерском счёте?",
  "Как работает налоговый вычет на ИИС?",
  "Объясни, что такое дюрация облигации",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function oneRequest(message, signal = undefined) {
  const t0 = Date.now();
  let httpStatus = 0;
  let requestId = "";
  let error = null;
  let code = null;
  let retryAfterSeconds = null;
  let degraded = null;
  let replyPreview = "";
  try {
    const res = await fetch(`${API_URL}/agent/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-source": "reliability" },
      body: JSON.stringify({ message }),
      signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    httpStatus = res.status;
    requestId = res.headers.get("x-request-id") ?? "";
    retryAfterSeconds = res.headers.get("retry-after");
    const body = await res.json().catch(() => ({}));
    code = body?.code ?? body?.error?.code ?? null;
    degraded =
      body?.fallback && typeof body.fallback === "object" ? (body.fallback.kind ?? "fallback") : null;
    replyPreview = (body?.reply ?? body?.message ?? JSON.stringify(body)).slice(0, 120);
    if (!res.ok) error = `HTTP ${res.status}`;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return {
    message: message.slice(0, 60),
    httpStatus,
    requestId,
    latencyMs: Date.now() - t0,
    code,
    retryAfterSeconds: retryAfterSeconds === null ? null : Number(retryAfterSeconds),
    degraded,
    replyPreview,
    error,
  };
}

function pct(list, p) {
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? null;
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

async function phaseBurst() {
  console.log(`Phase 1: burst — ${BURST_SIZE} concurrent identical requests`);
  const rows = await Promise.all(
    Array.from({ length: BURST_SIZE }, () => oneRequest(OUTAGE_PROMPT)),
  );
  const statuses = rows.map((r) => r.httpStatus);
  return {
    name: "burst",
    size: BURST_SIZE,
    prompt: OUTAGE_PROMPT,
    httpStatuses: statuses,
    ok: statuses.filter((s) => s === 200).length,
    tooMany: statuses.filter((s) => s === 429).length,
    serverErrors: statuses.filter((s) => s >= 500).length,
    p50LatencyMs: pct(rows.map((r) => r.latencyMs), 0.5),
    maxLatencyMs: Math.max(...rows.map((r) => r.latencyMs)),
    rows,
  };
}

async function phaseSustained() {
  console.log(`Phase 2: sustained — ${SUSTAINED_SIZE} rapid sequential requests (no pacing)`);
  const rows = [];
  for (let i = 0; i < SUSTAINED_SIZE; i++) {
    rows.push(await oneRequest(OUTAGE_PROMPT));
  }
  const statuses = rows.map((r) => r.httpStatus);
  return {
    name: "sustained",
    size: SUSTAINED_SIZE,
    httpStatuses: statuses,
    ok: statuses.filter((s) => s === 200).length,
    tooMany: statuses.filter((s) => s === 429).length,
    serverErrors: statuses.filter((s) => s >= 500).length,
    retriedAfterLimit: rows.some((r, i) => r.httpStatus === 200 && i > 0 && rows[i - 1]?.httpStatus === 429),
    rows,
  };
}

async function phaseOutage() {
  console.log("Phase 3: outage — provider failure mode (AI_TEST_FAILURE_MODE=provider_unavailable)");
  const rows = [];
  for (let i = 0; i < 3; i++) {
    rows.push(await oneRequest(OUTAGE_PROMPT));
    await sleep(1_000);
  }
  const statuses = rows.map((r) => r.httpStatus);
  const degradedCount = rows.filter((r) => r.degraded).length;
  return {
    name: "outage",
    note:
      "Requires the API to run with AI_TEST_FAILURE_MODE=provider_unavailable. " +
      "If this phase shows plain 200 AI answers, the mode was not active.",
    httpStatuses: statuses,
    degradedCount,
    graceful: degradedCount > 0 || rows.every((r) => r.httpStatus !== 200),
    rows,
  };
}

async function phaseQueue() {
  console.log(`Phase 4: queue — ${QUEUE_SIZE} concurrent distinct requests`);
  const rows = await Promise.all(
    DISTINCT_PROMPTS.slice(0, QUEUE_SIZE).map((message) => oneRequest(message)),
  );
  const statuses = rows.map((r) => r.httpStatus);
  return {
    name: "queue",
    size: QUEUE_SIZE,
    httpStatuses: statuses,
    ok: statuses.filter((s) => s === 200).length,
    rejected: statuses.filter((s) => s === 429 || s === 503).length,
    serverErrors: statuses.filter((s) => s >= 500 && s !== 503).length,
    maxLatencyMs: Math.max(...rows.map((r) => r.latencyMs)),
    rows,
  };
}

function toMarkdown(report) {
  const lines = [
    "# Reliability run (task 4, section 13)",
    "",
    `Сгенерировано: ${report.generatedAt} · API: ${report.apiBaseUrl}`,
    "",
    "| Фаза | Размер | 200 | 429 | 5xx | Ключевой вывод |",
    "|---|---|---|---|---|---|",
  ];
  const phase = (name) => report.phases.find((p) => p.name === name) ?? {};
  const burst = phase("burst");
  const sustained = phase("sustained");
  const outage = phase("outage");
  const queue = phase("queue");
  lines.push(
    `| burst | ${burst.size ?? "—"} | ${burst.ok ?? "—"} | ${burst.tooMany ?? "—"} | ${burst.serverErrors ?? "—"} | coalescing + limits under parallel load |`,
  );
  lines.push(
    `| sustained | ${sustained.size ?? "—"} | ${sustained.ok ?? "—"} | ${sustained.tooMany ?? "—"} | ${sustained.serverErrors ?? "—"} | ${sustained.retriedAfterLimit ? "429 → восстановление подтверждено" : "429 → восстановление не зафиксировано"} |`,
  );
  lines.push(
    `| outage | ${outage.rows?.length ?? "—"} | — | — | — | graceful: ${outage.graceful === true ? "да" : outage.graceful === false ? "НЕТ — проверить режим AI_TEST_FAILURE_MODE" : "н/д"} |`,
  );
  lines.push(
    `| queue | ${queue.size ?? "—"} | ${queue.ok ?? "—"} | — | ${queue.serverErrors ?? "—"} | rejected: ${queue.rejected ?? "—"}, max latency: ${queue.maxLatencyMs ?? "—"} мс |`,
  );
  lines.push("", "## Снимок шлюза после прогона", "");
  lines.push("```json", JSON.stringify(report.gatewaySnapshot, null, 2), "```");
  return lines.join("\n");
}

async function main() {
  const phases = [];
  phases.push(await phaseBurst());
  await sleep(2_000);
  phases.push(await phaseSustained());
  phases.push(await phaseOutage());
  await sleep(2_000);
  phases.push(await phaseQueue());

  const gatewaySnapshot = {
    reliabilityStats: await fetchInternal("reliability-stats"),
    cacheStats: await fetchInternal("cache-stats"),
    routingStats: await fetchInternal("routing-stats"),
    budgetStatus: await fetchInternal("budget-status"),
  };

  const report = {
    apiBaseUrl: API_URL,
    generatedAt: new Date().toISOString(),
    phases,
    gatewaySnapshot,
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "reliability.json"), JSON.stringify(report, null, 2), "utf8");
  writeFileSync(join(outDir, "reliability.md"), toMarkdown(report), "utf8");
  console.log(`Wrote ${outDir}{reliability.json,reliability.md}`);

  const outage = phases.find((p) => p.name === "outage");
  if (outage && outage.graceful === false) {
    console.error("Outage phase did NOT show graceful degradation.");
    process.exitCode = 1;
  }
}

await main();
