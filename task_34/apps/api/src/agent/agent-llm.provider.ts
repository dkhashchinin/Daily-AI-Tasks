import { Injectable } from "@nestjs/common";
import { ConfigService } from "../config/config.service";
import { GatewayChatClient, GatewayError, type GatewayChatMessage, type GatewayToolSpec } from "../gateway/gateway-chat.client";
import type { AiUsage } from "@investai/contracts";

export type AgentChatRole = "system" | "user" | "assistant" | "tool";

export interface AgentChatMessage {
  role: AgentChatRole;
  content: string | null;
  /** OpenAI tool_calls array on assistant messages. */
  toolCalls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  /** Required on "tool" messages. */
  toolCallId?: string;
  name?: string;
}

export interface AgentToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface AgentCompletion {
  content: string | null;
  toolCalls: Array<{ id: string; name: string; argumentsJson: string }>;
  model: string;
  usage: AiUsage;
  latencyMs: number;
  finishReason: string | null;
  /** Task 4: true when the answer came from the configured fallback model. */
  fallbackUsed: boolean;
  /** Task 4: HTTP attempts of this call (1 + retries). */
  attempts: number;
  /** Task 4: queue wait in ms. */
  queueWaitMs: number;
  /** Task 4: settled cost of this call in ₽ (null when usage was unknown). */
  costRub: number | null;
}

export class AgentLlmError extends Error {
  constructor(
    readonly code:
      | "AGENT_LLM_NOT_CONFIGURED"
      | "AGENT_LLM_TIMEOUT"
      | "AGENT_LLM_UNAVAILABLE"
      | "AGENT_LLM_PROVIDER_UNAVAILABLE"
      | "AGENT_LLM_INVALID_RESPONSE",
    message: string,
    override readonly cause?: unknown,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AgentLlmError";
  }
}

/**
 * Chat-completions provider for the agent loop. Task 4: the raw HTTP call is
 * delegated to the AI Gateway (queue, circuit breaker, budget reserve, retry,
 * fallback); this class keeps the agent-facing interface and error codes.
 */
@Injectable()
export class AgentLlmProvider {
  constructor(
    private readonly config: ConfigService,
    private readonly gateway: GatewayChatClient,
  ) {}

  get model(): string {
    return this.config.env.AI_AGENT_MODEL;
  }

  get configured(): boolean {
    const { AI_BASE_URL, AI_API_KEY, AI_AGENT_MODEL } = this.config.env;
    return Boolean(AI_BASE_URL && AI_API_KEY && AI_AGENT_MODEL);
  }

  /**
   * @param modelOverride task 4: caller-supplied model (fallback route)
   * @param maxTokensOverride task 4: caller-supplied max output tokens
   */
  async chat(
    messages: AgentChatMessage[],
    tools?: AgentToolSpec[],
    options?: {
      modelOverride?: string;
      maxTokensOverride?: number;
      timeoutMsOverride?: number;
      aiRequestId?: string | null;
    },
  ): Promise<AgentCompletion> {
    if (!this.configured) {
      throw new AgentLlmError("AGENT_LLM_NOT_CONFIGURED", "AI-провайдер не настроен для агента");
    }
    // Test failure mode (task 3, section 7): the main AI model fails
    // immediately so verification scenarios can be exercised deterministically.
    if (this.config.env.AI_TEST_FAILURE_MODE === "provider_unavailable") {
      throw new AgentLlmError(
        "AGENT_LLM_PROVIDER_UNAVAILABLE",
        "AI_PROVIDER_UNAVAILABLE: тестовый режим AI_TEST_FAILURE_MODE=provider_unavailable",
      );
    }

    const gatewayMessages: GatewayChatMessage[] = messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
      ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
    }));

    try {
      const result = await this.gateway.chat({
        model: options?.modelOverride ?? this.config.env.AI_AGENT_MODEL,
        messages: gatewayMessages,
        tools,
        callType: "agent",
        maxTokens: options?.maxTokensOverride ?? this.config.env.AI_MAX_OUTPUT_TOKENS,
        timeoutMs: options?.timeoutMsOverride ?? this.config.env.AI_COMPLEX_TIMEOUT_MS,
        aiRequestId: options?.aiRequestId ?? null,
      });
      return {
        content: result.content,
        toolCalls: result.toolCalls,
        model: result.model,
        usage: result.usage,
        latencyMs: result.latencyMs,
        finishReason: result.finishReason,
        fallbackUsed: result.fallbackUsed,
        attempts: result.attempts,
        queueWaitMs: result.queueWaitMs,
        costRub: result.costRub,
      };
    } catch (err) {
      if (err instanceof GatewayError) {
        switch (err.code) {
          case "AI_TIMEOUT":
            throw new AgentLlmError("AGENT_LLM_TIMEOUT", err.message, err, err.details);
          case "AI_NOT_CONFIGURED":
            throw new AgentLlmError("AGENT_LLM_NOT_CONFIGURED", err.message, err, err.details);
          case "AI_INVALID_RESPONSE":
            throw new AgentLlmError("AGENT_LLM_INVALID_RESPONSE", err.message, err, err.details);
          case "AI_BUDGET_RESTRICTED":
          case "AI_QUEUE_OVERFLOW":
          case "AI_QUEUE_TIMEOUT":
          case "AI_BREAKER_OPEN":
          case "AI_UNAVAILABLE":
          default:
            throw new AgentLlmError("AGENT_LLM_UNAVAILABLE", err.message, err, err.details);
        }
      }
      throw err;
    }
  }
}
