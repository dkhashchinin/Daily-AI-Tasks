import http from "node:http";
import { loadObserverConfig } from "./config";
import { Logger } from "./logger";
import { ObserverMetrics } from "./metrics";
import { PrometheusClient } from "./prometheus";
import { TelegramClient } from "./telegram";
import { collectSummary, DEFAULT_QUERIES, formatSummary } from "./summary";
import { AlertProcessor, type AlertmanagerPayload } from "./alerts";
import { InternalApiClient } from "./internal-api";
import { ToolRegistry } from "./tools";
import { ObserverAgent } from "./agent";
import { IncidentStore } from "./incidents";
import { BudgetWatcher } from "./budget";
import { ReportService } from "./reports";
import { TelegramBot } from "./telegram-bot";
import { ReportScheduler } from "./scheduler";

const SHUTDOWN_TIMEOUT_MS = 10_000;
const BUDGET_CHECK_INTERVAL_MS = 5 * 60_000;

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
  readonly internalApi = new InternalApiClient(
    this.config.apiUrl,
    this.config.monitoringSecret,
    this.logger,
  );
  readonly incidents = new IncidentStore(this.config.databaseUrl, this.logger);
  readonly tools = new ToolRegistry(this.internalApi);
  readonly agent = new ObserverAgent(
    this.config.aiBaseUrl,
    this.config.aiApiKey,
    this.config.aiObserverModel,
    this.tools,
    this.config.agentMaxIterations,
    this.logger,
    fetch,
    this.config.observerMaxConcurrent,
  );
  readonly alerts = new AlertProcessor(this.telegram, this.metrics, this.logger, this.incidents);
  readonly reports = new ReportService(this.internalApi, this.telegram, this.config);
  readonly bot = new TelegramBot(
    this.config.telegramBotToken,
    this.telegram,
    this.reports,
    this.agent,
    this.config.telegramAllowedUserIds,
    this.metrics,
    this.logger,
  );
  readonly scheduler = new ReportScheduler(
    this.reports,
    this.config.timezone,
    this.config.dailyReportTime,
    this.config.weeklyReportDay,
    this.logger,
  );
  readonly budget = new BudgetWatcher(
    this.internalApi,
    this.telegram,
    this.incidents,
    this.metrics,
    this.logger,
    this.config.dailyBudgetRub,
    this.config.budgetWarningPercent,
    this.config.timezone,
  );

  private server?: http.Server;
  private summaryTimer?: NodeJS.Timeout;
  private budgetTimer?: NodeJS.Timeout;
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
    this.summaryTimer = setTimeout(() => {
      void this.runSummaryCycle("scheduled");
      this.summaryTimer = setInterval(() => {
        void this.runSummaryCycle("scheduled");
      }, intervalMs);
      this.summaryTimer.unref();
    }, firstDelayMs);
    this.summaryTimer.unref();
  }

  scheduleBudgetChecks(): void {
    if (!this.budget.enabled) {
      this.logger.info("budget", "budget checker disabled (AI_DAILY_BUDGET_RUB=0)");
      return;
    }
    this.budgetTimer = setInterval(() => void this.budget.safeCheck(), BUDGET_CHECK_INTERVAL_MS);
    this.budgetTimer.unref();
    void this.budget.safeCheck();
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
          res.end(
            JSON.stringify({
              status: ok ? "ok" : "degraded",
              prometheus: ok,
              internalApi: this.internalApi.configured,
              agent: this.agent.enabled,
              bot: this.bot.enabled,
            }),
          );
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
    this.bot.stop();
    this.scheduler.stop();
    if (this.summaryTimer) clearTimeout(this.summaryTimer);
    if (this.budgetTimer) clearInterval(this.budgetTimer);
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server?.close(() => resolve());
        setTimeout(resolve, SHUTDOWN_TIMEOUT_MS).unref();
      });
    }
    await this.incidents.close();
    process.exit(0);
  }
}

function main(): void {
  const observer = new Observer();
  observer.logger.info("lifecycle", "observer starting", {
    promUrl: observer.config.promUrl,
    intervalMinutes: observer.config.intervalMinutes,
    telegramConfigured: observer.telegram.configured,
    botUsers: observer.config.telegramAllowedUserIds.length,
    agentModel: observer.config.aiObserverModel || "(unset)",
    dailyBudgetRub: observer.config.dailyBudgetRub,
    dailyReportTime: observer.config.dailyReportTime,
    timezone: observer.config.timezone,
    incidentsEnabled: observer.incidents.enabled,
  });

  observer.startHttpServer();
  observer.scheduleSummaries();
  observer.scheduleBudgetChecks();
  observer.scheduler.start();
  observer.bot.start();

  process.on("SIGTERM", () => void observer.shutdown("SIGTERM"));
  process.on("SIGINT", () => void observer.shutdown("SIGINT"));
  process.on("uncaughtException", (err) => {
    observer.logger.error("lifecycle", "uncaught exception", err.stack ?? err.message);
  });
}

main();
