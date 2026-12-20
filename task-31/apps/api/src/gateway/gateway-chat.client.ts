import { Injectable } from "@nestjs/common";
import { ConfigService } from "../config/config.service";
import { StructuredLogger } from "../common/logger";
import { MetricsService, type CallType } from "../telemetry/metrics.service";
import { TelemetryService } from "../telemetry/telemetry.service";
import { PricingService } from "../telemetry/pricing.service";
import type { AiUsage } from "@investai/contracts";
import { BoundedQueue, QueueOverflowError, QueueTimeoutError } from "./ai-queue";
import { BreakerOpenError, CircuitBreaker } from "./circuit-breaker";
import { BudgetService } from "./budget.service";
import { computeBackoffMs, isRetryableFailure, parseRetryAfterHeader, pastDeadline } from "./retry";

export interface GatewayChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  toolCalls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  toolCallId?: string;
}

export interface GatewayToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface GatewayChatRequest {
  model: string;
  messages: GatewayChatMessage[];
  tools?: GatewayToolSpec[];
  callType: CallType;
  maxTokens: number;
  temperature?: number;
  responseFormat?: { type: "json_object" };
  timeoutMs: number;
  aiRequestId?: string | null;
}

export interface GatewayChatResult {
  content: string | null;
  toolCalls: Array<{ id: string; name: string; argumentsJson: string }>;
  model: string;
  usage: AiUsage;
  latencyMs: number;
  finishReason: string | null;
  attempts: number;
  fallbackUsed: boolean;
  /** Time the request spent waiting for a queue slot (ms). */
  queueWaitMs: number;
  /** Settled cost of this call in ₽ (null when provider usage was unknown). */
  costRub: number | null;
}

export type GatewayErrorCode =
  | "AI_NOT_CONFIGURED"
  | "AI_TIMEOUT"
  | "AI_UNAVAILABLE"
  | "AI_INVALID_RESPONSE"
  | "AI_BREAKER_OPEN"
  | "AI_QUEUE_OVERFLOW"
  | "AI_QUEUE_TIMEOUT"
  | "AI_BUDGET_RESTRICTED";

export class GatewayError extends Error {
  constructor(
    readonly code: GatewayErrorCode,
    message: string,
    readonly httpStatus?: number,
    readonly retryAfterMs?: number,
    readonly details?: Record<string, unknown>,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "GatewayError";
  }

