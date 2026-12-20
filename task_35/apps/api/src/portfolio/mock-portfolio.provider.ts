import { Injectable } from "@nestjs/common";
import type { Portfolio } from "@investai/contracts";
import type { PortfolioProvider } from "./portfolio-provider";
import { DEMO_PORTFOLIO } from "./mock-portfolio.data";

@Injectable()
export class MockPortfolioProvider implements PortfolioProvider {
  readonly dataMode = "mock" as const;

  async getPortfolio(): Promise<Portfolio> {
    return DEMO_PORTFOLIO;
  }
}
