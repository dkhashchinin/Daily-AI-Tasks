import { Injectable } from "@nestjs/common";
import { z } from "zod";
import type {
  AgentActionResponse,
  AgentChatResponse,
  AgentDiagnostics,
  AgentToolCallSummary,
  DataMode,
  PendingAction,
} from "@investai/contracts";
import { PrismaService } from "../prisma/prisma.service";
import { ConfigService } from "../config/config.service";
import { getRequestId } from "../common/request-context";
import { StructuredLogger } from "../common/logger";
import { ApiException } from "../common/api-exception";
import { HttpStatus } from "@nestjs/common";
import { AGENT_SYSTEM_PROMPT } from "./agent.prompts";
import { AgentLlmProvider, AgentLlmError, type AgentChatMessage, type AgentCompletion, type AgentToolSpec } from "./agent-llm.provider";
import { ToolsRegistry, ToolError, type AgentTool, type ToolExecutionContext } from "./tools/tools.registry";
import { TelemetryService } from "../telemetry/telemetry.service";
import { DEMO_USER_ID } from "../demo-user";
import { UserLimitsService } from "../gateway/user-limits.service";
import { DirectAnswersService } from "../gateway/direct-answers.service";
import { BudgetService } from "../gateway/budget.service";
import { caches } from "../gateway/caches";
import { hashKey } from "../gateway/llm-cache";

/** Bumped whenever the agent prompt/behavior changes → invalidates cache keys. */
const AGENT_PROMPT_VERSION = "v2-task4";

/**
 * Short, secret-free error text for telemetry. Truncates and strips the
 * provider API key value should an error message ever embed it.
 */
function sanitizeAiError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const key = process.env.AI_API_KEY;
  const cleaned = key ? raw.split(key).join("[redacted]") : raw;
  return cleaned.slice(0, 200);
}

interface PendingActionRow {
  id: string;
  tool: string;
  argsJson: string;
  description: string;
  status: string;
  resultJson: string | null;
  error: string | null;
  expiresAt: Date;
  sessionId: string | null;
}