  /** Whether a caller-side retry could plausibly help. */
  get retryable(): boolean {
    return (
      this.code === "AI_TIMEOUT" ||
      this.code === "AI_UNAVAILABLE" ||
      this.code === "AI_QUEUE_TIMEOUT"
    );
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
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

/**
 * AI Gateway chat executor (task 4, sections 8-10): the single place where
 * outbound chat-completions calls pass through the bounded queue, per-model
 * circuit breakers, per-attempt budget reservation, timeout/retry with
 * backoff and Retry-After, and the optional fallback model.
 *
 * Ordering per attempt: queue slot → breaker.admit() → budget.reserve() →
 * HTTP call → settle (timeout keeps the reserve as spent: an aborted request
 * may still have been processed and billed by the provider).
 */
@Injectable()
export class GatewayChatClient {
  private readonly queue: BoundedQueue;
  private readonly breakers = new Map<string, CircuitBreaker>();

  constructor(
    private readonly config: ConfigService,
    private readonly budget: BudgetService,
    private readonly pricing: PricingService,
    private readonly metrics: MetricsService,
    private readonly telemetry: TelemetryService,
    private readonly logger: StructuredLogger,
  ) {
    this.queue = new BoundedQueue(
      "ai-calls",
      this.config.env.AI_MAX_CONCURRENT_CALLS,
      this.config.env.AI_MAX_QUEUE_SIZE,
      this.config.env.AI_QUEUE_WAIT_TIMEOUT_MS,
    );
  }

  get configured(): boolean {
    const { AI_BASE_URL, AI_API_KEY } = this.config.env;
    return Boolean(AI_BASE_URL && AI_API_KEY);
  }

  breakerFor(model: string): CircuitBreaker {
    let breaker = this.breakers.get(model);
    if (!breaker) {
      breaker = new CircuitBreaker(
        model,
        this.config.env.AI_BREAKER_FAILURE_THRESHOLD,
        this.config.env.AI_BREAKER_OPEN_MS,
        this.config.env.AI_BREAKER_HALF_OPEN_PROBES,
      );
      this.breakers.set(model, breaker);
    }
    return breaker;
  }

  get queueStats() {
    return this.queue.stats();
  }

  /** Task 4: breaker snapshots for the internal reliability endpoint. */
  breakerSnapshot() {
    return [...this.breakers.values()].map((b) => b.stats());
  }

  async chat(request: GatewayChatRequest): Promise<GatewayChatResult> {
    const { AI_BASE_URL, AI_API_KEY } = this.config.env;
    if (!this.configured || !request.model) {
      throw new GatewayError("AI_NOT_CONFIGURED", "AI-провайдер не настроен");
    }
    // Test failure mode (task 3, section 7) stays deterministic at the gateway.
    if (this.config.env.AI_TEST_FAILURE_MODE === "provider_unavailable") {
      throw new GatewayError("AI_UNAVAILABLE", "AI_PROVIDER_UNAVAILABLE: тестовый режим");
    }

    const startedAt = Date.now();
    const base = AI_BASE_URL!.replace(/\/+$/, "");
    const maxRetries = this.config.env.AI_MAX_RETRIES;
    let primaryError: GatewayError | null = null;
    let queueWaitMs = 0;

    try {
      return await this.queue.run(
        async () => {
          this.metrics.setQueueGauges("ai-calls", this.queue.running, this.queue.depth);
          try {
            const primary = await this.executeChain(base, AI_API_KEY!, request, request.model, maxRetries, startedAt);
            return { ...primary, queueWaitMs };
          } catch (err) {
            primaryError = err instanceof GatewayError ? err : new GatewayError("AI_UNAVAILABLE", String(err));
            // Fallback: only for provider-side failures, never for queue/budget/config.
            const fallbackModel = this.config.env.AI_FALLBACK_MODEL;
            if (
              !fallbackModel ||
              fallbackModel === request.model ||
              !this.isProviderFailure(primaryError)
            ) {
              throw primaryError;
            }
            this.metrics.observeFallback(request.model, request.callType);
            const fb = await this.executeChain(base, AI_API_KEY!, request, fallbackModel, 0, startedAt, true);
            return { ...fb, queueWaitMs };
          } finally {
            this.metrics.setQueueGauges("ai-calls", this.queue.running, this.queue.depth);
          }
        },
        (waited) => {
          queueWaitMs = waited;
          this.metrics.observeQueueWait("ai-calls", waited);
        },
      );
    } catch (err) {
      if (err instanceof QueueOverflowError) {
        throw new GatewayError("AI_QUEUE_OVERFLOW", err.message, 503, 2_000, { queueSize: err.queueSize });
      }
      if (err instanceof QueueTimeoutError) {
        throw new GatewayError("AI_QUEUE_TIMEOUT", err.message, 503, 5_000, {
          waitTimeoutMs: err.waitTimeoutMs,
        });
      }
      throw err;
    } finally {
      this.lastQueueWaitMs = queueWaitMs;
    }
  }

  /** Queue wait of the most recent completed chat call (diagnostics). */
  private lastQueueWaitMs = 0;
  get lastWait(): number {
    return this.lastQueueWaitMs;
  }

  private isProviderFailure(err: GatewayError): boolean {
    return (
      err.code === "AI_TIMEOUT" ||
      err.code === "AI_UNAVAILABLE" ||
      err.code === "AI_INVALID_RESPONSE" ||
      err.code === "AI_BREAKER_OPEN"
    );
  }

  private async executeChain(
    base: string,
    apiKey: string,
    request: GatewayChatRequest,
    model: string,
    maxRetries: number,
    startedAt: number,
    isFallback = false,
  ): Promise<GatewayChatResult> {
    const breaker = this.breakerFor(model);
    try {
      breaker.admit(); // throws BreakerOpenError while OPEN / probe busy
    } catch (err) {
      if (err instanceof BreakerOpenError) {
        throw new GatewayError(
          "AI_BREAKER_OPEN",
          `Модель ${model} временно недоступна (circuit breaker OPEN). Повторите позже.`,
          503,
          err.retryAfterMs,
          { model },
        );
      }
      throw err;
    }
    this.metrics.setBreakerState(model, breaker.currentState);

    const deadlineAt = Date.now() + request.timeoutMs * (maxRetries + 1) + 5_000;
    const inputChars = request.messages.reduce((acc, m) => acc + (m.content?.length ?? 0), 0);
    let lastError: GatewayError | null = null;
    let attempts = 0;

    while (attempts <= maxRetries) {
      attempts++;
      // Budget: reserve before EVERY paid attempt (task 4, section 8).
      const tariff = await this.pricing.findTariff(model);
      const estimate = this.budget.estimateMaxCostRub({
        tariff: tariff ? { priceInputPer1M: tariff.priceInputPer1M, priceOutputPer1M: tariff.priceOutputPer1M } : null,
        inputChars,
        maxOutputTokens: request.maxTokens,
      });
      const reserve = await this.budget.reserve(estimate);
      if (!reserve.ok) {
        this.metrics.observeBudgetRejection(reserve.reason === "insufficient" ? "insufficient" : "restricted");
        throw new GatewayError(
          "AI_BUDGET_RESTRICTED",
          "Достигнут дневной лимит расходов на AI. Завтра лимит обновится.",
          429,
          3_600_000,
          {
            budgetMode: reserve.status?.mode ?? "RESTRICTED",
            spentRub: reserve.status?.spentRub,
            budgetRub: reserve.status?.budgetRub,
          },
        );
      }

      try {
        const result = await this.attemptOnce(base, apiKey, request, model, breaker, startedAt, attempts, isFallback, estimate);
        if (result) return result;
        // attemptOnce threw internally handled cases; unreachable.
        throw new GatewayError("AI_UNAVAILABLE", "AI call failed without error");
      } catch (err) {
        const gerr = err instanceof GatewayError ? err : new GatewayError("AI_UNAVAILABLE", String(err));
        lastError = gerr;
        if (!gerr.retryable || attempts > maxRetries || pastDeadline(deadlineAt, 250)) break;
        // Retry with backoff; honor provider Retry-After when present.
        const retryAfter = gerr.details?.["retryAfterHeaderMs"] as number | null | undefined;
        const delay = computeBackoffMs(attempts, 300, 8_000, retryAfter ?? null);
        this.metrics.observeRetry(model, request.callType);
        await sleep(delay);
      }
    }

    throw lastError ?? new GatewayError("AI_UNAVAILABLE", "AI call failed");
  }

  /** Returns the result, or throws GatewayError (never returns null). */
  private async attemptOnce(
    base: string,
    apiKey: string,
    request: GatewayChatRequest,
    model: string,
    breaker: CircuitBreaker,
    startedAt: number,
    attempts: number,
    isFallback: boolean,
    reservedRub: number,
  ): Promise<GatewayChatResult> {
    const body: Record<string, unknown> = {
      model,
      messages: request.messages.map((m) => {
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
      temperature: request.temperature ?? 0.2,
      max_tokens: request.maxTokens,
    };
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools;
      body.tool_choice = "auto";
    }
    if (request.responseFormat) {
      body.response_format = request.responseFormat;
    }

    const attemptStartedAt = Date.now();
    let res: Response;
    try {
      res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(request.timeoutMs),
      });
    } catch (err) {
      const aborted = err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
      // Unknown outcome: keep the conservative reserve as spent.
      await this.budget.settle(reservedRub, aborted ? reservedRub : 0, aborted);
      if (aborted) {
        this.metrics.observeTimeout(model, request.callType);
        breaker.reportFailure();
        this.metrics.setBreakerState(model, breaker.currentState);
        await this.telemetry.recordModelCall({
          aiRequestId: request.aiRequestId ?? null,
          provider: "openai-compatible",
          model,
          callType: request.callType,
          latencyMs: Date.now() - attemptStartedAt,
          status: "error",
          errorType: "timeout",
          attempt: attempts,
        });
        throw new GatewayError("AI_TIMEOUT", "AI-модель не ответила за отведённое время");
      }
      // Network failure: request never reached the provider.
      await this.budget.settle(reservedRub, 0);
      breaker.reportFailure();
      this.metrics.setBreakerState(model, breaker.currentState);
      await this.telemetry.recordModelCall({
        aiRequestId: request.aiRequestId ?? null,
        provider: "openai-compatible",
        model,
        callType: request.callType,
        latencyMs: Date.now() - attemptStartedAt,
        status: "error",
        errorType: "network",
        errorMessage: (err as Error).message.slice(0, 200),
        attempt: attempts,
      });
      throw new GatewayError("AI_UNAVAILABLE", "AI-провайдер недоступен", undefined, undefined, undefined, err);
    }

    const text = await res.text().catch(() => "");
    if (!res.ok) {
      const retryAfterHeaderMs = parseRetryAfterHeader(res.headers.get("retry-after"));
      // 429/5xx rejected before processing → release the reserve; other
      // statuses (4xx) definitively failed → release as well.
      await this.budget.settle(reservedRub, 0);
      breaker.reportFailure();
      this.metrics.setBreakerState(model, breaker.currentState);
      await this.telemetry.recordModelCall({
        aiRequestId: request.aiRequestId ?? null,
        provider: "openai-compatible",
        model,
        callType: request.callType,
        latencyMs: Date.now() - attemptStartedAt,
        status: "error",
        errorType: res.status === 429 ? "rate_limited" : `http_${res.status}`,
        errorMessage: text.slice(0, 200),
        attempt: attempts,
      });
      throw new GatewayError(
        "AI_UNAVAILABLE",
        `AI-провайдер вернул HTTP ${res.status}: ${text.slice(0, 200)}`,
        res.status,
        res.status === 429 ? Math.max(retryAfterHeaderMs ?? 1_000, 1_000) : undefined,
        { retryAfterHeaderMs },
      );
    }

    let parsed: WireResponse;
    try {
      parsed = JSON.parse(text) as WireResponse;
    } catch {
      await this.budget.settle(reservedRub, 0);
      breaker.reportFailure();
      this.metrics.setBreakerState(model, breaker.currentState);
      await this.telemetry.recordModelCall({
        aiRequestId: request.aiRequestId ?? null,
        provider: "openai-compatible",
        model,
        callType: request.callType,
        latencyMs: Date.now() - attemptStartedAt,
        status: "error",
        errorType: "invalid_response",
        attempt: attempts,
      });
      throw new GatewayError("AI_INVALID_RESPONSE", "AI-провайдер вернул не-JSON ответ");
    }

    const usage: AiUsage = parsed.usage
      ? {
          ...(typeof parsed.usage.prompt_tokens === "number" ? { promptTokens: parsed.usage.prompt_tokens } : {}),
          ...(typeof parsed.usage.completion_tokens === "number"
            ? { completionTokens: parsed.usage.completion_tokens }
            : {}),
          ...(typeof parsed.usage.total_tokens === "number" ? { totalTokens: parsed.usage.total_tokens } : {}),
          ...(typeof parsed.usage.prompt_tokens_details?.cached_tokens === "number"
            ? { cachedTokens: parsed.usage.prompt_tokens_details.cached_tokens }
            : {}),
        }
      : null;

    // Settle the actual cost when usage is known; unknown usage keeps the
    // conservative reserve as spent (tokens may have been billed).
    let settledCostRub: number | null = null;
    if (usage && typeof usage.totalTokens === "number") {
      const cost = await this.pricing.computeCost(model, "chat", {
        inputTokens: usage.promptTokens ?? null,
        outputTokens: usage.completionTokens ?? null,
        cachedTokens: usage.cachedTokens ?? null,
      });
      settledCostRub = cost.costTotalRub ?? null;
      await this.budget.settle(reservedRub, cost.costTotalRub ?? reservedRub, cost.costStatus === "unknown");
    } else {
      await this.budget.settle(reservedRub, reservedRub, true);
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
        breaker.reportFailure();
        this.metrics.setBreakerState(model, breaker.currentState);
        throw new GatewayError(
          "AI_INVALID_RESPONSE",
          `Модель вернула аргументы инструмента ${tc.name} в некорректном JSON`,
        );
      }
    }

    breaker.reportSuccess();
    this.metrics.setBreakerState(model, breaker.currentState);
    await this.telemetry.recordModelCall({
      aiRequestId: request.aiRequestId ?? null,
      provider: "openai-compatible",
      model,
      callType: request.callType,
      inputTokens: usage?.promptTokens ?? null,
      outputTokens: usage?.completionTokens ?? null,
      cachedTokens: usage?.cachedTokens ?? null,
      latencyMs: Date.now() - attemptStartedAt,
      status: "success",
      attempt: attempts,
    });

    return {
      content: message?.content ?? null,
      toolCalls,
      model,
      usage,
      latencyMs: Date.now() - startedAt,
      finishReason: parsed.choices?.[0]?.finish_reason ?? null,
      attempts,
      fallbackUsed: isFallback,
      // Overwritten by chat() with the measured per-request queue wait.
      queueWaitMs: 0,
      costRub: settledCostRub,
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
