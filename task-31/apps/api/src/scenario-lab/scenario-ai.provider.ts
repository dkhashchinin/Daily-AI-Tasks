import { Injectable } from "@nestjs/common";
import type { AiUsage } from "@investai/contracts";
import { ConfigService } from "../config/config.service";
import { StructuredLogger } from "../common/logger";
import { AiError } from "../ai/ai.types";
import {
  GatewayChatClient,
  GatewayError,
  type GatewayChatMessage,
} from "../gateway/gateway-chat.client";
import {
  SCENARIO_EXPLAIN_SYSTEM_PROMPT,
  SCENARIO_INTERPRET_SYSTEM_PROMPT,
} from "./prompts";
import type {
  ScenarioAiCompletion,
  ScenarioAiProvider,
  ScenarioExplainInput,
  ScenarioInterpretInput,
} from "./scenario-ai";

/** GatewayError -> AiError (same shape as OpenAiCompatibleProvider's mapping). */
function toAiError(error: GatewayError): AiError {
  switch (error.code) {
    case "AI_NOT_CONFIGURED":
      return new AiError("AI_NOT_CONFIGURED", error.message, error);
    case "AI_TIMEOUT":
      return new AiError("AI_TIMEOUT", error.message, error);
    case "AI_BREAKER_OPEN":
    case "AI_QUEUE_OVERFLOW":
    case "AI_QUEUE_TIMEOUT":
    case "AI_BUDGET_RESTRICTED":
    case "AI_UNAVAILABLE":
      return new AiError("AI_UNAVAILABLE", error.message, error);
    default:
      return new AiError("AI_INVALID_RESPONSE", error.message, error);
  }
}

function rubles(minor: number | null | undefined): number | null {
  if (typeof minor !== "number" || !Number.isFinite(minor)) return null;
  return Math.round(minor) / 100;
}

/**
 * Default Scenario Lab AI provider: routes interpret/explain calls through the
 * task-4 gateway (queue, breakers, budget, fallback) with a dedicated call
 * type and an optional model override (AI_SCENARIO_MODEL).
 */
@Injectable()
export class GatewayScenarioAiProvider implements ScenarioAiProvider {
  constructor(
    private readonly gateway: GatewayChatClient,
    private readonly config: ConfigService,
    private readonly logger: StructuredLogger,
  ) {}

  async interpret(input: ScenarioInterpretInput): Promise<ScenarioAiCompletion> {
    const catalogLines = (input.catalog as { items?: unknown[] }).items ?? [];
    const userContent = [
      input.title ? `Контекст: сохранённый сценарий называется «${input.title}».` : null,
      `Запрос пользователя: ${input.text}`,
      "Каталог позиций портфеля (используй ТОЛЬКО эти активы и отрасли):",
      JSON.stringify({ items: catalogLines }),
    ]
      .filter((part): part is string => part !== null)
      .join("\n\n");

    return this.chat({
      callType: "scenario_interpret",
      system: SCENARIO_INTERPRET_SYSTEM_PROMPT,
      user: userContent,
      maxTokens: this.config.env.AI_MAX_OUTPUT_TOKENS,
    });
  }

  async explain(input: ScenarioExplainInput): Promise<ScenarioAiCompletion> {
    const r = input.result;
    const payload = {
      parameters: input.parameters,
      snapshot: { dataMode: r.dataMode, currency: r.currency, asOf: r.portfolioAsOf },
      baseValueRub: rubles(r.baseValue.amountMinor),
      simulatedValueRub: rubles(r.simulatedValue.amountMinor),
      absoluteChangeRub: rubles(r.absoluteChange?.amountMinor ?? null),
      percentChange: r.percentChange,
      topPositions: r.positionResults.slice(0, 6).map((p) => ({
        name: p.name,
        ticker: p.ticker,
        shockPercent: p.appliedShockPercent ?? null,
        baseRub: rubles(p.valueBefore.amountMinor),
        afterRub: rubles(p.valueAfter.amountMinor),
        contributionRub: rubles(p.absoluteContribution.amountMinor),
        contributionShare: p.contributionShare,
      })),
      unaffectedCount: r.unaffectedPositions,
      allocationBefore: r.allocationBefore,
      allocationAfter: r.allocationAfter,
      sectorAllocationAfter: r.sectorAllocationAfter,
      strategyComparison: r.strategyComparison,
      warnings: r.warnings,
    };

    return this.chat({
      callType: "scenario_explain",
      system: SCENARIO_EXPLAIN_SYSTEM_PROMPT,
      user: `Параметры и рассчитанные показатели сценария:\n${JSON.stringify(payload)}`,
      maxTokens: this.config.env.AI_MAX_OUTPUT_TOKENS,
    });
  }

  private async chat(input: {
    callType: "scenario_interpret" | "scenario_explain";
    system: string;
    user: string;
    maxTokens: number;
  }): Promise<ScenarioAiCompletion> {
    const model = this.config.env.AI_SCENARIO_MODEL || this.config.env.AI_MODEL;
    if (!model) {
      throw new AiError("AI_NOT_CONFIGURED", "AI model is not configured");
    }
    const messages: GatewayChatMessage[] = [
      { role: "system", content: input.system },
      { role: "user", content: input.user },
    ];
    const responseFormat = { type: "json_object" as const };
    const timeoutMs = this.config.env.AI_COMPLEX_TIMEOUT_MS;

    try {
      const result = await this.gateway.chat({
        model,
        messages,
        callType: input.callType,
        maxTokens: input.maxTokens,
        responseFormat,
        timeoutMs,
      });
      return this.toCompletion(result, input.callType);
    } catch (error) {
      // Some gateways reject response_format; retry once without it (same
      // trick as the analysis provider).
      if (
        error instanceof GatewayError &&
        error.httpStatus === 400 &&
        error.retryable === false
      ) {
        this.logger.warn(
          `scenario_ai.json_mode_rejected: ${input.callType}: ${error.message}`,
        );
        try {
          const result = await this.gateway.chat({
            model,
            messages,
            callType: input.callType,
            maxTokens: input.maxTokens,
            timeoutMs,
          });
          return this.toCompletion(result, input.callType);
        } catch (retryError) {
          throw retryError instanceof GatewayError
            ? toAiError(retryError)
            : new AiError("AI_UNAVAILABLE", "Scenario AI call failed", retryError);
        }
      }
      throw error instanceof GatewayError
        ? toAiError(error)
        : new AiError("AI_UNAVAILABLE", "Scenario AI call failed", error);
    }
  }

  private toCompletion(
    result: {
      content: string | null;
      model: string;
      usage: AiUsage;
      latencyMs: number;
      attempts: number;
    },
    callType: string,
  ): ScenarioAiCompletion {
    const content = result.content?.trim() ?? "";
    if (!content) {
      throw new AiError(
        "AI_INVALID_RESPONSE",
        `Scenario AI (${callType}) returned empty content`,
      );
    }
    return {
      content,
      model: result.model,
      usage: result.usage,
      latencyMs: result.latencyMs,
      attempts: result.attempts,
    };
  }
}
