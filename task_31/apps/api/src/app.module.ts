import { Module } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { CoreModule } from "./config/core.module";
import { GlobalExceptionFilter } from "./common/exception.filter";
import { PortfolioModule } from "./portfolio/portfolio.module";
import { AiModule } from "./ai/ai.module";
import { HealthController } from "./health/health.controller";

@Module({
  imports: [CoreModule, PortfolioModule, AiModule],
  controllers: [HealthController],
  providers: [
    {
      provide: APP_FILTER,
      useClass: GlobalExceptionFilter,
    },
  ],
})
export class AppModule {}
