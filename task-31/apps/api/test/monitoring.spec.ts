import { describe, expect, it, vi, beforeEach } from "vitest";
import { ExecutionContext } from "@nestjs/common";
import { MonitoringService, MonitoringInputError, parseWindow } from "../src/monitoring/monitoring.service";
import { MonitoringGuard } from "../src/monitoring/monitoring.guard";
import { ConfigService } from "../src/config/config.service";

/**
 * Aggregate tests run against fixture rows returned by a mocked
 * PrismaService.$queryRaw (the SQL itself is exercised on the real stack).
 */

type QueryFixture = { match: RegExp; rows: Array<Record<string, unknown>> };

function makePrismaDouble(fixtures: QueryFixture[]) {
  return {
    databaseConfigured: true,
    $queryRaw: vi.fn(async (query: TemplateStringsArray | string) => {
      const sql = typeof query === "string" ? query : String(query);
      const fixture = fixtures.find((f) => f.match.test(sql));
      if (!fixture) throw new Error(`no fixture for SQL: ${sql.slice(0, 120)}`);
      return fixture.rows;
    }),
  };
}

function makeConfig(): ConfigService {
  const config = Object.create(ConfigService.prototype) as ConfigService;
  Object.assign(config, {
    env: {
      AI_BASE_URL: "http://ai.local/v1",
      AI_API_KEY: "k",
      BROKER_MODE: "mock",
      T_INVEST_TOKEN: "",
      MONITORING_PROM_URL: "http://prometheus:9090",
      AI_TEST_FAILURE_MODE: "off",
    },
  });
  return config;
}

const BASE_FIXTURES: QueryFixture[] = [
  {
    match: /SUM\("inputTokens"\)/,
    rows: [
      {
        model: "m1",
        callType: "agent",
        calls: 3,
        inputTokens: 300n,
        outputTokens: 150n,
        cachedTokens: 30n,
        successCalls: 2,
        errorCalls: 1,
      },
      {
        model: "m2",
        callType: "analysis",
        calls: 1,
        inputTokens: 100n,
        outputTokens: 50n,
        cachedTokens: 0n,
        successCalls: 1,
        errorCalls: 0,
      },
    ],
  },
  {
    match: /date_trunc\('day', "createdAt"\)/,
    rows: [
      { day: "2026-12-18", cost: 1.5, calls: 2 },
      { day: "2026-12-19", cost: 2.5, calls: 2 },
    ],
  },
  {
    match: /COALESCE\(SUM\("costTotalRub"\), 0\)::float8 AS "totalCostRub"/,
    rows: [{ totalCostRub: 4.0, unknownCalls: 1, successCalls: 4, requests: 2 }],
  },
  {
    match: /ORDER BY "totalCostRub" DESC\s+LIMIT 1/,
    rows: [
      {
        id: "req-1",
        callType: "agent",
        source: "web",
        totalCostRub: 2.2,
        totalLatencyMs: 3200,
        createdAt: new Date("2026-12-19T10:00:00Z"),
        modelCallCount: 3,
        toolCallCount: 2,
      },
    ],
  },
  {
    match: /GROUP BY model\s+ORDER BY cost DESC/,
    rows: [
      { model: "m1", cost: 3.0 },
      { model: "m2", cost: 1.0 },
    ],
  },
  {
    match: /percentile_cont\(0\.5\) WITHIN GROUP \(ORDER BY "latencyMs"\)/,
    rows: [{ callType: "agent", calls: 4, avg: 1000.4, p50: 900.6, p95: 2100.5, p99: 2500.5 }],
  },
  {
    match: /percentile_cont\(0\.5\) WITHIN GROUP \(ORDER BY "totalLatencyMs"\)/,
    rows: [{ callType: "agent", requests: 2, avg: 3000, p50: 3000, p95: 3200, p99: 3200 }],
  },
  {
    match: /COALESCE\("errorType", 'unknown'\)/,
    rows: [
      { errorType: "AI_TIMEOUT", callType: "agent", errors: 3 },
      { errorType: "unknown", callType: "analysis", errors: 1 },
    ],
  },
  {
    match: /CASE WHEN status = 'error' THEN 1 ELSE 0 END\), 0\)::int AS errors/,
    rows: [{ errors: 4, calls: 20 }],
  },
  {
    match: /FROM "ToolCallLog"/,
    rows: [
      { toolName: "get_portfolio", calls: 10, errors: 2, avg: 120.5, max: 400, p95: 300.5 },
    ],
  },
  {
    match: /FROM "PendingAction"/,
    rows: [
      { status: "executed", count: 5 },
      { status: "pending", count: 1 },
      { status: "cancelled", count: 2 },
      { status: "expired", count: 1 },
    ],
  },
];

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("parseWindow", () => {
  it("defaults to the last 24 hours and validates order", () => {
    const win = parseWindow();
    expect(win.to.getTime() - win.from.getTime()).toBe(24 * 3600 * 1000);
    expect(() => parseWindow("2026-12-19T10:00:00Z", "2026-12-19T09:00:00Z")).toThrow(MonitoringInputError);
    expect(() => parseWindow("not-a-date")).toThrow(MonitoringInputError);
  });
});

