import { Module } from "@nestjs/common";
import { PortfolioController } from "./portfolio.controller";
import { PortfolioService } from "./portfolio.service";
import { PortfolioAutoReportService } from "./auto-report.service";
import { MockPortfolioProvider } from "./mock-portfolio.provider";
import { TInvestPortfolioProvider } from "./tinvest/tinvest-portfolio.provider";
import { PriceHistoryService } from "./price-history.service";
import { PORTFOLIO_PROVIDER } from "./portfolio-provider";
import { ConfigService } from "../config/config.service";
import { CoreModule } from "../config/core.module";

@Module({
  imports: [CoreModule],
  controllers: [PortfolioController],
  providers: [
    PortfolioService,
    PortfolioAutoReportService,
    MockPortfolioProvider,
    TInvestPortfolioProvider,
    PriceHistoryService,
    {
      provide: PORTFOLIO_PROVIDER,
      useFactory: (config: ConfigService) => {
        switch (config.env.BROKER_MODE) {
          case "sandbox":
          case "live":
            return new TInvestPortfolioProvider(config);
          case "mock":
          default:
            return new MockPortfolioProvider();
        }
      },
      inject: [ConfigService],
    },
  ],
  exports: [PortfolioService, PortfolioAutoReportService, PriceHistoryService, PORTFOLIO_PROVIDER],
})
export class PortfolioModule {}
