import http from "node:http";
import { loadObserverConfig } from "./config";
import { Logger } from "./logger";
import { ObserverMetrics } from "./metrics";
import { PrometheusClient } from "./prometheus";
import { TelegramClient } from "./telegram";
import { collectSummary, DEFAULT_QUERIES, formatSummary } from "./summary";
import { AlertProcessor, type AlertmanagerPayload } from "./alerts";

const SHUTDOWN_TIMEOUT_MS = 10_000;

class Observer {
  readonly config = loadObserverConfig();
  readonly logger = new Logger(this.config.logLevel);
  readonly metrics = new ObserverMetrics();
  readonly prom = new PrometheusClient(this.config.promUrl, this.logger);
  readonly telegram = new TelegramClient(
    this.config.telegramBotToken,
    this.config.telegramChatId,
    this.logger,
  );
  readonly alerts = new AlertProcessor(this.telegram, this.metrics, this.logger);

  private server?: http.Server;
  private timer?: NodeJS.Timeout;
  private shuttingDown = false;

  async runSummaryCycle(reason: string): Promise<void> {
    if (this.shuttingDown) return;
    try {
      const snapshot = await collectSummary(
        this.prom,
        DEFAULT_QUERIES,
        this.config.dailyBudgetRub,
      );
      const text = formatSummary(snapshot);
      const status = await this.telegram.sendMessage(text);
      this.metrics.summariesSent.labels(status).inc();
      this.logger.info(
        "summary",
        `${reason}: summary sent (${status})`,
        { errors: snapshot.errors, budgetWarning: snapshot.budgetWarning },
      );
    } catch (err) {
      this.metrics.summariesSent.labels("error").inc();
      this.logger.error(
        "summary",
        `${reason}: failed`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  scheduleSummaries(): void {
    const firstDelayMs = 10_000;
    const intervalMs = this.config.intervalMinutes * 60_000;
    this.timer = setTimeout(() => {
      void this.runSummaryCycle("scheduled");
      this.timer = setInterval(() => {
        void this.runSummaryCycle("scheduled");
      }, intervalMs);
      this.timer.unref();
    }, firstDelayMs);
    this.timer.unref();
  }

  private handleWebhookRequest(
    req: http.IncomingMessage,
    body: string,
    res: http.ServerResponse,
  ): void {
    if (
      this.config.webhookToken.length > 0 &&
      req.headers.authorization !== `Bearer ${this.config.webhookToken}`
    ) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("unauthorized");
      this.metrics.alertEvents.labels("unauthorized").inc();
      return;
    }
    let payload: AlertmanagerPayload;
    try {
      payload = JSON.parse(body) as AlertmanagerPayload;
    } catch {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("invalid json");
      this.metrics.alertEvents.labels("invalid").inc();
      return;
    }
    void this.alerts
      .handleWebhook(payload)
      .then((forwarded) => {
        this.logger.info("alerts", `webhook handled, forwarded=${forwarded}`);
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      })
      .catch((err) => {
        this.logger.error(
          "alerts",
          "webhook processing failed",
          err instanceof Error ? err.message : String(err),
        );
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("internal error");
      });
  }

  startHttpServer(): void {
    const server = http.createServer((req, res) => {
      const url = (req.url ?? "/").split("?")[0];
      if (req.method === "GET" && url === "/metrics") {
        this.metrics.registry
          .metrics()
          .then((body) => {
            res.writeHead(200, { "content-type": this.metrics.registry.contentType });
            res.end(body);
          })
          .catch(() => {
            res.writeHead(500);
            res.end("metrics error");
          });
        return;
      }
      if (req.method === "GET" && url === "/healthz") {
        void this.prom.ping().then((ok) => {
          res.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: ok ? "ok" : "degraded", prometheus: ok }));
        });
        return;
      }
      if (req.method === "POST" && url === "/alerts") {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 1_000_000) req.destroy();
        });
        req.on("end", () => this.handleWebhookRequest(req, body, res));
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    });
    server.listen(this.config.port, () => {
      this.logger.info("http", `observer listening on :${this.config.port}`);
    });
    this.server = server;
  }

  async shutdown(signal: string): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.logger.info("lifecycle", `shutting down (${signal})`);
    if (this.timer) clearTimeout(this.timer);
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server?.close(() => resolve());
        setTimeout(resolve, SHUTDOWN_TIMEOUT_MS).unref();
      });
    }
    process.exit(0);
  }
}

function main(): void {
  const observer = new Observer();
  observer.logger.info("lifecycle", "observer starting", {
    promUrl: observer.config.promUrl,
    intervalMinutes: observer.config.intervalMinutes,
    telegramConfigured: observer.telegram.configured,
    dailyBudgetRub: observer.config.dailyBudgetRub,
  });

  observer.startHttpServer();
  observer.scheduleSummaries();

  process.on("SIGTERM", () => void observer.shutdown("SIGTERM"));
  process.on("SIGINT", () => void observer.shutdown("SIGINT"));
  process.on("uncaughtException", (err) => {
    observer.logger.error("lifecycle", "uncaught exception", err.stack ?? err.message);
  });
}

main();
