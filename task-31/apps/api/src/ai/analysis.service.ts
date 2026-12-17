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

    const payload = {
      question: resolvedQuestion,
      portfolio: {
        name: portfolioResponse.portfolio.name,
        currency: portfolioResponse.portfolio.currency,
        isDemo: portfolioResponse.portfolio.isDemo,
        positions: portfolioResponse.portfolio.positions.map((p) => ({
          ticker: p.ticker,
          name: p.name,
          assetType: p.assetType,
          sector: p.sector,
          quantity: p.quantity,
          averagePrice: p.averagePrice,
          currentPrice: p.currentPrice,
        })),
      },
      summary: portfolioResponse.summary,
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
