import { Controller, Get, Header } from "@nestjs/common";
import { MetricsService } from "./metrics.service";

/**
 * Prometheus scrape endpoint (internal compose network only):
 * GET /api/v1/metrics — text/plain exposition of all registered metrics.
 */
@Controller("metrics")
export class MetricsController {
  constructor(private readonly metrics: MetricsService) {}

  @Get()
  @Header("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
  async getMetrics(): Promise<string> {
    return this.metrics.serveMetrics();
  }
}
