import { Injectable } from "@nestjs/common";
import { ConfigService } from "../config/config.service";
import { AiError, type AiAnalysisInput, type AiCompletion, type AiProvider } from "./ai.types";
import { PORTFOLIO_ANALYST_SYSTEM_PROMPT } from "./prompts";
import { GatewayChatClient, GatewayError, type GatewayChatMessage } from "../gateway/gateway-chat.client";
import type { AiUsage } from "@investai/contracts";

/**
 * Analysis provider (task 1 endpoint). Task 4: raw HTTP is delegated to the
 * AI Gateway (queue, breaker, budget reserve, retry, fallback); the model is
 * chosen by the router (standard vs economy) and passed in via the input.
 */
@Injectable()
export class OpenAiCompatibleProvider implements AiProvider {
  constructor(
    private readonly config: ConfigService,
    private readonly gateway: GatewayChatClient,
  ) {}

  get model(): string {
    return this.config.env.AI_MODEL;
  }

  async completeAnalysis(input: AiAnalysisInput): Promise<AiCompletion> {
    const { AI_MODEL, AI_MAX_OUTPUT_TOKENS } = this.config.env;
    const model = input.modelOverride || AI_MODEL;
    if (!this.config.env.AI_BASE_URL || !this.config.env.AI_API_KEY || !model) {
      throw new AiError("AI_NOT_CONFIGURED", "AI provider is not configured");
    }
    // Test failure mode (task 3, section 7): fail the analysis model instantly.
    if (this.config.env.AI_TEST_FAILURE_MODE === "provider_unavailable") {
      throw new AiError(
        "AI_PROVIDER_UNAVAILABLE",
        "AI_PROVIDER_UNAVAILABLE: тестовый режим AI_TEST_FAILURE_MODE=provider_unavailable",
      );
    }

    const userContent = [
      "Запрос пользователя:",
      input.question,
      "",
      "Данные портфеля (рассчитаны backend'ом):",
      JSON.stringify(input.payload),
    ].join("\n");

    const messages: GatewayChatMessage[] = [
      { role: "system", content: PORTFOLIO_ANALYST_SYSTEM_PROMPT },
      { role: "user", content: userContent },
    ];

    let attempts = 0;
    const callGateway = (withJsonMode: boolean) =>
      this.gateway.chat({
        model,
        messages,
        callType: "analysis",
        maxTokens: AI_MAX_OUTPUT_TOKENS,
        ...(withJsonMode ? { responseFormat: { type: "json_object" as const } } : {}),
        timeoutMs: this.config.env.AI_COMPLEX_TIMEOUT_MS,
      });

    try {
      const result = await callGateway(true);
      attempts = result.attempts;
      const content = result.content;
      if (typeof content !== "string" || content.length === 0) {
        throw new AiError("AI_INVALID_RESPONSE", "AI provider returned empty content");
      }
      return {
        content,
        model: result.model,
        usage: result.usage,
        latencyMs: result.latencyMs,
        attempts,
      };
    } catch (err) {
      // Providers that reject response_format answer HTTP 400; the gateway
      // does not retry 4xx, so retry once here without json mode.
      if (err instanceof GatewayError && err.httpStatus === 400) {
        try {
          const result = await callGateway(false);
          attempts += result.attempts;
          if (typeof result.content === "string" && result.content.length > 0) {
            return {
              content: result.content,
              model: result.model,
              usage: result.usage,
              latencyMs: result.latencyMs,
              attempts,
            };
          }
        } catch {
          // fall through to the original error mapping
        }
      }
      if (err instanceof GatewayError) {
        switch (err.code) {
          case "AI_TIMEOUT":
            throw new AiError("AI_TIMEOUT", "AI request timed out", err);
          case "AI_NOT_CONFIGURED":
            throw new AiError("AI_NOT_CONFIGURED", err.message, err);
          case "AI_INVALID_RESPONSE":
            throw new AiError("AI_INVALID_RESPONSE", err.message, err);
          case "AI_UNAVAILABLE":
          case "AI_BREAKER_OPEN":
          case "AI_QUEUE_OVERFLOW":
          case "AI_QUEUE_TIMEOUT":
          case "AI_BUDGET_RESTRICTED":
          default:
            throw new AiError("AI_UNAVAILABLE", err.message, err);
        }
      }
      throw err;
    }
  }
}