describe("MonitoringService.aiUsage", () => {
  it("aggregates tokens and calls by model", async () => {
    const prisma = makePrismaDouble(BASE_FIXTURES);
    const service = new MonitoringService(prisma as never, makeConfig());
    const out = (await service.aiUsage(parseWindow("2026-12-19T00:00:00Z", "2026-12-19T12:00:00Z"))) as {
      totals: { calls: number; inputTokens: number };
      byModel: Array<{ model: string; calls: number }>;
    };
    expect(out.totals.calls).toBe(4);
    expect(out.totals.inputTokens).toBe(400);
    expect(out.totals.outputTokens).toBe(200);
    expect(out.totals.cachedTokens).toBe(30);
    expect(out.byModel).toHaveLength(2);
    expect(out.byModel[0]?.model).toBe("m1");
  });
});

describe("MonitoringService.aiCosts", () => {
  it("computes totals, unknown share, averages and the most expensive request", async () => {
    const prisma = makePrismaDouble(BASE_FIXTURES);
    const service = new MonitoringService(prisma as never, makeConfig());
    const out = (await service.aiCosts(parseWindow())) as {
      totalCostRub: number;
      unknownShare: number;
      avgCostPerRequestRub: number | null;
      extrapolatedCostPer100RequestsRub: number;
      mostExpensiveRequest: { id: string; totalCostRub: number | null } | null;
      byDay: Array<{ day: string; costRub: number }>;
    };
    expect(out.totalCostRub).toBe(4);
    expect(out.unknownShare).toBe(0.25);
    expect(out.avgCostPerRequestRub).toBe(2);
    expect(out.extrapolatedCostPer100RequestsRub).toBe(200);
    expect(out.mostExpensiveRequest?.id).toBe("req-1");
    expect(out.byDay).toHaveLength(2);
  });
});

describe("MonitoringService.latency", () => {
  it("returns rounded percentiles for model calls and ai requests", async () => {
    const prisma = makePrismaDouble(BASE_FIXTURES);
    const service = new MonitoringService(prisma as never, makeConfig());
    const out = (await service.latency(parseWindow())) as {
      modelCalls: Array<{ callType: string; avgMs: number; p95Ms: number }>;
      aiRequests: Array<{ requests: number; p99Ms: number }>;
    };
    expect(out.modelCalls[0]?.avgMs).toBe(1000);
    expect(out.modelCalls[0]?.p95Ms).toBe(2101);
    expect(out.aiRequests[0]?.p99Ms).toBe(3200);
  });
});

describe("MonitoringService.errors", () => {
  it("computes share and groups by errorType/callType", async () => {
    const prisma = makePrismaDouble(BASE_FIXTURES);
    const service = new MonitoringService(prisma as never, makeConfig());
    const out = (await service.errors(parseWindow())) as {
      totalCalls: number;
      totalErrors: number;
      errorShare: number;
      byErrorTypeAndCallType: Array<{ errorType: string; share: number }>;
    };
    expect(out.totalErrors).toBe(4);
    expect(out.errorShare).toBe(0.2);
    expect(out.byErrorTypeAndCallType[0]?.errorType).toBe("AI_TIMEOUT");
  });
});

describe("MonitoringService.tools", () => {
  it("maps PendingAction statuses and returns tool stats", async () => {
    const prisma = makePrismaDouble(BASE_FIXTURES);
    const service = new MonitoringService(prisma as never, makeConfig());
    const out = (await service.tools(parseWindow())) as {
      tools: Array<{ tool: string; calls: number; errorShare: number }>;
      confirmations: Record<string, number>;
    };
    expect(out.tools[0]?.tool).toBe("get_portfolio");
    expect(out.tools[0]?.errorShare).toBe(0.2);
    expect(out.confirmations.confirmed).toBe(5);
    expect(out.confirmations.pending).toBe(1);
    expect(out.confirmations.cancelled).toBe(2);
    expect(out.confirmations.expired).toBe(1);
  });
});

describe("MonitoringService.topRequests", () => {
  it("clamps limit and passes sort through", async () => {
    const prisma = makePrismaDouble([
      {
        match: /FROM "AiRequest"/,
        rows: [
          {
            id: "r1",
            createdAt: new Date("2026-12-19T10:00:00Z"),
            callType: "agent",
            source: "web",
            status: "success",
            totalCostRub: 1.5,
            totalLatencyMs: 1000,
            modelCallCount: 2,
            toolCallCount: 1,
            errorType: null,
          },
        ],
      },
    ]);
    const service = new MonitoringService(prisma as never, makeConfig());
    const out = (await service.topRequests(parseWindow(), "cost", 500)) as {
      limit: number;
      requests: Array<{ id: string; totalCostRub: number | null }>;
    };
    expect(out.limit).toBe(50);
    expect(out.requests[0]?.id).toBe("r1");
    expect(out.requests[0]?.totalCostRub).toBe(1.5);
  });
});

