import { Inject, Injectable } from "@nestjs/common";
import {
  DEFAULT_ANALYSIS_QUESTION,
  PortfolioAnalysisResponseSchema,
  PortfolioAnalysisSchema,
  type PortfolioAnalysisResponse,
} from "@investai/contracts";
import { AiError, AI_PROVIDER, type AiProvider } from "./ai.types";
import { PortfolioService } from "../portfolio/portfolio.service";
import { ConfigService } from "../config/config.service";
import { TelemetryService } from "../telemetry/telemetry.service";
import { getRequestId } from "../common/request-context";
import { ApiException } from "../common/api-exception";
import { HttpStatus } from "@nestjs/common";
import { UserLimitsService } from "../gateway/user-limits.service";
import { ModelRouter } from "../gateway/model-router";
import { caches, coalescer } from "../gateway/caches";
import { hashKey } from "../gateway/llm-cache";
import type { CacheEntryMeta } from "../gateway/llm-cache";
import { DEMO_USER_ID } from "../demo-user";

/** Bumped on prompt/analysis-contract changes → invalidates cache keys. */
const ANALYSIS_PROMPT_VERSION = "v2-task4";

function extractJson(content: string): unknown {
  const trimmed = content.trim();
  const withoutFence = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  const candidates = [withoutFence, trimmed];
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try next candidate
    }
  }
  const first = withoutFence.indexOf("{");
  const last = withoutFence.lastIndexOf("}");
  if (first !== -1 && last > first) {
    try {
      return JSON.parse(withoutFence.slice(first, last + 1));
    } catch {
      // fall through
    }
  }
  throw new AiError("AI_INVALID_RESPONSE", "Model output is not valid JSON");
}

/**
 * Stable cache key for an analysis: normalized question + backend-computed
 * data hash + data mode + prompt version. The data hash guarantees a cached
 * analysis is never served for different portfolio data.
 */
function analysisCacheKey(question: string, payload: Record<string, unknown>, dataMode: string): string {
  return hashKey("analysis", question.trim().toLowerCase(), dataMode, ANALYSIS_PROMPT_VERSION, JSON.stringify(payload.summary), JSON.stringify(payload.portfolio));
}

@Injectable()
export class AiAnalysisService {
  constructor(
    @Inject(AI_PROVIDER) private readonly aiProvider: AiProvider,
    private readonly portfolioService: PortfolioService,
    private readonly config: ConfigService,
    private readonly telemetry: TelemetryService,
    private readonly limits: UserLimitsService,
    private readonly router: ModelRouter,
  ) {}

