import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { ConfigService } from "../config/config.service";
import { AiError } from "../ai/ai.types";

/**
 * Internal Monitoring API aggregates (task 3, section 4).
 *
 * Every number is computed with SQL/TypeScript on the backend — never by the
 * model. Rows carry metadata only. Raw SQL uses Prisma's default quoted table
 * names ("AiModelCall", "AiRequest", "ToolCallLog", "PendingAction").
 */

export interface TimeWindow {
  from: Date;
  to: Date;
}

export class MonitoringInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MonitoringInputError";
  }
}

/** Parses a query window; defaults to the last 24 hours. */
export function parseWindow(fromRaw?: string, toRaw?: string): TimeWindow {
  const to = toRaw ? parseDate(toRaw, "to") : new Date();
  const from = fromRaw ? parseDate(fromRaw, "from") : new Date(to.getTime() - 24 * 3600 * 1000);
  if (from.getTime() >= to.getTime()) {
    throw new MonitoringInputError("Параметр from должен быть раньше to.");
  }
  // A year is plenty for this VPS-sized dataset and keeps queries bounded.
  if (to.getTime() - from.getTime() > 400 * 24 * 3600 * 1000) {
    throw new MonitoringInputError("Окно запроса не может превышать 400 дней.");
  }
  return { from, to };
}

function parseDate(raw: string, name: string): Date {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new MonitoringInputError(`Некорректная дата в параметре ${name}: «${raw}».`);
  }
  return d;
}

/** BigInt-safe number coercion for raw SQL aggregates. */
function num(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "bigint") return Number(value);
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

