import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { MetricsService } from "./metrics.service";
import { StructuredLogger } from "../common/logger";

const PROBE_INTERVAL_MS = 15_000;

/**
 * Periodic PostgreSQL probe (SELECT 1) that feeds the investai_db_up gauge.
 * Prometheus alert PostgresDown fires when the gauge stays 0 for 30s
 * (task 3, section 8) without needing a postgres exporter.
 */
@Injectable()
export class DbUpProbe implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: MetricsService,
    private readonly logger: StructuredLogger,
  ) {}

  onModuleInit(): void {
    void this.probe();
    this.timer = setInterval(() => void this.probe(), PROBE_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async probe(): Promise<void> {
    if (!this.prisma.databaseConfigured) {
      this.metrics.setDbUp(false);
      return;
    }
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      this.metrics.setDbUp(true);
    } catch (err) {
      this.metrics.setDbUp(false);
      this.logger.warn(`db probe failed: ${(err as Error).message}`, "DbUpProbe");
    }
  }
}
