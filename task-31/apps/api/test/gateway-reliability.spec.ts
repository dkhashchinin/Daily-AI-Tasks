import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigService } from "../src/config/config.service";
import { GatewayChatClient, GatewayError } from "../src/gateway/gateway-chat.client";
import type { GatewayChatRequest } from "../src/gateway/gateway-chat.client";

interface FetchPlan {
  responses: Array<{ ok: boolean; status: number; body?: string; headers?: Record<string, string> }>;
  hangForever?: boolean;
}

function makeConfig(overrides: Record<string, unknown> = {}): ConfigService {
  const service = Object.create(ConfigService.prototype) as ConfigService;
  Object.defineProperty(service, "env", {
    value: {
      AI_BASE_URL: "http://ai.test/v1",
      AI_API_KEY: "test-key",
      AI_MAX_RETRIES: 1,
      AI_FALLBACK_MODEL: "fallback-model",
      AI_MAX_CONCURRENT_CALLS: 4,
      AI_MAX_QUEUE_SIZE: 4,
      AI_QUEUE_WAIT_TIMEOUT_MS: 5_000,
      AI_BREAKER_FAILURE_THRESHOLD: 10,
      AI_BREAKER_OPEN_MS: 60_000,
      AI_BREAKER_HALF_OPEN_PROBES: 1,
      AI_TEST_FAILURE_MODE: undefined,
      ...overrides,
    },
  });
  return service;
}

function makeStubs() {
  const settle = vi.fn(async () => undefined);
  const budget = {
    estimateMaxCostRub: vi.fn(() => 0.01),
    reserve: vi.fn(async () => ({ ok: true })),
    settle,
  };
  const pricing = {
    findTariff: vi.fn(async () => ({ priceInputPer1M: 100, priceOutputPer1M: 200 })),
    computeCost: vi.fn(async () => ({ costTotalRub: 0.02, costStatus: "calculated" })),
  };
  const metrics = {
    setQueueGauges: vi.fn(),
    setBreakerState: vi.fn(),
    observeFallback: vi.fn(),
    observeQueueWait: vi.fn(),
    observeRetry: vi.fn(),
    observeTimeout: vi.fn(),
    observeBudgetRejection: vi.fn(),
  };
  const telemetry = { recordModelCall: vi.fn(async () => undefined) };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { settle, budget, pricing, metrics, telemetry, logger };
}

function makeClient(config: ConfigService, stubs = makeStubs()) {
  const client = new GatewayChatClient(
    config,
    stubs.budget as never,
    stubs.pricing as never,
    stubs.metrics as never,
    stubs.telemetry as never,
    stubs.logger as never,
  );
  return { client, ...stubs };
}

function makeRequest(overrides: Partial<GatewayChatRequest> = {}): GatewayChatRequest {
  return {
    model: "primary-model",
    messages: [{ role: "user", content: "test" }],
    callType: "agent",
    maxTokens: 100,
    timeoutMs: 1_000,
    ...overrides,
  };
}

const SUCCESS_BODY = JSON.stringify({
  choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});

function stubFetch(plan: FetchPlan): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn();
  let callIndex = 0;
  fetchMock.mockImplementation(async () => {
    if (plan.hangForever) return new Promise(() => undefined);
    const res = plan.responses[Math.min(callIndex, plan.responses.length - 1)]!;
    callIndex++;
    return {
      ok: res.ok,
      status: res.status,
      text: async () => res.body ?? "",
      headers: { get: (name: string) => res.headers?.[name.toLowerCase()] ?? null },
    };
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("GatewayChatClient reliability", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("executes a successful call and settles the actual cost from usage", async () => {
    const fetchMock = stubFetch({ responses: [{ ok: true, status: 200, body: SUCCESS_BODY }] });
    const { client, settle } = makeClient(makeConfig());
    const result = await client.chat(makeRequest());
    expect(result.content).toBe("ok");
    expect(result.attempts).toBe(1);
    expect(result.fallbackUsed).toBe(false);
    expect(result.usage?.totalTokens).toBe(15);
    expect(result.model).toBe("primary-model");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith(0.01, 0.02, false);
  });

  it("retries a transient 503 and succeeds on the second attempt", async () => {
    const fetchMock = stubFetch({
      responses: [
        { ok: false, status: 503, body: "overloaded" },
        { ok: true, status: 200, body: SUCCESS_BODY },
      ],
    });
    const { client, metrics } = makeClient(makeConfig({ AI_MAX_RETRIES: 2 }));
    const result = await client.chat(makeRequest());
    expect(result.attempts).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(metrics.observeRetry).toHaveBeenCalled();
  });

  it("fails over to the fallback model when the primary keeps failing", async () => {
    const fetchMock = stubFetch({
      responses: [
        { ok: false, status: 500, body: "boom" },
        { ok: false, status: 500, body: "boom" },
        { ok: true, status: 200, body: SUCCESS_BODY },
      ],
    });
    const { client, metrics } = makeClient(makeConfig({ AI_MAX_RETRIES: 1 }));
    const result = await client.chat(makeRequest());
    expect(result.fallbackUsed).toBe(true);
    expect(result.model).toBe("fallback-model");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(call[1].body as string));
    expect(bodies[0].model).toBe("primary-model");
    expect(bodies[2].model).toBe("fallback-model");
    expect(metrics.observeFallback).toHaveBeenCalledWith("primary-model", "agent");
  });

  it("opens the circuit breaker after consecutive provider failures", async () => {
    stubFetch({
      responses: [{ ok: false, status: 503, body: "down" }],
    });
    const { client } = makeClient(
      makeConfig({ AI_MAX_RETRIES: 0, AI_FALLBACK_MODEL: null, AI_BREAKER_FAILURE_THRESHOLD: 2 }),
    );
    await expect(client.chat(makeRequest())).rejects.toMatchObject({ code: "AI_UNAVAILABLE" });
    await expect(client.chat(makeRequest())).rejects.toMatchObject({ code: "AI_UNAVAILABLE" });
    expect(client.breakerFor("primary-model").currentState).toBe("open");
    // Third call is rejected by the breaker without touching the provider.
    const err = await client.chat(makeRequest()).catch((e) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.code).toBe("AI_BREAKER_OPEN");
    expect(err.httpStatus).toBe(503);
    expect(err.retryAfterMs).toBeGreaterThan(0);
  });

  it("rejects with AI_QUEUE_OVERFLOW when the bounded queue is full", async () => {
    stubFetch({ responses: [{ ok: true, status: 200, body: SUCCESS_BODY }] });
    const { client } = makeClient(makeConfig({ AI_MAX_CONCURRENT_CALLS: 1, AI_MAX_QUEUE_SIZE: 0 }));
    // chat() acquires the only queue slot synchronously, so the second call
    // overflows the zero-slot queue immediately.
    const first = client.chat(makeRequest());
    const second = client.chat(makeRequest());
    await expect(second).rejects.toMatchObject({
      code: "AI_QUEUE_OVERFLOW",
      httpStatus: 503,
    });
    await expect(first).resolves.toMatchObject({ content: "ok" });
  });
});
