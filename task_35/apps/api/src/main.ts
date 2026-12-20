import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { configureApiApp } from "./create-app";
import { CoreModule } from "./config/core.module";
import { ConfigService } from "./config/config.service";
import { API_VERSION } from "./health/health.controller";

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  const config = app.select(CoreModule).get(ConfigService, { strict: false });

  configureApiApp(app);
  app.enableShutdownHooks();

  await app.listen(config.env.PORT, config.env.HOST);
  process.stdout.write(
    `${JSON.stringify({
      level: "info",
      time: new Date().toISOString(),
      message: `investai-api ${API_VERSION} listening on ${config.env.HOST}:${config.env.PORT}`,
      dataMode: config.env.BROKER_MODE,
    })}\n`,
  );
}

bootstrap().catch((err: unknown) => {
  process.stderr.write(`Failed to bootstrap API: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
