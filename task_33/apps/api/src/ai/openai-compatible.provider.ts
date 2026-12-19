import { Injectable } from "@nestjs/common";
import { ConfigService } from "../config/config.service";
import { AiError, type AiAnalysisInput, type AiCompletion, type AiProvider } from "./ai.types";
import { PORTFOLIO_ANALYST_SYSTEM_PROMPT } from "./prompts";
import type { AiUsage } from "@investai/contracts";

interface ChatCompletionWireResponse {
  model?: string;
  choices?: Array<{ message?: { content?: string | null } }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

interface RequestBody {
  model: string;
  messages: Array<{ role: "system" | "user"; content: string }>;
  temperature: number;
  max_tokens: number;
  response_format?: { type: "json_object" };
}

@Injectable()
export class OpenAiCompatibleProvider implements AiProvider {
  constructor(private readonly config: ConfigService) {}

  get model(): string {
    return this.config.env.AI_MODEL;
  }

  async completeAnalysis(input: AiAnalysisInput): Promise<AiCompletion> {
    const { AI_BASE_URL, AI_API_KEY, AI_MODEL, AI_MAX_OUTPUT_TOKENS } = this.config.env;
    if (!AI_BASE_URL || !AI_API_KEY || !AI_MODEL) {
      throw new AiError("AI_NOT_CONFIGURED", "AI provider is not configured");
    }
    // Test failure mode (task 3, section 7): fail the analysis model instantly.
    if (this.config.env.AI_TEST_FAILURE_MODE === "provider_unavailable") {
      throw new AiError(
        "AI_PROVIDER_UNAVAILABLE",
        "AI_PROVIDER_UNAVAILABLE: тестовый режим AI_TEST_FAILURE_MODE=provider_unavailable",
      );
    }

    const base = AI_BASE_URL.replace(/\/+$/, "");
    const userContent = [
      "Запрос пользователя:",
      input.question,
      "",
      "Данные портфеля (рассчитаны backend'ом):",
      JSON.stringify(input.payload, null, 2),
    ].join("\n");

    const messages: RequestBody["messages"] = [
      { role: "system", content: PORTFOLIO_ANALYST_SYSTEM_PROMPT },
      { role: "user", content: userContent },
    ];

    const startedAt = Date.now();
    let attempts = 0;
    let response = await this.sendChat(base, AI_API_KEY, {
      model: AI_MODEL,
      messages,
      temperature: 0.2,
      max_tokens: AI_MAX_OUTPUT_TOKENS,
      response_format: { type: "json_object" },
    });
    attempts++;

    // Some OpenAI-compatible providers reject response_format; retry once without it.
    if (response.status === 400 && !response.retriedWithoutJsonMode) {
      response = await this.sendChat(base, AI_API_KEY, {
        model: AI_MODEL,
        messages,
        temperature: 0.2,
        max_tokens: AI_MAX_OUTPUT_TOKENS,
      });
      attempts++;
    }

    const latencyMs = Date.now() - startedAt;

    if (!response.body) {
      throw new AiError("AI_UNAVAILABLE", `AI provider returned HTTP ${response.status}`);
    }

    if (response.status === 429) {
      throw new AiError("AI_UNAVAILABLE", "AI provider rate limit reached");
    }
    if (response.status >= 400) {
      throw new AiError("AI_UNAVAILABLE", `AI provider returned HTTP ${response.status}`);
    }

    const parsed = response.body as ChatCompletionWireResponse;
    const content = parsed.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.length === 0) {
      throw new AiError("AI_INVALID_RESPONSE", "AI provider returned empty content");
    }

    const usage: AiUsage = parsed.usage
      ? {
          ...(typeof parsed.usage.prompt_tokens === "number"
            ? { promptTokens: parsed.usage.prompt_tokens }
            : {}),
          ...(typeof parsed.usage.completion_tokens === "number"
            ? { completionTokens: parsed.usage.completion_tokens }
            : {}),
          ...(typeof parsed.usage.total_tokens === "number"
            ? { totalTokens: parsed.usage.total_tokens }
            : {}),
          ...(typeof parsed.usage.prompt_tokens_details?.cached_tokens === "number"
            ? { cachedTokens: parsed.usage.prompt_tokens_details.cached_tokens }
            : {}),
        }
      : null;

    return {
      content,
      model: typeof parsed.model === "string" && parsed.model ? parsed.model : AI_MODEL,
      usage,
      latencyMs,
      attempts,
    };
  }

  private async sendChat(
    base: string,
    apiKey: string,
    body: RequestBody,
  ): Promise<{ status: number; body?: ChatCompletionWireResponse; retriedWithoutJsonMode?: boolean }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.env.AI_TIMEOUT_MS);
    try {
      const res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: ChatCompletionWireResponse | undefined;
      try {
        parsed = text ? (JSON.parse(text) as ChatCompletionWireResponse) : undefined;
      } catch {
        parsed = undefined;
      }
      return {
        status: res.status,
        body: parsed,
        retriedWithoutJsonMode: body.response_format === undefined,
      };
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new AiError("AI_TIMEOUT", "AI request timed out");
      }
      throw new AiError("AI_UNAVAILABLE", "AI provider is unreachable", err);
    } finally {
      clearTimeout(timeout);
    }
  }
}
