import { describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError } from "../src";

const healthBody = {
  status: "ok",
  service: "investai-api",
  version: "0.1.0",
  dataMode: "mock",
  uptimeSeconds: 1,
  timestamp: "2026-01-01T00:00:00.000Z",
};

const portfolioBody = {
  portfolio: {
    id: "demo",
    name: "Demo",
    currency: "RUB",
    isDemo: true,
    positions: [],
  },
  summary: {
    totalValue: { amountMinor: 0, currency: "RUB" },
    investedValue: { amountMinor: 0, currency: "RUB" },
    profitOrLoss: { amountMinor: 0, currency: "RUB" },
    profitOrLossPercent: 0,
    positionsCount: 0,
    largestPositionWeightPercent: 0,
    top3PositionsWeightPercent: 0,
    assetAllocation: [],
    sectorAllocation: [],
    positions: [],
  },
  dataMode: "mock",
  generatedAt: "2026-01-01T00:00:00.000Z",
};

const analysisBody = {
  requestId: "req-1",
  generatedAt: "2026-01-01T00:00:00.000Z",
  dataMode: "mock",
  model: "test-model",
  latencyMs: 10,
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  analysis: {
    overview: "Портфель умеренно диверсифицирован.",
    strengths: ["Есть облигации"],
    risks: ["Концентрация"],
    concentration: ["SBER 40%"],
    attention: ["Следить за валютой"],
    limitations: ["Не ИИР"],
  },
};

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ApiClient", () => {
  it("sends GET to baseUrl + path and validates the response", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, healthBody));
    const client = new ApiClient({ baseUrl: "http://test.local", fetchImpl });
    const result = await client.getHealth();
    expect(result.status).toBe("ok");
    expect(fetchImpl).toHaveBeenCalledWith("http://test.local/api/v1/health", expect.anything());
  });

  it("strips trailing slashes from baseUrl", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, healthBody));
    const client = new ApiClient({ baseUrl: "http://test.local///", fetchImpl });
    await client.getHealth();
    expect(fetchImpl.mock.calls[0][0]).toBe("http://test.local/api/v1/health");
  });

  it("rejects an empty baseUrl", () => {
    expect(() => new ApiClient({ baseUrl: "  ", fetchImpl: vi.fn() })).toThrow(/baseUrl/);
  });

  it("getPortfolio validates the contract", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, portfolioBody));
    const client = new ApiClient({ baseUrl: "http://t.local", fetchImpl });
    const result = await client.getPortfolio();
    expect(result.portfolio.isDemo).toBe(true);
  });

  it("analyzePortfolio posts a JSON body and returns the analysis", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, analysisBody));
    const client = new ApiClient({ baseUrl: "http://t.local", fetchImpl });
    const result = await client.analyzePortfolio({ question: "Проанализируй портфель детально" });
    expect(result.analysis.overview).toContain("диверсифицирован");
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toContain("/api/v1/ai/portfolio-analysis");    expect((init as RequestInit).method).toBe("POST");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      question: "Проанализируй портфель детально",
    });
  });

  it("wraps HTTP errors into ApiError with body", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(503, { statusCode: 503, error: "AI_UNAVAILABLE", message: "AI недоступен" }),
    );
    const client = new ApiClient({ baseUrl: "http://t.local", fetchImpl });
    const err = await client.analyzePortfolio().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.kind).toBe("http");
    expect(err.status).toBe(503);
    expect(err.body.error).toBe("AI_UNAVAILABLE");
  });

  it("wraps network failures", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const client = new ApiClient({ baseUrl: "http://t.local", fetchImpl });
    const err = await client.getPortfolio().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.kind).toBe("network");
  });

  it("wraps timeouts", async () => {
    const fetchImpl = vi.fn(async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });
    const client = new ApiClient({ baseUrl: "http://t.local", fetchImpl });
    const err = await client.getPortfolio().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.kind).toBe("timeout");
  });

  it("throws parse error on contract mismatch", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { unexpected: true }));
    const client = new ApiClient({ baseUrl: "http://t.local", fetchImpl });
    const err = await client.getPortfolio().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.kind).toBe("parse");
  });

  it("rejects an invalid request payload locally", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, analysisBody));
    const client = new ApiClient({ baseUrl: "http://t.local", fetchImpl });
    await expect(client.analyzePortfolio({ question: "hi" })).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
