import { Module } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { CoreModule } from "./config/core.module";
import { GlobalExceptionFilter } from "./common/exception.filter";
import { PrismaModule } from "./prisma/prisma.module";
import { TelemetryModule } from "./telemetry/telemetry.module";
import { PortfolioModule } from "./portfolio/portfolio.module";
import { GatewayModule } from "./gateway/gateway.module";
import { AiModule } from "./ai/ai.module";
import { AgentModule } from "./agent/agent.module";
import { ScenarioLabModule } from "./scenario-lab/scenario-lab.module";
import { UserListsModule } from "./userlists/userlists.module";
import { MonitoringModule } from "./monitoring/monitoring.module";
import { HealthController } from "./health/health.controller";

@Module({
  imports: [CoreModule, PrismaModule, TelemetryModule, PortfolioModule, GatewayModule, AiModule, AgentModule, ScenarioLabModule, UserListsModule, MonitoringModule],
  controllers: [HealthController],
  providers: [
    {
      provide: APP_FILTER,
      useClass: GlobalExceptionFilter,
    },
  ],
})
export class AppModule {}
