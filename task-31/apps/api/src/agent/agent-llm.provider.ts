import { Injectable } from "@nestjs/common";
import { ConfigService } from "../config/config.service";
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
  ) {
    super(message);
    this.name = "AgentLlmError";
  }
}

interface WireToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface WireResponse {
  model?: string;
  choices?: Array<{
    message?: { content?: string | null; tool_calls?: WireToolCall[] };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

/**
 * Chat-completions provider for the agent loop (model from AI_AGENT_MODEL).
 * Supports OpenAI-style function tool calls. Separate from the task-1
 * OpenAiCompatibleProvider to leave the working analysis endpoint untouched.
 */
@Injectable()
export class AgentLlmProvider {
  constructor(private readonly config: ConfigService) {}

  get model(): string {
    return this.config.env.AI_AGENT_MODEL;
  }

  get configured(): boolean {
    const { AI_BASE_URL, AI_API_KEY, AI_AGENT_MODEL } = this.config.env;
    return Boolean(AI_BASE_URL && AI_API_KEY && AI_AGENT_MODEL);
  }

  async chat(
    messages: AgentChatMessage[],
    tools?: AgentToolSpec[],
  ): Promise<AgentCompletion> {
    const { AI_BASE_URL, AI_API_KEY, AI_AGENT_MODEL, AI_TIMEOUT_MS } = this.config.env;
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
    const base = AI_BASE_URL.replace(/\/+$/, "");

    const body: Record<string, unknown> = {
      model: AI_AGENT_MODEL,
      messages: messages.map((m) => {
        if (m.role === "assistant" && m.toolCalls) {
          return {
            role: m.role,
            content: m.content ?? null,
            tool_calls: m.toolCalls.map((tc) => ({
              id: tc.id,
              type: "function",
              function: { name: tc.function.name, arguments: tc.function.arguments },
            })),
          };
        }
        if (m.role === "tool") {
          return { role: m.role, content: m.content ?? "", tool_call_id: m.toolCallId };
        }
        return { role: m.role, content: m.content };
      }),
      temperature: 0.2,
      max_tokens: this.config.env.AI_MAX_OUTPUT_TOKENS,
    };
    if (tools && tools.length > 0) {
      body.tools = tools;
      body.tool_choice = "auto";
    }

    const startedAt = Date.now();
    let res: Response;
    try {
      res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${AI_API_KEY}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(AI_TIMEOUT_MS),
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new AgentLlmError("AGENT_LLM_TIMEOUT", "AI-модель не ответила за отведённое время");
      }
      throw new AgentLlmError("AGENT_LLM_UNAVAILABLE", "AI-провайдер недоступен", err);
    }

    const text = await res.text().catch(() => "");
    if (!res.ok) {
      throw new AgentLlmError(
        "AGENT_LLM_UNAVAILABLE",
        `AI-провайдер вернул HTTP ${res.status}: ${text.slice(0, 200)}`,
      );
    }

    let parsed: WireResponse;
    try {
      parsed = JSON.parse(text) as WireResponse;
    } catch {
      throw new AgentLlmError("AGENT_LLM_INVALID_RESPONSE", "AI-провайдер вернул не-JSON ответ");
    }

    const message = parsed.choices?.[0]?.message;
    const toolCalls = (message?.tool_calls ?? [])
      .filter((tc) => tc.function?.name)
      .map((tc, i) => ({
        id: tc.id ?? `call_${i}`,
        name: tc.function?.name ?? "",
        argumentsJson: tc.function?.arguments ?? "{}",
      }));
    for (const tc of toolCalls) {
      try {
        JSON.parse(tc.argumentsJson);
      } catch {
        throw new AgentLlmError(
          "AGENT_LLM_INVALID_RESPONSE",
          `Модель вернула аргументы инструмента ${tc.name} в некорректном JSON`,
        );
      }
    }

    const usage: AiUsage = parsed.usage
      ? {
          ...(typeof parsed.usage.prompt_tokens === "number" ? { promptTokens: parsed.usage.prompt_tokens } : {}),
          ...(typeof parsed.usage.completion_tokens === "number"
            ? { completionTokens: parsed.usage.completion_tokens }
            : {}),
          ...(typeof parsed.usage.total_tokens === "number" ? { totalTokens: parsed.usage.total_tokens } : {}),
        }
      : null;

    return {
      content: message?.content ?? null,
      toolCalls,
      model: typeof parsed.model === "string" && parsed.model ? parsed.model : AI_AGENT_MODEL,
      usage,
      latencyMs: Date.now() - startedAt,
      finishReason: parsed.choices?.[0]?.finish_reason ?? null,
    };
  }
}
