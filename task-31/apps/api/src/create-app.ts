import { INestApplication } from "@nestjs/common";
import { json, urlencoded } from "express";
import { CoreModule } from "./config/core.module";
import { ConfigService } from "./config/config.service";
import { StructuredLogger } from "./common/logger";
import { GlobalExceptionFilter } from "./common/exception.filter";
import { resolveRequestId, runWithRequestContext } from "./common/request-context";

export const BODY_LIMIT = "64kb";

function requestContextMiddleware(req: unknown, res: { setHeader: (k: string, v: string) => void }, next: () => void): void {
  const headerValue = (req as { headers?: Record<string, unknown> }).headers?.["x-request-id"];
  const requestId = resolveRequestId(headerValue);
  res.setHeader("x-request-id", requestId);
  runWithRequestContext(requestId, next);
}

/**
 * Applies the pipeline shared between main.ts bootstrap and the integration
 * test harness, so tests exercise the same request handling as production.
 */
export function configureApiApp(app: INestApplication): void {
  app.setGlobalPrefix("api/v1");
  app.use(json({ limit: BODY_LIMIT }));
  app.use(urlencoded({ extended: false, limit: BODY_LIMIT }));
  app.use(requestContextMiddleware);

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