describe("MonitoringService.requestTrace", () => {
  it("joins model calls, tools and RAG into a time-sorted trace", async () => {
    const prisma = makePrismaDouble([
      {
        match: /FROM "AiRequest"\s+WHERE id = /,
        rows: [
          {
            id: "ai-1",
            httpRequestId: "http-1",
            createdAt: new Date("2026-12-19T10:00:00Z"),
            callType: "agent",
            source: "web",
            status: "success",
            totalCostRub: 1.5,
            totalLatencyMs: 2500,
            modelCallCount: 2,
            toolCallCount: 1,
            errorType: null,
          },
        ],
      },
      {
        match: /FROM "AiModelCall"/,
        rows: [
          {
            id: "mc1",
            createdAt: new Date("2026-12-19T10:00:00.100Z"),
            provider: "openai-compatible",
            model: "m1",
            callType: "agent",
            inputTokens: 100n,
            outputTokens: 50n,
            cachedTokens: 0n,
            costTotalRub: 0.5,
            costStatus: "calculated",
            latencyMs: 800,
            status: "success",
            errorType: null,
            attempt: 1,
            agentIteration: 0,
          },
        ],
      },
      {
        match: /FROM "ToolCallLog"/,
        rows: [
          {
            id: "tc1",
            createdAt: new Date("2026-12-19T10:00:01.000Z"),
            toolName: "get_portfolio",
            ok: true,
            durationMs: 120,
            error: null,
            errorType: null,
            requestId: "http-1",
          },
        ],
      },
      {
        match: /FROM "RagSearchLog"/,
        rows: [
          {
            id: "rs1",
            createdAt: new Date("2026-12-19T10:00:00.500Z"),
            durationMs: 300,
            embeddingLatencyMs: 200,
            chunksReturned: 5,
            contextChars: 4200,
            status: "success",
          },
        ],
      },
    ]);
    const service = new MonitoringService(prisma as never, makeConfig());
    const out = (await service.requestTrace("http-1")) as {
      requestId: string;
      steps: Array<{ kind: string; at: string }>;
    };
    expect(out.requestId).toBe("http-1");
    expect(out.steps.map((s) => s.kind)).toEqual(["model_call", "rag_search", "tool_call"]);
  });

  it("throws MonitoringInputError for an empty requestId", async () => {
    const prisma = makePrismaDouble([]);
    const service = new MonitoringService(prisma as never, makeConfig());
    await expect(service.requestTrace("")).rejects.toThrow();
  });
});

describe("MonitoringService.compare", () => {
  it("rejects unknown metrics and computes delta percent", async () => {
    const prisma = makePrismaDouble(BASE_FIXTURES);
    const service = new MonitoringService(prisma as never, makeConfig());
    await expect(
      service.compare({ metric: "bogus", currentFrom: "", currentTo: "", previousFrom: "", previousTo: "" }),
    ).rejects.toThrow(MonitoringInputError);

    const out = (await service.compare({
      metric: "cost",
      currentFrom: "2026-12-19T00:00:00Z",
      currentTo: "2026-12-19T12:00:00Z",
      previousFrom: "2026-12-18T00:00:00Z",
      previousTo: "2026-12-18T12:00:00Z",
    })) as { delta: { totalCostRub: { current: number; previous: number; changePercent: number } } };
    expect(out.delta.totalCostRub.current).toBe(4);
    expect(out.delta.totalCostRub.changePercent).toBe(0);
  });
});

describe("MonitoringService.server", () => {
  it("reports Prometheus unavailability honestly", async () => {
    const prisma = makePrismaDouble([]);
    const config = makeConfig();
    config.env.MONITORING_PROM_URL = "http://127.0.0.1:1";
    const service = new MonitoringService(prisma as never, config);
    const out = (await service.server()) as { available: boolean; cpuPercent: unknown };
    expect(out.available).toBe(false);
    expect(out.cpuPercent).toBeNull();
  });
});

describe("MonitoringGuard", () => {
  function fakeContext(header?: string): ExecutionContext {
    return {
      switchToHttp: () => ({
        getRequest: () => ({ headers: header ? { "x-monitoring-secret": header } : {} }),
      }),
    } as unknown as ExecutionContext;
  }

  it("disables the API when the secret is not configured", () => {
    const config = Object.create(ConfigService.prototype) as ConfigService;
    config.env = { MONITORING_API_SECRET: "" } as ConfigService["env"];
    const guard = new MonitoringGuard(config);
    expect(() => guard.canActivate(fakeContext("anything"))).toThrow();
  });

  it("rejects a wrong secret and accepts the right one", () => {
    const config = Object.create(ConfigService.prototype) as ConfigService;
    config.env = { MONITORING_API_SECRET: "s3cret" } as ConfigService["env"];
    const guard = new MonitoringGuard(config);
    expect(() => guard.canActivate(fakeContext("wrong"))).toThrow();
    expect(guard.canActivate(fakeContext("s3cret"))).toBe(true);
    expect(() => guard.canActivate(fakeContext(undefined))).toThrow();
  });
});
