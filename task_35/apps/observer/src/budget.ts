import type { Logger } from "./logger";
import type { ObserverMetrics } from "./metrics";
import type { InternalApiClient } from "./internal-api";
import type { TelegramClient } from "./telegram";
import type { IncidentStore } from "./incidents";

interface CostsResponse {
  totalCostRub?: number | null;
  error?: string;
}

interface BudgetDecision {
  level: "none" | "warning" | "critical";
  percent: number;
  spentRub: number;
}

/** Pure: picks the budget alert level for a spend value. */
export function decideBudgetLevel(
  spentRub: number,
  budgetRub: number,
  warningPercent: number,
): BudgetDecision {
  if (budgetRub <= 0 || spentRub <= 0) {
    return { level: "none", percent: 0, spentRub };
  }
  const percent = (spentRub / budgetRub) * 100;
  if (percent >= 100) return { level: "critical", percent, spentRub };
  if (percent >= warningPercent) return { level: "warning", percent, spentRub };
  return { level: "none", percent, spentRub };
}

/** Pure: the day key (YYYY-MM-DD) in a given IANA timezone. */
export function localDayKey(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  return parts;
}

/**
 * Budget watcher (task 3, sections 5-6): every 5 minutes asks the Internal
 * Monitoring API for the last-24h spend and notifies once per level per day
 * through Telegram, also recording an incident row.
 */
export class BudgetWatcher {
  private readonly notified = new Set<string>();

  constructor(
    private readonly api: InternalApiClient,
    private readonly telegram: TelegramClient,
    private readonly incidents: IncidentStore,
    private readonly metrics: ObserverMetrics,
    private readonly logger: Logger,
    private readonly budgetRub: number,
    private readonly warningPercent: number,
    private readonly timezone: string,
  ) {}

  get enabled(): boolean {
    return this.budgetRub > 0;
  }

  async check(now: Date = new Date()): Promise<void> {
    if (!this.enabled) return;
    const data = (await this.api.get("ai-costs", { hours: "24" })) as CostsResponse;
    if (!data || typeof data !== "object" || "error" in data) {
      this.logger.warn("budget", "ai-costs unavailable", JSON.stringify(data).slice(0, 120));
      return;
    }
    const spent = Number(data.totalCostRub ?? 0);
    const decision = decideBudgetLevel(spent, this.budgetRub, this.warningPercent);
    if (decision.level === "none") return;

    const day = localDayKey(now, this.timezone);
    const dedupKey = `budget:${decision.level}:${day}`;
    if (this.notified.has(dedupKey)) return;

    const text =
      decision.level === "critical"
        ? `🔴 Бюджет AI исчерпан: ${decision.spentRub.toFixed(2)} ₽ из ${this.budgetRub.toFixed(2)} ₽ за последние 24 ч (${decision.percent.toFixed(0)}%).`
        : `🟠 Предупреждение по бюджету AI: ${decision.spentRub.toFixed(2)} ₽ из ${this.budgetRub.toFixed(2)} ₽ за последние 24 ч (${decision.percent.toFixed(0)}%).`;

    const status = await this.telegram.sendMessage(text);
    this.metrics.telegramMessages.labels(status).inc();
    if (status !== "sent") return;

    this.notified.add(dedupKey);
    await this.incidents.open({
      type: "budget",
      fingerprint: `budget-${decision.level}-${day}`,
      startedAt: now,
    });
    this.logger.info("budget", `${decision.level} notified`, `${decision.spentRub.toFixed(2)} ₽`);
  }

  /** Called on a timer; errors never propagate into the scheduler. */
  async safeCheck(): Promise<void> {
    try {
      await this.check();
    } catch (err) {
      this.logger.error("budget", "check failed", err instanceof Error ? err.message : String(err));
    }
  }
}
