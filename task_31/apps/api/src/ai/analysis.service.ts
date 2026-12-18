import { Inject, Injectable } from "@nestjs/common";
import {
  DEFAULT_ANALYSIS_QUESTION,
  PortfolioAnalysisResponseSchema,
  PortfolioAnalysisSchema,
  type PortfolioAnalysisResponse,
} from "@investai/contracts";
import { AiError, AI_PROVIDER, type AiProvider } from "./ai.types";
import { PortfolioService } from "../portfolio/portfolio.service";
import { getRequestId } from "../common/request-context";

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

@Injectable()
export class AiAnalysisService {
  constructor(
    @Inject(AI_PROVIDER) private readonly aiProvider: AiProvider,
    private readonly portfolioService: PortfolioService,
  ) {}

  async analyze(question: string | undefined): Promise<PortfolioAnalysisResponse> {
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
    const payload = {
      question: resolvedQuestion,
      unitsNote:
        "Все денежные суммы указаны в целых единицах валюты (рублях), с двумя знаками после запятой — НЕ в копейках.",
      portfolio: {
        name: p.portfolio.name,
        currency: p.portfolio.currency,
        isDemo: p.portfolio.isDemo,
        positions: p.portfolio.positions.map((pos) => ({
          ticker: pos.ticker,
          name: pos.name,
          assetType: pos.assetType,
          sector: pos.sector,
          quantity: pos.quantity,
          averagePrice: money(pos.averagePrice),
          currentPrice: money(pos.currentPrice),
        })),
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

    const completion = await this.aiProvider.completeAnalysis({ question: resolvedQuestion, payload });

    const raw = extractJson(completion.content);
    const analysis = PortfolioAnalysisSchema.safeParse(raw);
    if (!analysis.success) {
      throw new AiError(
        "AI_INVALID_RESPONSE",
        `Model output does not match the contract: ${analysis.error.issues[0]?.message ?? "unknown"}`,
      );
    }

    const result: PortfolioAnalysisResponse = {
      requestId: getRequestId() ?? "unknown",
      generatedAt: new Date().toISOString(),
      dataMode: portfolioResponse.dataMode,
      model: completion.model,
      latencyMs: completion.latencyMs,
      usage: completion.usage,
      analysis: analysis.data,
    };
    const validated = PortfolioAnalysisResponseSchema.parse(result);
    return validated;
  }
}
