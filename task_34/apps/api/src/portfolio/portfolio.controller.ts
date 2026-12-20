import { Controller, Get } from "@nestjs/common";
import { PortfolioService } from "./portfolio.service";
import { PortfolioAutoReportService } from "./auto-report.service";

@Controller("portfolio")
export class PortfolioController {
  constructor(
    private readonly portfolioService: PortfolioService,
    private readonly autoReportService: PortfolioAutoReportService,
  ) {}

  @Get()
  getPortfolio() {
    return this.portfolioService.getPortfolioResponse();
  }

  /** Task 4 §11: deterministic fallback report without any AI. */
  @Get("auto-report")
  getAutoReport() {
    return this.autoReportService.generate();
  }
}
