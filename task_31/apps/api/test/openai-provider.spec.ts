import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigService } from "../src/config/config.service";
import { OpenAiCompatibleProvider } from "../src/ai/openai-compatible.provider";
import { AiError } from "../src/ai/ai.types";

function makeConfig(overrides: Record<string, string> = {}): ConfigService {
  const service = Object.create(ConfigService.prototype) as ConfigService;
  Object.defineProperty(service, "env", {
    value: {
      AI_BASE_URL: "http://ai.local/v1",
      AI_API_KEY: "secret-key",
      AI_MODEL: "test-model",
      AI_TIMEOUT_MS: 5000,
      AI_MAX_OUTPUT_TOKENS: 1200,
      ...overrides,
    },
  });
  return service;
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

describe("OpenAiCompatibleProvider", () => {
  it("sends system+user messages with auth and returns parsed content", async () => {
    const fetchMock = vi.fn(
      async (_url: unknown, _init?: RequestInit) =>
        new Response(JSON.stringify(chatResponse('{"overview":"ok"}')), { status: 200 }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const provider = new OpenAiCompatibleProvider(makeConfig());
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
    const provider = new OpenAiCompatibleProvider(makeConfig({ AI_API_KEY: "" }));
    await expect(provider.completeAnalysis({ question: "q", payload: {} })).rejects.toMatchObject({
      code: "AI_NOT_CONFIGURED",
    });
  });

  it("maps upstream 5xx to AI_UNAVAILABLE", async () => {
    globalThis.fetch = vi.fn(async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    const provider = new OpenAiCompatibleProvider(makeConfig());
    const err = await provider.completeAnalysis({ question: "q", payload: {} }).catch((e) => e);
    expect(err).toBeInstanceOf(AiError);
    expect(err.code).toBe("AI_UNAVAILABLE");
  });

  it("maps upstream 429 to AI_UNAVAILABLE", async () => {
    globalThis.fetch = vi.fn(async () => new Response("rate", { status: 429 })) as unknown as typeof fetch;
    const provider = new OpenAiCompatibleProvider(makeConfig());
    await expect(provider.completeAnalysis({ question: "q", payload: {} })).rejects.toMatchObject({
      code: "AI_UNAVAILABLE",
    });
  });

  it("maps network failure to AI_UNAVAILABLE", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const provider = new OpenAiCompatibleProvider(makeConfig());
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

    const provider = new OpenAiCompatibleProvider(makeConfig());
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

    const provider = new OpenAiCompatibleProvider(makeConfig());
    await expect(provider.completeAnalysis({ question: "q", payload: {} })).rejects.toMatchObject({
      code: "AI_TIMEOUT",
    });
  });
});
