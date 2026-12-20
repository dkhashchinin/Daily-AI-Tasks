import { Global, Module } from "@nestjs/common";
import { CoreModule } from "../config/core.module";
import { PrismaModule } from "../prisma/prisma.module";
import { MetricsService } from "./metrics.service";
import { PricingService } from "./pricing.service";
import { TelemetryService } from "./telemetry.service";
import { MetricsController } from "./metrics.controller";
import { DbUpProbe } from "./db-up.probe";

/**
 * Global telemetry module: pricing, Prometheus metrics and the AI telemetry
 * writer are shared by the analysis service, the agent and the RAG layer.
 */
@Global()
@Module({
  imports: [CoreModule, PrismaModule],
  providers: [MetricsService, PricingService, TelemetryService, DbUpProbe],
  controllers: [MetricsController],
  exports: [MetricsService, PricingService, TelemetryService],
})
export class TelemetryModule {}
