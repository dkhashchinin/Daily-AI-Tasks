import { INestApplication } from "@nestjs/common";
import { json, urlencoded } from "express";
import { CoreModule } from "./config/core.module";
import { ConfigService } from "./config/config.service";
import { StructuredLogger } from "./common/logger";
import { GlobalExceptionFilter } from "./common/exception.filter";
import {
  resolveRequestSource,
  resolveRequestId,
  runWithRequestContext,
} from "./common/request-context";
import { MetricsService } from "./telemetry/metrics.service";
import { TelemetryModule } from "./telemetry/telemetry.module";
import { httpMetricsMiddleware } from "./telemetry/http-metrics.middleware";

export const BODY_LIMIT = "64kb";

function requestContextMiddleware(req: unknown, res: { setHeader: (k: string, v: string) => void }, next: () => void): void {
  const headers = (req as { headers?: Record<string, unknown> }).headers ?? {};
  const requestId = resolveRequestId(headers["x-request-id"]);
  const source = resolveRequestSource(headers["x-client"]);
  res.setHeader("x-request-id", requestId);
  runWithRequestContext(requestId, next, source);
}

/**
 * Applies the pipeline shared between main.ts bootstrap and the integration
 * test harness, so tests exercise the same request handling as production.
 */
export function configureApiApp(app: INestApplication): void {
  app.setGlobalPrefix("api/v1", {
    // Internal Monitoring API (task 3, section 4) is mounted at its own
    // /internal/monitoring/* paths — never under the public /api/v1 prefix,
    // and never proxied by Caddy.
    exclude: ["internal/monitoring/(.*)"],
  });
  app.use(json({ limit: BODY_LIMIT }));
  app.use(urlencoded({ extended: false, limit: BODY_LIMIT }));
  app.use(requestContextMiddleware);
  const metrics = app.select(TelemetryModule).get(MetricsService, { strict: false });
  app.use(httpMetricsMiddleware(metrics));

  const logger = app.select(CoreModule).get(StructuredLogger, { strict: false });
  const config = app.select(CoreModule).get(ConfigService, { strict: false });

  app.useLogger(logger);
  app.useGlobalFilters(new GlobalExceptionFilter(logger));

  app.enableCors({
    origin: config.env.PUBLIC_WEB_URL ? [config.env.PUBLIC_WEB_URL] : true,
  });

  if (config.isProduction) {
    const expressApp = app.getHttpAdapter().getInstance() as { set: (key: string, value: unknown) => void };
    expressApp.set("trust proxy", 1);
  }
}