@Injectable()
export class MonitoringService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  // ---------------------------------------------------------------------------
  // /health
  // ---------------------------------------------------------------------------

  async health(): Promise<Record<string, unknown>> {
    const postgres = await this.postgresHealth();
    const [ai, broker] = await Promise.all([this.aiProviderHealth(), this.brokerHealth()]);
    return {
      api: {
        status: "ok",
        uptimeSec: Math.round(process.uptime()),
        node: process.version,
        failureMode: this.config.env.AI_TEST_FAILURE_MODE,
      },
      postgres,
      aiProvider: ai,
      broker,
      checkedAt: new Date().toISOString(),
    };
  }

  private async postgresHealth(): Promise<Record<string, unknown>> {
    if (!this.prisma.databaseConfigured) {
      return { up: false, reason: "DATABASE_URL not configured" };
    }
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return { up: true };
    } catch (err) {
      return { up: false, reason: (err as Error).message.slice(0, 200) };
    }
  }

  private async aiProviderHealth(): Promise<Record<string, unknown>> {
    const configured = Boolean(this.config.env.AI_BASE_URL && this.config.env.AI_API_KEY);
    if (!this.prisma.databaseConfigured) {
      return { configured, mode: "unknown", reason: "db not configured" };
    }
    const rows = (await this.prisma.$queryRaw`
      SELECT status, "errorType", "errorMessage", "createdAt", model
      FROM "AiModelCall"
      WHERE "createdAt" > now() - interval '7 days'
      ORDER BY "createdAt" DESC
      LIMIT 1
    `) as Array<{
      status: string;
      errorType: string | null;
      errorMessage: string | null;
      createdAt: Date;
      model: string;
    }>;
    const last = rows[0];
    return {
      configured,
      mode: this.config.env.AI_TEST_FAILURE_MODE === "off" ? "normal" : `test:${this.config.env.AI_TEST_FAILURE_MODE}`,
      lastKnown: last
        ? {
            status: last.status,
            model: last.model,
            at: last.createdAt.toISOString(),
            errorType: last.errorType ?? null,
            errorMessage: last.errorMessage ? last.errorMessage.slice(0, 200) : null,
          }
        : null,
    };
  }

  private async brokerHealth(): Promise<Record<string, unknown>> {
    if (!this.prisma.databaseConfigured) {
      return { mode: this.config.env.BROKER_MODE, reason: "db not configured" };
    }
    const rows = (await this.prisma.$queryRaw`
      SELECT "toolName", error, "createdAt"
      FROM "ToolCallLog"
      WHERE ok = false AND "createdAt" > now() - interval '7 days'
      ORDER BY "createdAt" DESC
      LIMIT 1
    `) as Array<{ toolName: string; error: string | null; createdAt: Date }>;
    const last = rows[0];
    return {
      mode: this.config.env.BROKER_MODE,
      tokenConfigured: this.config.env.T_INVEST_TOKEN.length > 0,
      lastToolError: last
        ? { tool: last.toolName, at: last.createdAt.toISOString(), error: (last.error ?? "").slice(0, 200) }
        : null,
    };
  }

  // ---------------------------------------------------------------------------
  // /ai-usage
  // ---------------------------------------------------------------------------

  async aiUsage(win: TimeWindow, source?: string): Promise<Record<string, unknown>> {
    const rows = (await this.prisma.$queryRaw`
      SELECT model, "callType",
             COUNT(*)::int AS calls,
             COALESCE(SUM("inputTokens"), 0)::bigint AS "inputTokens",
             COALESCE(SUM("outputTokens"), 0)::bigint AS "outputTokens",
             COALESCE(SUM("cachedTokens"), 0)::bigint AS "cachedTokens",
             COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0)::int AS "successCalls",
             COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0)::int AS "errorCalls"
      FROM "AiModelCall"
      WHERE "createdAt" BETWEEN ${win.from} AND ${win.to}
        ${source ? Prisma.sql`AND source = ${source}` : Prisma.empty}
      GROUP BY model, "callType"
      ORDER BY calls DESC
    `) as Array<{
      model: string;
      callType: string;
      calls: number;
      inputTokens: unknown;
      outputTokens: unknown;
      cachedTokens: unknown;
      successCalls: number;
      errorCalls: number;
    }>;

    const byModel = rows.map((r) => ({
      model: r.model,
      callType: r.callType,
      calls: num(r.calls),
      inputTokens: num(r.inputTokens),
      outputTokens: num(r.outputTokens),
      cachedTokens: num(r.cachedTokens),
      successCalls: num(r.successCalls),
      errorCalls: num(r.errorCalls),
    }));
    const totals = byModel.reduce(
      (acc, r) => ({
        calls: acc.calls + r.calls,
        inputTokens: acc.inputTokens + r.inputTokens,
        outputTokens: acc.outputTokens + r.outputTokens,
        cachedTokens: acc.cachedTokens + r.cachedTokens,
        errorCalls: acc.errorCalls + r.errorCalls,
      }),
      { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, errorCalls: 0 },
    );
    return {
      window: isoWindow(win),
      source: source ?? null,
      totals,
      byModel,
    };
  }

  // ---------------------------------------------------------------------------
  // /ai-costs
  // ---------------------------------------------------------------------------

  async aiCosts(win: TimeWindow, source?: string): Promise<Record<string, unknown>> {
    const sourceFilter = source ? Prisma.sql`AND source = ${source}` : Prisma.empty;

    const byDay = (await this.prisma.$queryRaw`
      SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day,
             COALESCE(SUM("costTotalRub"), 0)::float8 AS cost,
             COUNT(*)::int AS calls
      FROM "AiModelCall"
      WHERE status = 'success'
        AND "createdAt" BETWEEN ${win.from} AND ${win.to}
        ${sourceFilter}
      GROUP BY 1
      ORDER BY 1
    `) as Array<{ day: string; cost: number; calls: number }>;

    const totals = (await this.prisma.$queryRaw`
      SELECT
        COALESCE(SUM("costTotalRub"), 0)::float8 AS "totalCostRub",
        COALESCE(SUM(CASE WHEN "costStatus" = 'unknown' THEN 1 ELSE 0 END), 0)::int AS "unknownCalls",
        COUNT(*)::int AS "successCalls",
        COUNT(DISTINCT "aiRequestId")::int AS "requests"
      FROM "AiModelCall"
      WHERE status = 'success'
        AND "createdAt" BETWEEN ${win.from} AND ${win.to}
        ${sourceFilter}
    `) as Array<{ totalCostRub: number; unknownCalls: number; successCalls: number; requests: number }>;

    const t = totals[0] ?? { totalCostRub: 0, unknownCalls: 0, successCalls: 0, requests: 0 };
    const mostExpensive = (await this.prisma.$queryRaw`
      SELECT id, "callType", source, "totalCostRub", "totalLatencyMs", "createdAt", "modelCallCount", "toolCallCount"
      FROM "AiRequest"
      WHERE "totalCostRub" IS NOT NULL
        AND "createdAt" BETWEEN ${win.from} AND ${win.to}
        ${source ? Prisma.sql`AND source = ${source}` : Prisma.empty}
      ORDER BY "totalCostRub" DESC
      LIMIT 1
    `) as Array<{
      id: string;
      callType: string;
      source: string;
      totalCostRub: number | null;
      totalLatencyMs: number | null;
      createdAt: Date;
      modelCallCount: number;
      toolCallCount: number;
    }>;

    const byModel = (await this.prisma.$queryRaw`
      SELECT model, COALESCE(SUM("costTotalRub"), 0)::float8 AS cost
      FROM "AiModelCall"
      WHERE status = 'success'
        AND "createdAt" BETWEEN ${win.from} AND ${win.to}
        ${sourceFilter}
      GROUP BY model
      ORDER BY cost DESC
    `) as Array<{ model: string; cost: number }>;

    const me = mostExpensive[0];
    return {
      window: isoWindow(win),
      source: source ?? null,
      totalCostRub: round4(num(t.totalCostRub)),
      unknownShare: t.successCalls > 0 ? round4(t.unknownCalls / t.successCalls) : 0,
      unknownCalls: num(t.unknownCalls),
      successCalls: num(t.successCalls),
      avgCostPerRequestRub:
        num(t.requests) > 0 ? round4(num(t.totalCostRub) / num(t.requests)) : null,
      avgCostPerModelCallRub:
        num(t.successCalls) > 0 ? round4(num(t.totalCostRub) / num(t.successCalls)) : null,
      extrapolatedCostPer100RequestsRub:
        num(t.requests) > 0 ? round2((num(t.totalCostRub) / num(t.requests)) * 100) : null,
      byModel: byModel.map((r) => ({ model: r.model, costRub: round4(num(r.cost)) })),
      byDay: byDay.map((r) => ({ day: r.day, costRub: round4(num(r.cost)), calls: num(r.calls) })),
      mostExpensiveRequest: me
        ? {
            id: me.id,
            callType: me.callType,
            source: me.source,
            totalCostRub: me.totalCostRub !== null ? round4(num(me.totalCostRub)) : null,
            totalLatencyMs: me.totalLatencyMs,
            modelCallCount: num(me.modelCallCount),
            toolCallCount: num(me.toolCallCount),
            createdAt: me.createdAt.toISOString(),
          }
        : null,
    };
  }

  // ---------------------------------------------------------------------------
  // /latency
  // ---------------------------------------------------------------------------

  async latency(win: TimeWindow, source?: string): Promise<Record<string, unknown>> {
    const sourceFilter = source ? Prisma.sql`AND source = ${source}` : Prisma.empty;
    const modelRows = (await this.prisma.$queryRaw`
      SELECT "callType",
             COUNT(*)::int AS calls,
             AVG("latencyMs")::float8 AS avg,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY "latencyMs")::float8 AS p50,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY "latencyMs")::float8 AS p95,
             percentile_cont(0.99) WITHIN GROUP (ORDER BY "latencyMs")::float8 AS p99
      FROM "AiModelCall"
      WHERE "createdAt" BETWEEN ${win.from} AND ${win.to}
        ${sourceFilter}
      GROUP BY "callType"
    `) as Array<{ callType: string; calls: number; avg: number; p50: number; p95: number; p99: number }>;

    const requestRows = (await this.prisma.$queryRaw`
      SELECT "callType",
             COUNT(*)::int AS requests,
             AVG("totalLatencyMs")::float8 AS avg,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY "totalLatencyMs")::float8 AS p50,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY "totalLatencyMs")::float8 AS p95,
             percentile_cont(0.99) WITHIN GROUP (ORDER BY "totalLatencyMs")::float8 AS p99
      FROM "AiRequest"
      WHERE "totalLatencyMs" IS NOT NULL
        AND "createdAt" BETWEEN ${win.from} AND ${win.to}
        ${sourceFilter}
      GROUP BY "callType"
    `) as Array<{ callType: string; requests: number; avg: number; p50: number; p95: number; p99: number }>;

    const pct = (v: number | null): number | null => (v === null ? null : Math.round(num(v)));
    return {
      window: isoWindow(win),
      source: source ?? null,
      modelCalls: modelRows.map((r) => ({
        callType: r.callType,
        calls: num(r.calls),
        avgMs: pct(r.avg),
        p50Ms: pct(r.p50),
        p95Ms: pct(r.p95),
        p99Ms: pct(r.p99),
      })),
      aiRequests: requestRows.map((r) => ({
        callType: r.callType,
        requests: num(r.requests),
        avgMs: pct(r.avg),
        p50Ms: pct(r.p50),
        p95Ms: pct(r.p95),
        p99Ms: pct(r.p99),
      })),
    };
  }

  // ---------------------------------------------------------------------------
  // /errors
  // ---------------------------------------------------------------------------

  async errors(win: TimeWindow, source?: string): Promise<Record<string, unknown>> {
    const sourceFilter = source ? Prisma.sql`AND source = ${source}` : Prisma.empty;
    const byType = (await this.prisma.$queryRaw`
      SELECT COALESCE("errorType", 'unknown') AS "errorType",
             "callType",
             COUNT(*)::int AS errors
      FROM "AiModelCall"
      WHERE status = 'error'
        AND "createdAt" BETWEEN ${win.from} AND ${win.to}
        ${sourceFilter}
      GROUP BY 1, 2
      ORDER BY errors DESC
    `) as Array<{ errorType: string; callType: string; errors: number }>;

    const totalsRow = (await this.prisma.$queryRaw`
      SELECT
        COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0)::int AS errors,
        COUNT(*)::int AS calls
      FROM "AiModelCall"
      WHERE "createdAt" BETWEEN ${win.from} AND ${win.to}
        ${sourceFilter}
    `) as Array<{ errors: number; calls: number }>;

    const t = totalsRow[0] ?? { errors: 0, calls: 0 };
    const total = num(t.calls);
    const errorCount = num(t.errors);
    return {
      window: isoWindow(win),
      source: source ?? null,
      totalCalls: total,
      totalErrors: errorCount,
      errorShare: total > 0 ? round4(errorCount / total) : 0,
      byErrorTypeAndCallType: byType.map((r) => ({
        errorType: r.errorType,
        callType: r.callType,
        errors: num(r.errors),
        share: total > 0 ? round4(num(r.errors) / total) : 0,
      })),
    };
  }

  // ---------------------------------------------------------------------------
  // /tools
  // ---------------------------------------------------------------------------

  async tools(win: TimeWindow): Promise<Record<string, unknown>> {
    const toolRows = (await this.prisma.$queryRaw`
      SELECT "toolName",
             COUNT(*)::int AS calls,
             COALESCE(SUM(CASE WHEN ok = false THEN 1 ELSE 0 END), 0)::int AS errors,
             AVG("durationMs")::float8 AS avg,
             MAX("durationMs")::int AS max,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY "durationMs")::float8 AS p95
      FROM "ToolCallLog"
      WHERE "createdAt" BETWEEN ${win.from} AND ${win.to}
      GROUP BY "toolName"
      ORDER BY calls DESC
    `) as Array<{ toolName: string; calls: number; errors: number; avg: number; max: number; p95: number }>;

    const confirmRows = (await this.prisma.$queryRaw`
      SELECT status, COUNT(*)::int AS count
      FROM "PendingAction"
      WHERE "createdAt" BETWEEN ${win.from} AND ${win.to}
      GROUP BY status
    `) as Array<{ status: string; count: number }>;

    const confirmations: Record<string, number> = {
      pending: 0,
      confirmed: 0,
      cancelled: 0,
      expired: 0,
      failed: 0,
      executing: 0,
    };
    for (const r of confirmRows) {
      if (r.status === "executed") confirmations.confirmed = num(r.count);
      else if (r.status in confirmations) confirmations[r.status] = num(r.count);
    }

    return {
      window: isoWindow(win),
      tools: toolRows.map((r) => ({
        tool: r.toolName,
        calls: num(r.calls),
        errors: num(r.errors),
        errorShare: num(r.calls) > 0 ? round4(num(r.errors) / num(r.calls)) : 0,
        avgMs: Math.round(num(r.avg)),
        p95Ms: Math.round(num(r.p95)),
        maxMs: num(r.max),
      })),
      confirmations,
    };
  }

  // ---------------------------------------------------------------------------
  // /top-requests
  // ---------------------------------------------------------------------------

  async topRequests(
    win: TimeWindow,
    sort: "cost" | "duration",
    limit: number,
    source?: string,
  ): Promise<Record<string, unknown>> {
    const capped = Math.min(Math.max(limit, 1), 50);
    const orderBy =
      sort === "cost" ? Prisma.raw('"totalCostRub" DESC NULLS LAST') : Prisma.raw('"totalLatencyMs" DESC NULLS LAST');
    const rows = (await this.prisma.$queryRaw`
      SELECT id, "createdAt", "callType", source, status,
             "totalCostRub", "totalLatencyMs", "modelCallCount", "toolCallCount", "errorType"
      FROM "AiRequest"
      WHERE "createdAt" BETWEEN ${win.from} AND ${win.to}
        ${source ? Prisma.sql`AND source = ${source}` : Prisma.empty}
      ORDER BY ${orderBy}
      LIMIT ${capped}
    `) as Array<{
      id: string;
      createdAt: Date;
      callType: string;
      source: string;
      status: string;
      totalCostRub: number | null;
      totalLatencyMs: number | null;
      modelCallCount: number;
      toolCallCount: number;
      errorType: string | null;
    }>;

    return {
      window: isoWindow(win),
      sort,
      limit: capped,
      source: source ?? null,
      requests: rows.map((r) => ({
        id: r.id,
        createdAt: r.createdAt.toISOString(),
        callType: r.callType,
        source: r.source,
        status: r.status,
        totalCostRub: r.totalCostRub !== null ? round4(num(r.totalCostRub)) : null,
        totalLatencyMs: r.totalLatencyMs,
        modelCallCount: num(r.modelCallCount),
        toolCallCount: num(r.toolCallCount),
        errorType: r.errorType,
      })),
    };
  }

  // ---------------------------------------------------------------------------
  // /request-trace
  // ---------------------------------------------------------------------------

  async requestTrace(requestId: string): Promise<Record<string, unknown>> {
    if (!requestId || requestId.length > 128) {
      throw new MonitoringInputError("Некорректный параметр requestId.");
    }
    const requests = (await this.prisma.$queryRaw`
      SELECT id, "httpRequestId", "createdAt", "callType", source, status,
             "totalCostRub", "totalLatencyMs", "modelCallCount", "toolCallCount", "errorType"
      FROM "AiRequest"
      WHERE id = ${requestId} OR "httpRequestId" = ${requestId}
      LIMIT 1
    `) as Array<{
      id: string;
      httpRequestId: string | null;
      createdAt: Date;
      callType: string;
      source: string;
      status: string;
      totalCostRub: number | null;
      totalLatencyMs: number | null;
      modelCallCount: number;
      toolCallCount: number;
      errorType: string | null;
    }>;
    const req = requests[0];
    if (!req) {
      throw new AiError("AI_INVALID_RESPONSE", `Запрос «${requestId}» не найден в телеметрии.`);
    }

    const modelCalls = (await this.prisma.$queryRaw`
      SELECT id, "createdAt", provider, model, "callType", "inputTokens", "outputTokens",
             "cachedTokens", "costTotalRub", "costStatus", "latencyMs", status, "errorType",
             attempt, "agentIteration"
      FROM "AiModelCall"
      WHERE "aiRequestId" = ${req.id}
      ORDER BY "createdAt" ASC
    `) as Array<Record<string, unknown>>;

    const toolCalls = (await this.prisma.$queryRaw`
      SELECT id, "createdAt", "toolName", ok, "durationMs", error, "errorType", "requestId"
      FROM "ToolCallLog"
      WHERE "aiRequestId" = ${req.id}
      ORDER BY "createdAt" ASC
    `) as Array<Record<string, unknown>>;

    const ragSearches = (await this.prisma.$queryRaw`
      SELECT id, "createdAt", "durationMs", "embeddingLatencyMs", "chunksReturned", "contextChars", status
      FROM "RagSearchLog"
      WHERE "aiRequestId" = ${req.id}
      ORDER BY "createdAt" ASC
    `) as Array<Record<string, unknown>>;

    const steps = [
      ...modelCalls.map((r) => ({
        kind: "model_call" as const,
        at: (r.createdAt as Date).toISOString(),
        model: r.model,
        callType: r.callType,
        inputTokens: num(r.inputTokens),
        outputTokens: num(r.outputTokens),
        cachedTokens: num(r.cachedTokens),
        costRub: r.costTotalRub !== null ? round4(num(r.costTotalRub)) : null,
        costStatus: r.costStatus,
        latencyMs: num(r.latencyMs),
        status: r.status,
        errorType: r.errorType,
        attempt: num(r.attempt),
        agentIteration: r.agentIteration === null ? null : num(r.agentIteration),
      })),
      ...toolCalls.map((r) => ({
        kind: "tool_call" as const,
        at: (r.createdAt as Date).toISOString(),
        tool: r.toolName,
        ok: r.ok,
        durationMs: num(r.durationMs),
        errorType: r.errorType,
        error: r.error ? String(r.error).slice(0, 200) : null,
      })),
      ...ragSearches.map((r) => ({
        kind: "rag_search" as const,
        at: (r.createdAt as Date).toISOString(),
        durationMs: num(r.durationMs),
        embeddingLatencyMs: num(r.embeddingLatencyMs),
        chunksReturned: num(r.chunksReturned),
        contextChars: num(r.contextChars),
        status: r.status,
      })),
    ].sort((a, b) => a.at.localeCompare(b.at));

    return {
      requestId: req.httpRequestId ?? req.id,
      aiRequestId: req.id,
      createdAt: req.createdAt.toISOString(),
      callType: req.callType,
      source: req.source,
      status: req.status,
      totalCostRub: req.totalCostRub !== null ? round4(num(req.totalCostRub)) : null,
      totalLatencyMs: req.totalLatencyMs,
      modelCallCount: num(req.modelCallCount),
      toolCallCount: num(req.toolCallCount),
      errorType: req.errorType,
      steps,
    };
  }

  // ---------------------------------------------------------------------------
  // /server (Prometheus HTTP API)
  // ---------------------------------------------------------------------------

  async server(): Promise<Record<string, unknown>> {
    const base = this.config.env.MONITORING_PROM_URL.replace(/\/+$/, "");
    const queries: Record<string, string> = {
      cpuPercent: "100 * (1 - avg(rate(node_cpu_seconds_total{mode=\"idle\"}[5m])))",
      ramPercent:
        "(1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes) * 100",
      diskUsedPercent:
        "(1 - node_filesystem_avail_bytes{mountpoint=\"/\",fstype!~\"tmpfs|overlay\"} / node_filesystem_size_bytes{mountpoint=\"/\",fstype!~\"tmpfs|overlay\"}) * 100",
    };
    const out: Record<string, unknown> = { prometheus: base, available: true };
    let any = false;
    for (const [key, query] of Object.entries(queries)) {
      try {
        const value = await this.queryPromScalar(base, query);
        out[key] = value === null ? null : round2(value);
        if (value !== null) any = true;
      } catch (err) {
        out[key] = null;
        out.available = false;
        out.reason = (err as Error).message.slice(0, 200);
      }
    }
    out.available = any;
    out.collectedAt = new Date().toISOString();
    return out;
  }

  private async queryPromScalar(base: string, query: string): Promise<number | null> {
    const url = `${base}/api/v1/query?query=${encodeURIComponent(query)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`Prometheus HTTP ${res.status}`);
    const body = (await res.json()) as {
      status?: string;
      data?: { resultType?: string; result?: Array<{ value?: [number, string] }> | [number, string] };
    };
    if (body.status !== "success" || !body.data) throw new Error("unexpected Prometheus response");
    const result = body.data.result;
    if (Array.isArray(result) && typeof result[0] === "number") {
      // scalar result: [ts, valueString]
      const raw = (result as unknown as [number, string])[1];
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : null;
    }
    const vector = result as Array<{ value?: [number, string] }> | undefined;
    const first = vector?.[0];
    if (!first?.value) return null;
    const parsed = Number(first.value[1]);
    return Number.isFinite(parsed) ? parsed : null;
  }

  // ---------------------------------------------------------------------------
  // /compare
  // ---------------------------------------------------------------------------

  async compare(input: {
    metric: string;
    currentFrom: string;
    currentTo: string;
    previousFrom: string;
    previousTo: string;
  }): Promise<Record<string, unknown>> {
    const metric = input.metric;
    if (!["latency", "cost", "errors", "usage"].includes(metric)) {
      throw new MonitoringInputError("metric должен быть одним из: latency, cost, errors, usage.");
    }
    const current = parseWindow(input.currentFrom, input.currentTo);
    const previous = parseWindow(input.previousFrom, input.previousTo);

    const headline = async (win: TimeWindow): Promise<Record<string, number | null>> => {
      if (metric === "cost") {
        const c = (await this.aiCosts(win)) as { totalCostRub?: number };
        return { totalCostRub: c.totalCostRub ?? 0 };
      }
      if (metric === "errors") {
        const e = (await this.errors(win)) as { totalErrors?: number; errorShare?: number };
        return { totalErrors: e.totalErrors ?? 0, errorShare: e.errorShare ?? 0 };
      }
      if (metric === "usage") {
        const u = (await this.aiUsage(win)) as { totals?: { calls?: number; inputTokens?: number; outputTokens?: number } };
        return {
          calls: u.totals?.calls ?? 0,
          inputTokens: u.totals?.inputTokens ?? 0,
          outputTokens: u.totals?.outputTokens ?? 0,
        };
      }
      const l = (await this.latency(win)) as { aiRequests?: Array<{ avgMs: number | null; p95Ms: number | null }> };
      const agg = l.aiRequests?.[0];
      return { avgMs: agg?.avgMs ?? null, p95Ms: agg?.p95Ms ?? null };
    };

    const [cur, prev] = await Promise.all([headline(current), headline(previous)]);
    const delta: Record<string, { current: number | null; previous: number | null; changePercent: number | null }> = {};
    for (const key of Object.keys(cur)) {
      const a: number | null = cur[key] ?? null;
      const b: number | null = prev[key] ?? null;
      delta[key] = {
        current: a,
        previous: b,
        changePercent:
          a !== null && b !== null && b !== 0 ? round2(((a - b) / Math.abs(b)) * 100) : null,
      };
    }
    return {
      metric,
      currentWindow: isoWindow(current),
      previousWindow: isoWindow(previous),
      delta,
    };
  }
}

function isoWindow(win: TimeWindow): { from: string; to: string } {
  return { from: win.from.toISOString(), to: win.to.toISOString() };
}
