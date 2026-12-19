import { Module } from "@nestjs/common";
import { PrismaModule } from "../prisma/prisma.module";
import { CoreModule } from "../config/core.module";
import { MonitoringController } from "./monitoring.controller";
import { MonitoringService } from "./monitoring.service";
import { MonitoringGuard } from "./monitoring.guard";

/**
 * Internal Monitoring API (task 3, section 4). The controller is mounted at
 * /internal/monitoring/* (excluded from the /api/v1 global prefix) and is
 * never proxied by Caddy.
 */
@Module({
  imports: [CoreModule, PrismaModule],
  controllers: [MonitoringController],
  providers: [MonitoringService, MonitoringGuard],
})
export class MonitoringModule {}
