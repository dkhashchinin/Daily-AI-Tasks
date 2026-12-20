import { Inject, Injectable } from "@nestjs/common";
import type { Portfolio, PortfolioResponse, PortfolioSummary } from "@investai/contracts";
import type { PortfolioProvider } from "./portfolio-provider";
import { PORTFOLIO_PROVIDER } from "./portfolio-provider";
import { calculatePortfolioSummary } from "@investai/finance";
import { ConfigService } from "../config/config.service";
import { caches } from "../gateway/caches";
import { hashKey } from "../gateway/llm-cache";

/**
 * Portfolio of record with a short TTL cache (task 4 §4): repeated AI
 * requests within the TTL window reuse the same computed summary — both
 * cheaper and consistent with the agent cache keys (data hash).
 */
@Injectable()
export class PortfolioService {
  constructor(
    @Inject(PORTFOLIO_PROVIDER) private readonly provider: PortfolioProvider,
    private readonly config: ConfigService,
  ) {}

  async getPortfolioResponse(): Promise<PortfolioResponse> {
    const key = hashKey("portfolio", this.provider.dataMode);
    const hit = caches.portfolio.get<{ response: PortfolioResponse }>(key);
    if (hit) return hit.value.response;

    const portfolio: Portfolio = await this.provider.getPortfolio();
    const summary: PortfolioSummary = calculatePortfolioSummary(portfolio);
    const response: PortfolioResponse = {
      portfolio,
      summary,
      dataMode: this.provider.dataMode,
      generatedAt: new Date().toISOString(),
    };
    caches.portfolio.set(key, { response }, this.config.env.AI_CACHE_PORTFOLIO_TTL_MS, {
      createdAt: response.generatedAt,
    });
    return response;
  }

  /** Drops the cached portfolio snapshot (used by tests and cache-clear). */
  invalidate(): void {
    caches.portfolio.clear();
  }
}
