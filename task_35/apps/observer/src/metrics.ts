import { Counter, Registry, collectDefaultMetrics } from "prom-client";

/** Own Prometheus metrics; scraped by Prometheus as job "observer". */
export class ObserverMetrics {
  readonly registry = new Registry();

  readonly promQueryErrors: Counter<"query">;
  readonly telegramMessages: Counter<"status">;
  readonly alertEvents: Counter<"status">;
  readonly summariesSent: Counter<"status">;

  constructor() {
    collectDefaultMetrics({ register: this.registry, prefix: "observer_process_" });

    this.promQueryErrors = new Counter({
      name: "observer_prom_query_errors_total",
      help: "Failed Prometheus API queries by query name.",
      labelNames: ["query"],
      registers: [this.registry],
    });
    this.telegramMessages = new Counter({
      name: "observer_telegram_messages_total",
      help: "Telegram sendMessage attempts by status.",
      labelNames: ["status"],
      registers: [this.registry],
    });
    this.alertEvents = new Counter({
      name: "observer_alert_events_total",
      help: "Alertmanager webhook events by handling status.",
      labelNames: ["status"],
      registers: [this.registry],
    });
    this.summariesSent = new Counter({
      name: "observer_summaries_sent_total",
      help: "Periodic summaries by status.",
      labelNames: ["status"],
      registers: [this.registry],
    });
  }
}
