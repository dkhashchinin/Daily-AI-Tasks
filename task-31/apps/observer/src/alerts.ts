import type { Logger } from "./logger";
import type { ObserverMetrics } from "./metrics";
import type { TelegramClient } from "./telegram";

export interface AlertmanagerAlert {
  status?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  startsAt?: string;
  endsAt?: string;
  fingerprint?: string;
}

export interface AlertmanagerPayload {
  alerts?: AlertmanagerAlert[];
}

export interface AlertNotification {
  fingerprint: string;
  text: string;
}

/** Pure: renders one alert into a compact Telegram message. */
export function formatAlert(alert: AlertmanagerAlert): AlertNotification {
  const status = alert.status === "resolved" ? "resolved" : "firing";
  const name = alert.labels?.alertname ?? "unknown";
  const severity = alert.labels?.severity ?? "none";
  const summary = alert.annotations?.summary ?? "";
  const description = alert.annotations?.description ?? "";
  const job = alert.labels?.job ?? "";
  const instance = alert.labels?.instance ?? "";

  const head =
    status === "resolved"
      ? `✅ Алерт устранён: ${name}`
      : severity === "critical"
        ? `🔴 Критический алерт: ${name}`
        : `🟠 Алерт: ${name}`;

  const lines = [head];
  if (job) lines.push(`job: ${job}${instance ? ` (${instance})` : ""}`);
  if (summary) lines.push(summary);
  if (description) lines.push(description);
  if (alert.startsAt) {
    const start = new Date(alert.startsAt);
    if (!Number.isNaN(start.getTime())) {
      lines.push(`с ${start.toISOString().replace("T", " ").slice(0, 16)} UTC`);
    }
  }
  lines.push(`состояние: ${status}`);
  return {
    fingerprint: alert.fingerprint || `${name}|${instance}|${status}`,
    text: lines.join("\n"),
  };
}

/** Pure: filters/renders a webhook payload, skipping empty alert lists. */
export function renderWebhookPayload(payload: AlertmanagerPayload): AlertNotification[] {
  if (!Array.isArray(payload.alerts)) return [];
  return payload.alerts.filter((a) => a && typeof a === "object").map(formatAlert);
}

/**
 * Applies alert notifications with de-duplication by fingerprint. The seen
 * map survives restarts only within one process lifetime — for this task that
 * is enough to prevent repeat storms from repeated webhook deliveries.
 */
export class AlertProcessor {
  private readonly seen = new Map<string, string>();

  constructor(
    private readonly telegram: TelegramClient,
    private readonly metrics: ObserverMetrics,
    private readonly logger: Logger,
  ) {}

  async handleWebhook(payload: AlertmanagerPayload): Promise<number> {
    const notifications = renderWebhookPayload(payload);
    if (notifications.length === 0) {
      this.metrics.alertEvents.labels("ignored").inc();
      return 0;
    }

    let forwarded = 0;
    for (const notification of notifications) {
      const previous = this.seen.get(notification.fingerprint);
      if (previous === notification.text) {
        this.metrics.alertEvents.labels("deduplicated").inc();
        this.logger.debug("alerts", `deduplicated: ${notification.fingerprint}`);
        continue;
      }
      const status = await this.telegram.sendMessage(notification.text);
      this.metrics.telegramMessages.labels(status).inc();
      this.metrics.alertEvents.labels(status === "sent" ? "forwarded" : status).inc();
      if (status === "sent") {
        this.seen.set(notification.fingerprint, notification.text);
        forwarded += 1;
      } else {
        // Keep the old value (if any) so a retry can succeed later.
        this.logger.warn("alerts", `telegram delivery failed: ${notification.fingerprint}`);
      }
    }
    return forwarded;
  }
}
