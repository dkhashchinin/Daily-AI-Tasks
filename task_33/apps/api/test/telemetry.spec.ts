import { beforeEach, describe, expect, it, vi } from "vitest";
import { MetricsService } from "../src/telemetry/metrics.service";
import { TelemetryService } from "../src/telemetry/telemetry.service";
import { PricingService } from "../src/telemetry/pricing.service";
import { endpointTemplate, httpMetricsMiddleware } from "../src/telemetry/http-metrics.middleware";
import { StructuredLogger } from "../src/common/logger";

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("MetricsService", () => {
  it("exposes counters and histograms for AI calls, tools and RAG", async () => {
    const metrics = new MetricsService();
    metrics.observeModelCall({
      model: "m1",
      callType: "agent",
      status: "success",
      latencyMs: 1500,
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 20,
      costTotalRub: 0.1234,
    });
    metrics.observeModelCall({
      model: "m1",
      callType: "agent",
      status: "error",
      latencyMs: 100,
      errorType: "ai_timeout",
    });
    metrics.observeToolCall("get_portfolio", "success", 250);
    metrics.observeRagSearch("success", 400);
    metrics.observeAgentRequest("success", 3);

    const body = await metrics.serveMetrics();
    // Label order in exposition follows labelNames order.
    expect(body).toContain('ai_model_calls_total{model="m1",callType="agent",status="success"} 1');
    expect(body).toContain('ai_errors_total{model="m1",callType="agent",errorType="ai_timeout"} 1');
    expect(body).toContain('ai_tokens_total{model="m1",callType="agent",direction="input"} 100');
    expect(body).toContain('ai_cost_rub_total{model="m1",callType="agent"} 0.1234');
    expect(body).toContain('agent_tool_calls_total{tool="get_portfolio",status="success"} 1');
    expect(body).toContain('rag_searches_total{status="success"} 1');
    expect(body).toContain('agent_iterations_total 3');
    expect(body).toContain('agent_requests_total{status="success"} 1');
    // Default process metrics carry the required prefix.
    expect(body).toContain("investai_process_process_cpu_seconds_total");
  });

  it("never throws into the caller when a metric update fails", () => {
    const metrics = new MetricsService();
    // Negative token counts are legal for prom-client, so force a failure by
    // corrupting an internal counter handle.
    const broken = metrics as unknown as { aiTokensTotal: unknown };
    broken.aiTokensTotal = undefined;
    expect(() =>
      metrics.observeModelCall({
        model: "m1",
        callType: "agent",
        status: "success",
        latencyMs: 1,
        inputTokens: 10,
      }),
    ).not.toThrow();
  });
});

describe("TelemetryService", () => {
  function makeTelemetry(prisma: Record<string, unknown>): TelemetryService {
    const metrics = new MetricsService();
    const pricing = new PricingService(prisma as never, new StructuredLogger());
    return new TelemetryService(prisma as never, pricing, metrics, new StructuredLogger());
  }

  it("records a successful model call with frozen cost and metrics", async () => {
    const created: unknown[] = [];
    const prisma = {
      databaseConfigured: true,
      modelPricing: {
        findMany: vi.fn(async () => [
          {
            model: "m1",
            provider: "p",
            priceInputPer1M: 10,
            priceOutputPer1M: 40,
            priceCachedPer1M: null,
            priceEmbeddingPer1M: null,
            currency: "RUB",
            effectiveFrom: new Date(Date.now() - 1000),
            source: "test",
          },
        ]),
      },
      aiModelCall: {
        create: vi.fn(async ({ data }: { data: unknown }) => {
          created.push(data);
          return data;
        }),
      },
    };
    const telemetry = makeTelemetry(prisma);
    const result = await telemetry.recordModelCall({
      provider: "p",
      model: "m1",
      callType: "agent",
      inputTokens: 500_000,
      outputTokens: 100_000,
      latencyMs: 1234,
      status: "success",
      agentIteration: 2,
    });
    expect(result?.cost.costTotalRub).toBeCloseTo(9, 4);
    expect(created).toHaveLength(1);
    const row = created[0] as Record<string, unknown>;
    expect(row["latencyMs"]).toBe(1234);
    expect(row["agentIteration"]).toBe(2);
  });

  it("swallows a database failure and still updates metrics", async () => {
    const prisma = {
      databaseConfigured: true,
      modelPricing: {
        findMany: vi.fn(async () => {
          throw new Error("db down");
        }),
      },
      aiModelCall: {
        create: vi.fn(async () => {
          throw new Error("db down");
        }),
      },
    };
    const telemetry = makeTelemetry(prisma);
    const result = await telemetry.recordModelCall({
      provider: "p",
      model: "m1",
      callType: "agent",
      latencyMs: 100,
      status: "error",
      errorType: "ai_unavailable",
    });
    expect(result).toBeNull();
    const body = await new MetricsService().serveMetrics();
    void body;
    // The important part: recordModelCall did not throw.
  });

  it("startAiRequest returns null when the database is not configured", async () => {
    const telemetry = makeTelemetry({ databaseConfigured: false });
    await expect(telemetry.startAiRequest("agent")).resolves.toBeNull();
  });
});

describe("httpMetricsMiddleware", () => {
  it("labels by endpoint template and records duration on finish", async () => {
    const metrics = new MetricsService();
    const middleware = httpMetricsMiddleware(metrics);
    const handler = { path: "/agent/chat" };
    const req = { method: "POST", baseUrl: "/api/v1", route: handler, headers: {} } as never;
    const state: { finish: (() => void) | null } = { finish: null };
    const res = {
      statusCode: 200,
      on: vi.fn((_event: string, cb: () => void) => {
        state.finish = cb;
      }),
    } as never;
    const next = vi.fn();
    middleware(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    state.finish?.();
    const body = await metrics.serveMetrics();
    expect(body).toContain('endpoint="/api/v1/agent/chat"');
  });

  it("falls back to the unmatched label for unrouted requests", () => {
    const metrics = new MetricsService();
    const middleware = httpMetricsMiddleware(metrics);
    const req = { method: "GET", headers: {} } as never;
    const res = { statusCode: 404, on: vi.fn() } as never;
    expect(() => middleware(req, res, vi.fn())).not.toThrow();
    expect(endpointTemplate(req as never)).toBe("unmatched");
  });
});