@Injectable()
export class AgentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly llm: AgentLlmProvider,
    private readonly tools: ToolsRegistry,
    private readonly telemetry: TelemetryService,
    private readonly logger: StructuredLogger,
    private readonly limits: UserLimitsService,
    private readonly directAnswers: DirectAnswersService,
    private readonly budget: BudgetService,
  ) {}

  // ---------------------------------------------------------------------------
  // Chat
  // ---------------------------------------------------------------------------

  async chat(message: string, sessionId: string | undefined): Promise<AgentChatResponse> {
    // Task 4 §7: server-side message length cap (contract allows 4000, the
    // gateway enforces the configurable AI_MAX_MESSAGE_LENGTH).
    const maxLength = this.config.env.AI_MAX_MESSAGE_LENGTH;
    if (message.length > maxLength) {
      throw new ApiException(
        "MESSAGE_TOO_LONG",
        `Сообщение слишком длинное: ${message.length} символов (максимум ${maxLength}).`,
        HttpStatus.BAD_REQUEST,
        { maxLength, actualLength: message.length },
      );
    }
    // Task 4 §7: per-user sliding-window limits + concurrency cap.
    const userKey = `user:${DEMO_USER_ID}`;
    const admission = this.limits.admit(userKey);
    if (!admission.allowed) {
      const retryAfterS = Math.max(Math.ceil((admission.retryAfterMs ?? 1_000) / 1_000), 1);
      throw new ApiException(
        "RATE_LIMITED",
        `Достигнут лимит AI-запросов. Повторите через ${retryAfterS} сек. ` +
          "Просмотр портфеля и сохранённых результатов остаётся доступным.",
        HttpStatus.TOO_MANY_REQUESTS,
        {
          retryAfterMs: admission.retryAfterMs ?? 1_000,
          limit: admission.limit,
          remaining: admission.remaining ?? 0,
          scope: admission.scope,
        },
      );
    }

    try {
      return await this.chatInner(message, sessionId, userKey);
    } finally {
      this.limits.complete(userKey);
    }
  }

  private async chatInner(
    message: string,
    sessionId: string | undefined,
    _userKey: string,
  ): Promise<AgentChatResponse> {
    if (!this.llm.configured) {
      throw new ApiException(
        "AGENT_NOT_CONFIGURED",
        "AI-помощник временно недоступен: провайдер не настроен на сервере.",
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    if (!this.prisma.databaseConfigured) {
      throw new ApiException(
        "DB_NOT_CONFIGURED",
        "Помощник недоступен: база данных не настроена на сервере.",
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const session = sessionId
      ? await this.prisma.chatSession.findUnique({ where: { id: sessionId } })
      : null;
    if (sessionId && !session) {
      throw new ApiException("SESSION_NOT_FOUND", "Сессия чата не найдена.", HttpStatus.NOT_FOUND);
    }
    const activeSession =
      session ?? (await this.prisma.chatSession.create({ data: { userId: DEMO_USER_ID } }));

    const historyLimit = this.config.env.AI_HISTORY_MESSAGE_LIMIT;
    const history = await this.prisma.chatMessage.findMany({
      where: { sessionId: activeSession.id },
      orderBy: { createdAt: "asc" },
      take: historyLimit,
    });

    await this.prisma.chatMessage.create({
      data: { sessionId: activeSession.id, role: "user", content: message },
    });

    const ctx: ToolExecutionContext = {
      requestId: getRequestId() ?? "unknown",
      userId: DEMO_USER_ID,
      sessionId: activeSession.id,
      dataMode: this.config.env.BROKER_MODE,
    };
    const aiRequestId = await this.telemetry.startAiRequest("agent");
    ctx.aiRequestId = aiRequestId;
    const startedAt = Date.now();

    // Task 4 §5: DIRECT route — deterministic backend answer, zero model cost.
    const direct = await this.directAnswers.tryAnswer(message, DEMO_USER_ID);
    if (direct) {
      await this.prisma.chatMessage.create({
        data: {
          sessionId: activeSession.id,
          role: "assistant",
          content: direct.answer,
          toolCallsJson: JSON.stringify([]),
        },
      });
      await this.telemetry.finishAiRequest({
        aiRequestId,
        status: "success",
        totalLatencyMs: Date.now() - startedAt,
        modelCallCount: 0,
        toolCallCount: 0,
      });
      this.telemetry.observeAgentRequest("success", 0);
      const diagnostics: AgentDiagnostics = {
        route: "direct",
        cached: false,
        modelCalls: 0,
        retries: 0,
        fallbackUsed: false,
        totalMs: Date.now() - startedAt,
        queueWaitMs: 0,
        costRub: 0,
      };
      return this.buildChatResponse({
        requestId: ctx.requestId,
        sessionId: activeSession.id,
        message: direct.answer,
        dataMode: ctx.dataMode,
        diagnostics,
      });
    }

    // Task 4 §4: agent cache — only for a fresh session turn without any
    // prior history (pure question → pure answer), keyed by normalized
    // message + data mode + prompt version. Cached answers are informational
    // by construction (they contained no tools and no pending actions).
    const isFreshTurn = history.length === 0;
    let agentCacheKey: string | null = null;
    if (isFreshTurn) {
      agentCacheKey = hashKey(
        "agent-chat",
        message.trim().toLowerCase(),
        ctx.dataMode,
        AGENT_PROMPT_VERSION,
      );
      const hit = caches.agent.get<{ message: string; cachedAt: string }>(agentCacheKey);
      if (hit) {
        this.telemetry.observeCache("agent", true);
        await this.telemetry.finishAiRequest({
          aiRequestId,
          status: "success",
          totalLatencyMs: Date.now() - startedAt,
          modelCallCount: 0,
          toolCallCount: 0,
        });
        this.telemetry.observeAgentRequest("success", 0);
        await this.prisma.chatMessage.create({
          data: {
            sessionId: activeSession.id,
            role: "assistant",
            content: hit.value.message,
            toolCallsJson: JSON.stringify([]),
          },
        });
        const diagnostics: AgentDiagnostics = {
          route: "cache",
          cached: true,
          cachedAt: hit.meta.createdAt,
          modelCalls: 0,
          retries: 0,
          fallbackUsed: false,
          totalMs: Date.now() - startedAt,
          queueWaitMs: 0,
          costRub: 0,
        };
        return this.buildChatResponse({
          requestId: ctx.requestId,
          sessionId: activeSession.id,
          message: hit.value.message,
          dataMode: ctx.dataMode,
          diagnostics,
        });
      }
      this.telemetry.observeCache("agent", false);
    }

    const conversation: AgentChatMessage[] = [
      {
        role: "system",
        content: `${AGENT_SYSTEM_PROMPT}\n\nКонтекст: режим данных — ${ctx.dataMode}; сегодня ${new Date().toISOString().slice(0, 10)}; id сессии ${activeSession.id}.`,
      },
      ...history.map((m) => ({
        role: m.role === "user" ? ("user" as const) : ("assistant" as const),
        content: m.content,
      })),
      { role: "user", content: message },
    ];

    const toolSpecs = this.tools.listForProvider();
    const summaries: AgentToolCallSummary[] = [];
    let pendingAction: PendingAction | null = null;
    let finalText: string | null = null;
    let iterations = 0;
    const counters = { llmCalls: 0, retries: 0, fallbackUsed: false, queueWaitMs: 0, costRub: 0 };
    const loopResults = new Map<string, unknown>();

    for (let i = 0; i < this.config.env.AGENT_MAX_ITERATIONS; i++) {
      if (Date.now() - startedAt > this.config.env.AGENT_TIMEOUT_MS) {
        finalText =
          "Не удалось завершить обработку за отведённое время. Ответ мог быть неполным — попробуйте переформулировать запрос или повторить позже.";
        break;
      }
      iterations = i + 1;
      let completion: AgentCompletion;
      try {
        completion = await this.chatWithTelemetry(conversation, toolSpecs, {
          aiRequestId,
          iteration: i,
          counters,
        });
      } catch (err) {
        await this.telemetry.finishAiRequest({
          aiRequestId,
          status: "error",
          totalLatencyMs: Date.now() - startedAt,
          modelCallCount: counters.llmCalls,
          toolCallCount: summaries.length,
          errorType: err instanceof AgentLlmError ? err.code : "AGENT_LLM_UNKNOWN",
        });
        this.telemetry.observeAgentRequest("error", iterations);
        throw err;
      }

      if (completion.toolCalls.length === 0) {
        finalText = completion.content?.trim() || "Пустой ответ модели.";
        break;
      }

      // Record the assistant turn with its tool calls.
      conversation.push({
        role: "assistant",
        content: completion.content ?? null,
        toolCalls: completion.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function" as const,
          function: { name: tc.name, arguments: tc.argumentsJson },
        })),
      });

      let mutationEncountered = false;
      for (const call of completion.toolCalls) {
        const summary = await this.runToolCall(call.id, call.name, call.argumentsJson, ctx, loopResults);
        summaries.push(summary.summary);
        if (summary.pending) {
          mutationEncountered = true;
          pendingAction = summary.pendingAction ?? pendingAction;
        }
        conversation.push({
          role: "tool",
          toolCallId: call.id,
          name: call.name,
          content: JSON.stringify(summary.modelResult),
        });
      }

      if (mutationEncountered) {
        // The mutating action now waits for user confirmation; the model gets
        // a chance to phrase the "awaiting confirmation" message.
        const phrasing = await this.chatWithTelemetry(conversation, toolSpecs, {
          aiRequestId,
          iteration: i,
          counters,
        });
        finalText =
          phrasing.content?.trim() ||
          "Действие подготовлено и ждёт вашего подтверждения.";
        break;
      }
    }

    if (finalText === null) {
      finalText =
        "Не удалось получить окончательный ответ за отведённое число шагов. Попробуйте упростить запрос.";
    }

    await this.prisma.chatMessage.create({
      data: {
        sessionId: activeSession.id,
        role: "assistant",
        content: finalText,
        toolCallsJson: JSON.stringify(summaries),
      },
    });

    await this.telemetry.finishAiRequest({
      aiRequestId,
      status: "success",
      totalLatencyMs: Date.now() - startedAt,
      modelCallCount: counters.llmCalls,
      toolCallCount: summaries.length,
    });
    this.telemetry.observeAgentRequest("success", iterations);

    // Cache only SAFE answers: fresh session, nothing pending, and no live
    // data in play — either no tools at all, or KB-grounded only (the
    // knowledge base is static, so its answers stay valid within the TTL).
    const kbGroundedOnly =
      summaries.length > 0 && summaries.every((t) => t.name === "search_knowledge_base");
    if (
      agentCacheKey !== null &&
      pendingAction === null &&
      (summaries.length === 0 || kbGroundedOnly) &&
      iterations > 0
    ) {
      caches.agent.set(agentCacheKey, { message: finalText, cachedAt: new Date().toISOString() }, this.config.env.AI_CACHE_AGENT_TTL_MS, {
        createdAt: new Date().toISOString(),
      });
    }

    const budgetMode = this.budget.cachedMode();
    const diagnostics: AgentDiagnostics = {
      route: counters.fallbackUsed ? "fallback" : "standard",
      cached: false,
      modelCalls: counters.llmCalls,
      retries: counters.retries,
      fallbackUsed: counters.fallbackUsed,
      totalMs: Date.now() - startedAt,
      queueWaitMs: counters.queueWaitMs,
      costRub: Number(counters.costRub.toFixed(4)),
      ...(budgetMode ? { budgetMode } : {}),
    };
    return this.buildChatResponse({
      requestId: ctx.requestId,
      sessionId: activeSession.id,
      message: finalText,
      pendingAction,
      toolCalls: summaries,
      dataMode: ctx.dataMode,
      model: this.llm.model,
      iterations,
      diagnostics,
    });
  }

  /** Optional diagnostics included only when present (backward compatible). */
  private buildChatResponse(base: {
    requestId: string;
    sessionId: string;
    message: string;
    pendingAction?: PendingAction | null;
    toolCalls?: AgentToolCallSummary[];
    dataMode: DataMode;
    model?: string;
    iterations?: number;
    diagnostics?: AgentDiagnostics;
  }): AgentChatResponse {
    return {
      requestId: base.requestId,
      sessionId: base.sessionId,
      message: base.message,
      pendingAction: base.pendingAction ?? null,
      toolCalls: base.toolCalls ?? [],
      dataMode: base.dataMode,
      model: base.model ?? "direct",
      iterations: base.iterations ?? 0,
      ...(base.diagnostics ? { diagnostics: base.diagnostics } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Confirm / cancel
  // ---------------------------------------------------------------------------

  async confirm(actionId: string): Promise<AgentActionResponse> {
    const action = await this.prisma.pendingAction.findUnique({ where: { id: actionId } });
    if (!action || action.userId !== DEMO_USER_ID) {
      throw new ApiException("ACTION_NOT_FOUND", "Действие не найдено.", HttpStatus.NOT_FOUND);
    }
    if (action.status === "executed") {
      // Idempotent: re-confirm never duplicates the operation.
      return {
        requestId: getRequestId() ?? "unknown",
        actionId,
        tool: action.tool,
        status: "already_executed",
        message: "Действие уже было выполнено ранее.",
        agentMessage: this.storedAgentMessage(action) ?? "Действие уже было выполнено ранее.",
        result: this.parseJson(action.resultJson),
      };
    }
    if (action.status !== "pending") {
      throw new ApiException(
        "ACTION_NOT_PENDING",
        `Действие нельзя подтвердить: статус «${action.status}».`,
        HttpStatus.CONFLICT,
      );
    }
    if (action.expiresAt.getTime() < Date.now()) {
      await this.prisma.pendingAction.update({
        where: { id: action.id },
        data: { status: "expired" },
      });
      throw new ApiException(
        "ACTION_EXPIRED",
        "Срок подтверждения истёк (5 минут). Попросите помощника повторить действие.",
        HttpStatus.CONFLICT,
      );
    }

    // Atomic claim: exactly one confirm call wins (double-confirm protection).
    const claim = await this.prisma.pendingAction.updateMany({
      where: { id: action.id, status: "pending" },
      data: { status: "executing" },
    });
    if (claim.count === 0) {
      const current = await this.prisma.pendingAction.findUnique({ where: { id: action.id } });
      if (current?.status === "executed") {
        return {
          requestId: getRequestId() ?? "unknown",
          actionId,
          tool: current.tool,
          status: "already_executed",
          message: "Действие уже было выполнено ранее.",
          agentMessage: this.storedAgentMessage(current) ?? "Действие уже было выполнено ранее.",
          result: this.parseJson(current.resultJson),
        };
      }
      throw new ApiException(
        "ACTION_NOT_PENDING",
        `Действие уже обработано: статус «${current?.status ?? "unknown"}».`,
        HttpStatus.CONFLICT,
      );
    }

    try {
      const result = await this.executePendingAction(action);
      const agentMessage = await this.finalizeAfterAction(action, result, true);
      await this.prisma.pendingAction.update({
        where: { id: action.id },
        data: {
          status: "executed",
          resultJson: JSON.stringify(result),
          executedAt: new Date(),
        },
      });
      return {
        requestId: getRequestId() ?? "unknown",
        actionId,
        tool: action.tool,
        status: "executed",
        message: "Действие выполнено.",
        agentMessage,
        result: result as Record<string, unknown>,
      };
    } catch (err) {
      const errorText = err instanceof Error ? err.message : String(err);
      await this.prisma.pendingAction.update({
        where: { id: action.id },
        data: { status: "failed", error: errorText },
      });
      const agentMessage =
        "Не удалось выполнить действие. Ничего не изменилось — сообщаю об этом честно. Попробуйте повторить запрос позже.";
      return {
        requestId: getRequestId() ?? "unknown",
        actionId,
        tool: action.tool,
        status: "executed",
        message: agentMessage,
        agentMessage,
        result: { ok: false, error: errorText },
      };
    }
  }

  async cancel(actionId: string): Promise<AgentActionResponse> {
    const action = await this.prisma.pendingAction.findUnique({ where: { id: actionId } });
    if (!action || action.userId !== DEMO_USER_ID) {
      throw new ApiException("ACTION_NOT_FOUND", "Действие не найдено.", HttpStatus.NOT_FOUND);
    }
    const claim = await this.prisma.pendingAction.updateMany({
      where: { id: action.id, status: "pending" },
      data: { status: "cancelled" },
    });
    if (claim.count === 0) {
      const current = await this.prisma.pendingAction.findUnique({ where: { id: action.id } });
      throw new ApiException(
        "ACTION_NOT_PENDING",
        `Действие нельзя отменить: статус «${current?.status ?? "unknown"}».`,
        HttpStatus.CONFLICT,
      );
    }
    const message = "Действие отменено. Ничего не выполнено.";
    let agentMessage = message;
    try {
      agentMessage = await this.finalizeAfterAction(action, { cancelled: true }, false);
    } catch {
      // Deterministic fallback is already correct for cancellations.
    }
    return {
      requestId: getRequestId() ?? "unknown",
      actionId,
      tool: action.tool,
      status: "cancelled",
      message,
      agentMessage,
      result: null,
    };
  }

  /** Lazily expires pending actions whose TTL passed. */
  async expireStale(): Promise<void> {
    await this.prisma.pendingAction.updateMany({
      where: { status: "pending", expiresAt: { lt: new Date() } },
      data: { status: "expired" },
    });
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  /**
   * One gateway call with full AI telemetry (success and failure). Task 4:
   * retries/timeouts/fallback live inside the AI Gateway (AI_MAX_RETRIES),
   * so this method performs exactly one logical call and surfaces the
   * per-call diagnostics (attempts, fallback, queue wait) to the caller.
   */
  private async chatWithTelemetry(
    conversation: AgentChatMessage[],
    toolSpecs: AgentToolSpec[] | undefined,
    opts: {
      aiRequestId: string | null;
      iteration: number;
      counters: { llmCalls: number; retries: number; fallbackUsed: boolean; queueWaitMs: number; costRub: number };
    },
  ): Promise<AgentCompletion> {
    const startedAt = Date.now();
    try {
      const completion = await this.llm.chat(conversation, toolSpecs, {
        aiRequestId: opts.aiRequestId,
      });
      opts.counters.llmCalls++;
      opts.counters.retries += Math.max(completion.attempts - 1, 0);
      opts.counters.fallbackUsed = opts.counters.fallbackUsed || completion.fallbackUsed;
      opts.counters.queueWaitMs = Math.max(opts.counters.queueWaitMs, completion.queueWaitMs);
      opts.counters.costRub += completion.costRub ?? 0;
      await this.telemetry.recordModelCall({
        aiRequestId: opts.aiRequestId,
        provider: "openai-compatible",
        model: completion.model,
        callType: "agent",
        inputTokens: completion.usage?.promptTokens ?? null,
        outputTokens: completion.usage?.completionTokens ?? null,
        cachedTokens: completion.usage?.cachedTokens ?? null,
        latencyMs: completion.latencyMs,
        status: "success",
        attempt: completion.attempts,
        agentIteration: opts.iteration,
      });
      return completion;
    } catch (err) {
      opts.counters.llmCalls++;
      const code = err instanceof AgentLlmError ? err.code : "AGENT_LLM_UNKNOWN";
      await this.telemetry.recordModelCall({
        aiRequestId: opts.aiRequestId,
        provider: "openai-compatible",
        model: this.llm.model,
        callType: "agent",
        latencyMs: Date.now() - startedAt,
        status: "error",
        errorType: code,
        errorMessage: sanitizeAiError(err),
        attempt: 1,
        agentIteration: opts.iteration,
      });
      throw err;
    }
  }

  private storedAgentMessage(action: PendingActionRow): string | null {
    const result = this.parseJson(action.resultJson);
    if (result && typeof result === "object" && "agentMessage" in (result as Record<string, unknown>)) {
      const v = (result as Record<string, unknown>)["agentMessage"];
      if (typeof v === "string") return v;
    }
    return null;
  }

  private parseJson(raw: string | null): Record<string, unknown> | null {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  private async runToolCall(
    callId: string,
    name: string,
    argumentsJson: string,
    ctx: ToolExecutionContext,
    loopResults: Map<string, unknown>,
  ): Promise<{
    summary: AgentToolCallSummary;
    modelResult: unknown;
    pending?: boolean;
    pendingAction?: PendingAction;
  }> {
    const tool = this.tools.get(name);
    const startedAt = Date.now();

    if (!tool) {
      const error = `Неизвестный инструмент «${name}».`;
      await this.logToolCall(name, argumentsJson, false, error, Date.now() - startedAt, ctx, undefined, "tool_not_found");
      return {
        summary: { name, arguments: this.parseArgsJson(argumentsJson), ok: false, error, durationMs: 0 },
        modelResult: { ok: false, error },
      };
    }

    // Validate arguments with the same Zod schema the tool declares.
    let parsedArgs: unknown;
    try {
      parsedArgs = tool.schema.parse(this.parseArgsJson(argumentsJson));
    } catch (err) {
      const error =
        err instanceof z.ZodError
          ? `Некорректные аргументы: ${err.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`
          : `Некорректные аргументы инструмента: ${(err as Error).message}`;
      await this.logToolCall(name, argumentsJson, false, error, Date.now() - startedAt, ctx, undefined, "invalid_args");
      return {
        summary: { name, arguments: this.parseArgsJson(argumentsJson), ok: false, error, durationMs: Date.now() - startedAt },
        modelResult: { ok: false, error },
      };
    }

    // Loop guard: identical tool + arguments served from cache.
    const cacheKey = `${name}:${JSON.stringify(parsedArgs)}`;
    if (loopResults.has(cacheKey)) {
      const cached = loopResults.get(cacheKey);
      const error = "Повторный вызов с теми же аргументами (защита от цикла): возвращён предыдущий результат.";
      await this.logToolCall(name, JSON.stringify(parsedArgs), true, error, Date.now() - startedAt, ctx);
      return {
        summary: {
          name,
          arguments: parsedArgs as Record<string, unknown>,
          ok: true,
          error,
          durationMs: 0,
        },
        modelResult: cached,
      };
    }

    if (tool.mutates) {
      // NEVER execute here — create a PendingAction; execution only in confirm.
      const pending = await this.createPendingAction(tool, parsedArgs, ctx);
      const modelResult = {
        status: "pending_confirmation",
        pendingActionId: pending.id,
        description: pending.description,
        note: "Действие НЕ выполнено и не будет выполнено, пока пользователь не подтвердит его в интерфейсе. Не вызывай этот инструмент повторно.",
      };
      await this.logToolCall(name, JSON.stringify(parsedArgs), true, null, Date.now() - startedAt, ctx, pending.id);
      return {
        summary: {
          name,
          arguments: parsedArgs as Record<string, unknown>,
          ok: true,
          durationMs: Date.now() - startedAt,
          pending: true,
        },
        modelResult,
        pending: true,
        pendingAction: pending,
      };
    }

    try {
      const result = await tool.handler?.(parsedArgs, ctx);
      loopResults.set(cacheKey, result);
      await this.logToolCall(name, JSON.stringify(parsedArgs), true, null, Date.now() - startedAt, ctx);
      return {
        summary: {
          name,
          arguments: parsedArgs as Record<string, unknown>,
          ok: true,
          durationMs: Date.now() - startedAt,
        },
        modelResult: result,
      };
    } catch (err) {
      const error = err instanceof ToolError ? err.message : `Ошибка инструмента: ${(err as Error).message}`;
      await this.logToolCall(name, JSON.stringify(parsedArgs), false, error, Date.now() - startedAt, ctx, undefined, "tool_failed");
      return {
        summary: {
          name,
          arguments: parsedArgs as Record<string, unknown>,
          ok: false,
          error,
          durationMs: Date.now() - startedAt,
        },
        modelResult: { ok: false, error },
      };
    }
  }

  private async createPendingAction(
    tool: AgentTool,
    parsedArgs: unknown,
    ctx: ToolExecutionContext,
  ): Promise<PendingAction> {
    const description = tool.describe?.(parsedArgs) ?? `Выполнить ${tool.name}`;
    const expiresAt = new Date(Date.now() + this.config.env.PENDING_ACTION_TTL_MS);
    const row = await this.prisma.pendingAction.create({
      data: {
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        tool: tool.name,
        argsJson: JSON.stringify(parsedArgs),
        description,
        expiresAt,
      },
    });
    return {
      id: row.id,
      tool: row.tool,
      arguments: parsedArgs as Record<string, unknown>,
      description: row.description,
      expiresAt: row.expiresAt.toISOString(),
    };
  }

  /**
   * Executes the stored mutating action. Called ONLY from the confirm flow —
   * the model cannot reach this path.
   */
  private async executePendingAction(action: PendingActionRow): Promise<unknown> {
    const tool = this.tools.get(action.tool);
    if (!tool?.handler) {
      throw new ToolError(`Инструмент «${action.tool}» не зарегистрирован`);
    }
    const parsedArgs = tool.schema.parse(JSON.parse(action.argsJson));
    const ctx: ToolExecutionContext = {
      requestId: getRequestId() ?? "unknown",
      userId: DEMO_USER_ID,
      sessionId: action.sessionId ?? undefined,
      dataMode: this.config.env.BROKER_MODE,
    };
    const startedAt = Date.now();
    try {
      const result = await tool.handler(parsedArgs, ctx);
      await this.logToolCall(action.tool, action.argsJson, true, null, Date.now() - startedAt, ctx, action.id);
      return result;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      await this.logToolCall(action.tool, action.argsJson, false, error, Date.now() - startedAt, ctx, action.id);
      throw err;
    }
  }

  /** One extra LLM call to phrase the final user-facing message after confirm/cancel. */
  private async finalizeAfterAction(
    action: PendingActionRow,
    outcome: unknown,
    executed: boolean,
  ): Promise<string> {
    const aiRequestId = await this.telemetry.startAiRequest("agent");
    const startedAt = Date.now();
    try {
      const completion = await this.llm.chat(
        [
          { role: "system", content: `${AGENT_SYSTEM_PROMPT}\n\nСейчас ты формулируешь КРАТКОЕ финальное сообщение (1-3 предложения) после результата изменяющего действия. Без вызовов инструментов.` },
          {
            role: "user",
            content:
              `Действие: ${action.description}. ` +
              (executed
                ? `Результат выполнения: ${JSON.stringify(outcome)}. Сообщи пользователю, что действие выполнено и кратко опиши результат.`
                : "Пользователь отменил действие. Коротко подтверди отмену, ничего не выполнялось."),
          },
        ],
        undefined,
      );
      await this.telemetry.recordModelCall({
        aiRequestId,
        provider: "openai-compatible",
        model: completion.model,
        callType: "agent",
        inputTokens: completion.usage?.promptTokens ?? null,
        outputTokens: completion.usage?.completionTokens ?? null,
        cachedTokens: completion.usage?.cachedTokens ?? null,
        latencyMs: completion.latencyMs,
        status: "success",
        attempt: 1,
      });
      await this.telemetry.finishAiRequest({
        aiRequestId,
        status: "success",
        totalLatencyMs: Date.now() - startedAt,
        modelCallCount: 1,
        toolCallCount: 0,
      });
      const text = completion.content?.trim();
      return text && text.length > 0 ? text : (executed ? "Действие выполнено." : "Действие отменено.");
    } catch (err) {
      await this.telemetry.recordModelCall({
        aiRequestId,
        provider: "openai-compatible",
        model: this.llm.model,
        callType: "agent",
        latencyMs: Date.now() - startedAt,
        status: "error",
        errorType: err instanceof AgentLlmError ? err.code : "AGENT_LLM_UNKNOWN",
        errorMessage: sanitizeAiError(err),
        attempt: 1,
      });
      await this.telemetry.finishAiRequest({
        aiRequestId,
        status: "error",
        totalLatencyMs: Date.now() - startedAt,
        modelCallCount: 1,
        toolCallCount: 0,
        errorType: err instanceof AgentLlmError ? err.code : "AGENT_LLM_UNKNOWN",
      });
      if (err instanceof AgentLlmError) {
        this.logger.warn(`finalizeAfterAction LLM fallback: ${err.message}`, "AgentService");
      }
      return executed ? "Действие выполнено." : "Действие отменено. Ничего не выполнено.";
    }
  }

  private async logToolCall(
    toolName: string,
    argsJson: string,
    ok: boolean,
    error: string | null,
    durationMs: number,
    ctx: ToolExecutionContext,
    pendingActionId?: string,
    errorType?: string,
  ): Promise<void> {
    try {
      await this.prisma.toolCallLog.create({
        data: {
          toolName,
          argsJson,
          ok,
          error,
          durationMs,
          requestId: ctx.requestId,
          aiRequestId: ctx.aiRequestId ?? null,
          status: ok ? "success" : "error",
          errorType: ok ? null : (errorType ?? "tool_failed"),
          sessionId: ctx.sessionId,
          pendingActionId,
        },
      });
    } catch (err) {
      this.logger.error(`ToolCallLog write failed: ${(err as Error).message}`, undefined, "AgentService");
    }
    this.telemetry.observeToolCall(toolName, ok ? "success" : "error", durationMs);
  }

  private parseArgsJson(raw: string): Record<string, unknown> {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
}
