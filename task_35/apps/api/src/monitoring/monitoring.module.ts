import { Module } from "@nestjs/common";
import { PrismaModule } from "../prisma/prisma.module";
import { CoreModule } from "../config/core.module";
import { MonitoringController } from "./monitoring.controller";
import { MonitoringService } from "./monitoring.service";
import { MonitoringOptimizationService } from "./monitoring-optimization.service";
import { MonitoringGuard } from "./monitoring.guard";

/**
 * Internal Monitoring API (task 3, section 4 + task 4 optimization endpoints).
 * The controller is mounted at /internal/monitoring/* (excluded from the
 * /api/v1 global prefix) and is never proxied by Caddy. GatewayModule is
 * @Global, so the budget/breaker services resolve without an import.
 */
@Module({
  imports: [CoreModule, PrismaModule],
  controllers: [MonitoringController],
  providers: [MonitoringService, MonitoringOptimizationService, MonitoringGuard],
})
export class MonitoringModule {}