  async analyze(question: string | undefined, refresh = false): Promise<PortfolioAnalysisResponse> {
    // Task 4 §7: per-user limits apply to every AI entry point.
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
      return await this.analyzeInner(question, refresh);
    } finally {
      this.limits.complete(userKey);
    }
  }

  private async analyzeInner(question: string | undefined, refresh: boolean): Promise<PortfolioAnalysisResponse> {
    const resolvedQuestion = question?.trim() || DEFAULT_ANALYSIS_QUESTION;
    const portfolioResponse = await this.portfolioService.getPortfolioResponse();

    /**
     * The model receives money in WHOLE currency units (rubles), never in
     * integer minor units (kopecks) — otherwise it misreads amounts by 100x.
     */
    const money = (m: { amountMinor: number; currency: string }) => ({
      amount: m.amountMinor / 100,
      currency: m.currency,
    });
    const p = portfolioResponse;
    // Task 4 §6: compact payload. summary.positions already carries per-position
    // metrics (quantity, sector, prices included), so the duplicated
    // portfolio.positions block is dropped (~35% fewer prompt chars).
    const payload = {
      question: resolvedQuestion,
      unitsNote:
        "Все денежные суммы указаны в целых единицах валюты (рублях), с двумя знаками после запятой — НЕ в копейках.",
      portfolio: {
        name: p.portfolio.name,
        currency: p.portfolio.currency,
      },
      summary: {
        totalValue: money(p.summary.totalValue),
        investedValue: money(p.summary.investedValue),
        profitOrLoss: money(p.summary.profitOrLoss),
        profitOrLossPercent: p.summary.profitOrLossPercent,
        positionsCount: p.summary.positionsCount,
        largestPositionWeightPercent: p.summary.largestPositionWeightPercent,
        top3PositionsWeightPercent: p.summary.top3PositionsWeightPercent,
        assetAllocation: p.summary.assetAllocation.map((a) => ({
          label: a.label,
          weightPercent: a.weightPercent,
          value: money(a.value),
        })),
        sectorAllocation: p.summary.sectorAllocation.map((a) => ({
          label: a.label,
          weightPercent: a.weightPercent,
          value: money(a.value),
        })),
        positions: p.summary.positions.map((m) => ({
          ticker: m.ticker,
          name: m.name,
          assetType: m.assetType,
          sector: m.sector,
          quantity: m.quantity,
          averagePrice: money(m.averagePrice),
          currentPrice: money(m.currentPrice),
          marketValue: money(m.marketValue),
          investedValue: money(m.investedValue),
          profitOrLoss: money(m.profitOrLoss),
          profitOrLossPercent: m.profitOrLossPercent,
          weightPercent: m.weightPercent,
        })),
      },
    };

    const key = analysisCacheKey(resolvedQuestion, payload, portfolioResponse.dataMode);

    // Task 4 §4: response cache + singleflight coalescing (refresh=true reads
    // past the cache but still respects limits/budget).
    if (!refresh) {
      const hit = caches.analysis.get<{ response: PortfolioAnalysisResponse }>(key);
      if (hit) {
        this.telemetry.observeCache("analysis", true);
        const cached = hit.value.response;
        return { ...cached, cached: true, cachedAt: hit.meta.createdAt };
      }
      this.telemetry.observeCache("analysis", false);
      const joined = coalescer.run(`analysis:${key}`, () => this.generate(resolvedQuestion, payload, portfolioResponse.dataMode));
      if (joined.coalesced) this.telemetry.observeCoalesced("analysis");
      return joined.promise;
    }
    return this.generate(resolvedQuestion, payload, portfolioResponse.dataMode);
  }

  private async generate(
    resolvedQuestion: string,
    payload: Record<string, unknown>,
    dataMode: "mock" | "sandbox" | "live",
  ): Promise<PortfolioAnalysisResponse> {
    const key = analysisCacheKey(resolvedQuestion, payload, dataMode);
    // Task 4 §5: model routing (standard vs economy by budget mode).
    const route = this.router.routeForNoToolCall();
    this.telemetry.observeRoute(route.route);

    const aiRequestId = await this.telemetry.startAiRequest("analysis");
    const requestStartedAt = Date.now();
    let completion: Awaited<ReturnType<typeof this.aiProvider.completeAnalysis>>;
    try {
      completion = await this.aiProvider.completeAnalysis({
        question: resolvedQuestion,
        payload,
        route: route.route,
        modelOverride: route.route === "economy" ? route.model : undefined,
      });
    } catch (err) {
      // Task 4 §11 graceful degradation: serve the (possibly stale) cached
      // analysis instead of a hard failure when AI is unavailable.
      const stale = caches.analysis.getStale<{ response: PortfolioAnalysisResponse }>(key);
      if (stale) {
        this.telemetry.observeCache("analysis-stale", true);
        const response = {
          ...stale.value.response,
          cached: true,
          cachedAt: stale.meta.createdAt,
        };
        return response;
      }
      const errorType = err instanceof AiError ? err.code : "AI_UNKNOWN";
      await this.telemetry.recordModelCall({
        aiRequestId,
        provider: "openai-compatible",
        model: this.aiProvider.model,
        callType: "analysis",
        latencyMs: Date.now() - requestStartedAt,
        status: "error",
        errorType,
        errorMessage: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
        attempt: 1,
      });
      await this.telemetry.finishAiRequest({
        aiRequestId,
        status: "error",
        totalLatencyMs: Date.now() - requestStartedAt,
        modelCallCount: 1,
        toolCallCount: 0,
        errorType,
      });
      throw err;
    }

    const recorded = await this.telemetry.recordModelCall({
      aiRequestId,
      provider: "openai-compatible",
      model: completion.model,
      callType: "analysis",
      inputTokens: completion.usage?.promptTokens ?? null,
      outputTokens: completion.usage?.completionTokens ?? null,
      cachedTokens: completion.usage?.cachedTokens ?? null,
      latencyMs: completion.latencyMs,
      status: "success",
      attempt: completion.attempts ?? 1,
    });

    const raw = extractJson(completion.content);
    const analysis = PortfolioAnalysisSchema.safeParse(raw);
    if (!analysis.success) {
      const errorType = "AI_INVALID_RESPONSE";
      await this.telemetry.finishAiRequest({
        aiRequestId,
        status: "error",
        totalLatencyMs: Date.now() - requestStartedAt,
        modelCallCount: 1,
        toolCallCount: 0,
        errorType,
      });
      throw new AiError(
        errorType,
        `Model output does not match the contract: ${analysis.error.issues[0]?.message ?? "unknown"}`,
      );
    }

    await this.telemetry.finishAiRequest({
      aiRequestId,
      status: "success",
      totalLatencyMs: Date.now() - requestStartedAt,
      modelCallCount: 1,
      toolCallCount: 0,
      totalCostRub: recorded?.cost.costTotalRub ?? null,
    });

    const result: PortfolioAnalysisResponse = {
      requestId: getRequestId() ?? "unknown",
      generatedAt: new Date().toISOString(),
      dataMode,
      model: completion.model,
      latencyMs: completion.latencyMs,
      usage: completion.usage,
      analysis: analysis.data,
    };
    const validated = PortfolioAnalysisResponseSchema.parse(result);
    const meta: CacheEntryMeta = { createdAt: result.generatedAt };
    caches.analysis.set(key, { response: validated }, this.config.env.AI_CACHE_ANALYSIS_TTL_MS, meta);
    return validated;
  }
}
