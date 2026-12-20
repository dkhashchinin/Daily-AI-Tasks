import { Global, Module } from "@nestjs/common";
import { BudgetService } from "./budget.service";
import { UserLimitsService } from "./user-limits.service";
import { ModelRouter } from "./model-router";
import { DirectAnswersService } from "./direct-answers.service";
import { GatewayChatClient } from "./gateway-chat.client";
import { CoreModule } from "../config/core.module";
import { PrismaModule } from "../prisma/prisma.module";
import { PortfolioModule } from "../portfolio/portfolio.module";

export { caches, coalescer } from "./caches";

/**
 * Global AI Gateway module (task 4): budget ledger, per-user limits, model
 * router, direct answers and the gateway chat client are shared by the
 * analysis endpoint, the agent loop, RAG and monitoring.
 */
@Global()
@Module({
  // TelemetryModule is @Global: MetricsService/PricingService/TelemetryService
  // are available everywhere; CoreModule provides ConfigService/StructuredLogger.
  imports: [CoreModule, PrismaModule, PortfolioModule],
  providers: [
    BudgetService,
    UserLimitsService,
    ModelRouter,
    DirectAnswersService,
    GatewayChatClient,
  ],
  exports: [
    BudgetService,
    UserLimitsService,
    ModelRouter,
    DirectAnswersService,
    GatewayChatClient,
  ],
})
export class GatewayModule {}
