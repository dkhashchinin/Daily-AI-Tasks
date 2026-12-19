import { Inject, Injectable } from "@nestjs/common";
import type { Portfolio, PortfolioResponse, PortfolioSummary } from "@investai/contracts";
import type { PortfolioProvider } from "./portfolio-provider";
import { PORTFOLIO_PROVIDER } from "./portfolio-provider";
import { calculatePortfolioSummary } from "@investai/finance";

@Injectable()
export class PortfolioService {
  constructor(@Inject(PORTFOLIO_PROVIDER) private readonly provider: PortfolioProvider) {}

  async getPortfolioResponse(): Promise<PortfolioResponse> {
    const portfolio: Portfolio = await this.provider.getPortfolio();
    const summary: PortfolioSummary = calculatePortfolioSummary(portfolio);
    return {
      portfolio,
      summary,
      dataMode: this.provider.dataMode,
      generatedAt: new Date().toISOString(),
    };
  }
}
