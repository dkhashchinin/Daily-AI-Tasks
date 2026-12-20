import { Controller, Get } from "@nestjs/common";
import { ConfigService } from "../config/config.service";
import type { DataMode } from "@investai/contracts";

export const API_VERSION = "0.1.0";

@Controller("health")
export class HealthController {
  private readonly startedAt = Date.now();

  constructor(private readonly config: ConfigService) {}

  @Get()
  getHealth() {
    const dataMode: DataMode = this.config.env.BROKER_MODE;
    return {
      status: "ok" as const,
      service: "investai-api",
      version: API_VERSION,
      dataMode,
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
      timestamp: new Date().toISOString(),
    };
  }
}
