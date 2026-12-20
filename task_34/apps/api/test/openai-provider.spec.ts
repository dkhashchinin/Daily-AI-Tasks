import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigService } from "../src/config/config.service";
import { StructuredLogger } from "../src/common/logger";
import { OpenAiCompatibleProvider } from "../src/ai/openai-compatible.provider";
import { GatewayChatClient } from "../src/gateway/gateway-chat.client";
import { MetricsService } from "../src/telemetry/metrics.service";
import { AiError } from "../src/ai/ai.types";

/**
 * Task 4: analysis calls go through the AI Gateway, so this spec exercises
 * the provider together with a real GatewayChatClient (queue/breaker/budget/
 * retry) against a mocked fetch. Keeps the task-1 provider contract intact.
 */

function makeConfig(overrides: Record<string, unknown> = {}): ConfigService {
  const service = Object.create(ConfigService.prototype) as ConfigService;
  Object.defineProperty(service, "env", {
    value: {
      AI_BASE_URL: "http://ai.local/v1",
      AI_API_KEY: "secret-key",
      AI_MODEL: "test-model",
      AI_TIMEOUT_MS: 5000,
      AI_COMPLEX_TIMEOUT_MS: 5000,
      AI_MAX_OUTPUT_TOKENS: 1200,
      AI_MAX_RETRIES: 0,
      AI_MAX_CONCURRENT_CALLS: 2,
      AI_MAX_QUEUE_SIZE: 5,
      AI_QUEUE_WAIT_TIMEOUT_MS: 5_000,
      AI_BREAKER_FAILURE_THRESHOLD: 5,
      AI_BREAKER_OPEN_MS: 30_000,
      AI_BREAKER_HALF_OPEN_PROBES: 1,
      AI_FALLBACK_MODEL: "",
      AI_TEST_FAILURE_MODE: "off",
      AI_BUDGET_UNKNOWN_CALL_COST_RUB: 0.5,
      ...overrides,
    },
  });
  return service;
}

function makeGateway(config: ConfigService): GatewayChatClient {
  const budget = {
    enabled: false,
    reserve: vi.fn(async () => ({ ok: true })),
    settle: vi.fn(async () => undefined),
    estimateMaxCostRub: () => 0.5,
  };
  const pricing = { findTariff: vi.fn(async () => null), computeCost: vi.fn(async () => ({ costTotalRub: null, costStatus: "unknown", costInputRub: null, costOutputRub: null })) };
  const telemetry = { recordModelCall: vi.fn(async () => null) };
  return new GatewayChatClient(
    config,
    budget as never,
    pricing as never,
    new MetricsService(),
    telemetry as never,
    new StructuredLogger(),
  );
}

function makeProvider(config?: ConfigService): OpenAiCompatibleProvider {
  const cfg = config ?? makeConfig();
  return new OpenAiCompatibleProvider(cfg, makeGateway(cfg));
}

function chatResponse(content: string, model = "test-model") {
  return {
    model,
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 },
  };
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("OpenAiCompatibleProvider (via AI Gateway)", () => {
  it("sends system+user messages with auth and returns parsed content", async () => {
    const fetchMock = vi.fn(
      async (_url: unknown, _init?: RequestInit) =>
        new Response(JSON.stringify(chatResponse('{"overview":"ok"}')), { status: 200 }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = makeProvider();
    const completion = await provider.completeAnalysis({
      question: "проанализируй портфель",
      payload: { summary: { totalValue: 1 } },
    });

    expect(completion.content).toBe('{"overview":"ok"}');
    expect(completion.model).toBe("test-model");
    expect(completion.usage).toEqual({ promptTokens: 120, completionTokens: 80, totalTokens: 200 });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("http://ai.local/v1/chat/completions");
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer secret-key" });
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.model).toBe("test-model");
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[1].content).toContain("проанализируй портфель");
  });

  it("throws AI_NOT_CONFIGURED without credentials", async () => {
    const provider = makeProvider(makeConfig({ AI_API_KEY: "" }));
    await expect(provider.completeAnalysis({ question: "q", payload: {} })).rejects.toMatchObject({
      code: "AI_NOT_CONFIGURED",
    });
  });

  it("maps upstream 5xx to AI_UNAVAILABLE", async () => {
    globalThis.fetch = vi.fn(async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    const provider = makeProvider();
    const err = await provider.completeAnalysis({ question: "q", payload: {} }).catch((e) => e);
    expect(err).toBeInstanceOf(AiError);
    expect(err.code).toBe("AI_UNAVAILABLE");
  });

  it("maps upstream 429 to AI_UNAVAILABLE", async () => {
    globalThis.fetch = vi.fn(async () => new Response("rate", { status: 429 })) as unknown as typeof fetch;
    const provider = makeProvider();
    await expect(provider.completeAnalysis({ question: "q", payload: {} })).rejects.toMatchObject({
      code: "AI_UNAVAILABLE",
    });
  });

  it("maps network failure to AI_UNAVAILABLE", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const provider = makeProvider();
    await expect(provider.completeAnalysis({ question: "q", payload: {} })).rejects.toMatchObject({
      code: "AI_UNAVAILABLE",
    });
  });

  it("retries once without response_format when provider rejects it with 400", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("response_format unsupported", { status: 400 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(chatResponse('{"overview":"ok"}')), { status: 200 }),
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = makeProvider();
    const completion = await provider.completeAnalysis({ question: "q", payload: {} });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit | undefined)?.body as string);
    expect(secondBody.response_format).toBeUndefined();
    expect(completion.content).toBe('{"overview":"ok"}');
  });

  it("maps abort during fetch to AI_TIMEOUT", async () => {
    globalThis.fetch = vi.fn(async (_url, init) => {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      // surface the abort the way undici does when the signal fires
      void init;
      throw err;
    }) as unknown as typeof fetch;

    const provider = makeProvider();
    await expect(provider.completeAnalysis({ question: "q", payload: {} })).rejects.toMatchObject({
      code: "AI_TIMEOUT",
    });
  });

  it("keeps the conservative budget reserve on a timeout (unknown outcome)", async () => {
    const fetchMock = vi.fn(async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    }) as unknown as typeof fetch;
    globalThis.fetch = fetchMock;

    const cfg = makeConfig();
    const budget = {
      enabled: true,
      reserve: vi.fn(async () => ({ ok: true })),
      settle: vi.fn(async () => undefined),
      estimateMaxCostRub: () => 0.5,
    };
    const pricing = { findTariff: vi.fn(async () => null), computeCost: vi.fn(async () => ({ costTotalRub: null, costStatus: "unknown", costInputRub: null, costOutputRub: null })) };
    const telemetry = { recordModelCall: vi.fn(async () => null) };
    const gateway = new GatewayChatClient(
      cfg,
      budget as never,
      pricing as never,
      new MetricsService(),
      telemetry as never,
      new StructuredLogger(),
    );
    const provider = new OpenAiCompatibleProvider(cfg, gateway);

    await expect(provider.completeAnalysis({ question: "q", payload: {} })).rejects.toMatchObject({
      code: "AI_TIMEOUT",
    });
    // The timeout kept the estimate as spent instead of assuming zero cost.
    expect(budget.settle).toHaveBeenCalledWith(0.5, 0.5, true);
  });
});
