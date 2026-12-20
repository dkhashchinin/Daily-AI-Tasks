import type { Logger } from "./logger";
import type { ToolRegistry } from "./tools";

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

const SYSTEM_PROMPT = [
  "Ты — Observer, внутренний аналитический помощник сервиса InvestAI.",
  "У тебя есть инструменты для чтения телеметрии: здоровье API, использование и затраты AI-моделей,",
  "латентности, ошибки, статистика инструментов, трейсы запросов, нагрузка сервера.",
  "Отвечай кратко на русском, приводя конкретные цифры из инструментов.",
  "Деньги указывай в рублях, латентность — в мс/секундах, доли — в процентах.",
  "Если данных нет (окно пустое или инструмент вернул ошибку) — прямо скажи об этом.",
  "Ты не можешь менять конфигурацию, перезапускать сервисы, выполнять shell-команды или",
  "вносить изменения в данные — только чтение телеметрии. Не пытайся.",
].join(" ");

/**
 * Agent loop (task 3, section 5): model call with tool access, up to
 * maxIterations rounds, then a final answer. Uses the same OpenAI-compatible
 * chat-completions protocol as the API providers.
 *
 * Task 4: a semaphore caps concurrent observer AI requests
 * (AI_OBSERVER_MAX_CONCURRENT, default 1) so Telegram users cannot flood the
 * shared AI gateway.
 */
export class ObserverAgent {
  private readonly baseUrl: string;
  private inFlight = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(
    baseUrl: string,
    private readonly apiKey: string,
    private readonly model: string,
    private readonly tools: ToolRegistry,
    private readonly maxIterations: number,
    private readonly logger: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly maxConcurrent = 1,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  get enabled(): boolean {
    return (
      this.baseUrl.length > 0 && this.apiKey.length > 0 && this.model.length > 0
    );
  }

  async answer(question: string): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    if (!this.enabled) {
      return { ok: false, error: "AI-модель для Observer не настроена (AI_OBSERVER_MODEL)" };
    }
    const release = await this.acquire();
    try {
      return await this.answerInner(question);
    } finally {
      release();
    }
  }

  /** Simple FIFO semaphore (no timeouts — Telegram waits anyway). */
  private async acquire(): Promise<() => void> {
    while (this.inFlight >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.inFlight++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlight--;
      this.waiters.shift()?.();
    };
  }

  private async answerInner(
    question: string,
  ): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const messages: ChatMessage[] = [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: question },
    ];

    try {
      for (let iteration = 0; iteration < this.maxIterations; iteration++) {
        const completion = await this.callModel(messages);
        const choice = completion.choices?.[0];
        if (!choice) return { ok: false, error: "модель вернула пустой ответ" };

        const toolCalls = choice.message.tool_calls ?? [];
        if (toolCalls.length === 0) {
          const text = choice.message.content?.trim();
          return { ok: true, text: text && text.length > 0 ? text : "(пустой ответ)" };
        }

        messages.push({ ...choice.message, content: choice.message.content ?? null });
        for (const call of toolCalls) {
          let args: Record<string, unknown> = {};
          try {
            args = call.function.arguments
              ? (JSON.parse(call.function.arguments) as Record<string, unknown>)
              : {};
          } catch {
            args = {};
          }
          this.logger.debug("agent", `tool call: ${call.function.name}`, JSON.stringify(args));
          const outcome = await this.tools.run(call.function.name, args);
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: JSON.stringify(outcome.result ?? { error: outcome.error }).slice(0, 12_000),
          });
        }
      }
      return { ok: false, error: `агент не уложился в ${this.maxIterations} итераций` };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error("agent", "agent loop failed", message);
      return { ok: false, error: message };
    }
  }

  private async callModel(messages: ChatMessage[]): Promise<CompletionResponse> {
    const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
      },
      signal: AbortSignal.timeout(60_000),
      body: JSON.stringify({
        model: this.model,
        messages,
        tools: this.tools.specs,
        temperature: 0.2,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`AI HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    return (await res.json()) as CompletionResponse;
  }
}

interface CompletionResponse {
  choices?: Array<{
    message: {
      role: "assistant";
      content?: string | null;
      tool_calls?: NonNullable<ChatMessage["tool_calls"]>;
    };
  }>;
}
