import type { Logger } from "./logger";
import type { TelegramClient } from "./telegram";
import type { ReportService } from "./reports";
import type { ObserverAgent } from "./agent";
import type { ObserverMetrics } from "./metrics";

interface TelegramUpdate {
  update_id?: number;
  message?: {
    text?: string;
    from?: { id?: number; username?: string };
    chat?: { id?: number };
  };
}

function isCommand(text: string): boolean {
  return text.startsWith("/");
}

/**
 * Telegram bot (task 3, section 6): long-polling getUpdates, authorization by
 * TELEGRAM_ALLOWED_USER_IDS, command router + free-text questions through the
 * observer agent. Polling failures never crash the process.
 */
export class TelegramBot {
  private running = false;
  private offset = 0;

  constructor(
    private readonly botToken: string,
    private readonly telegram: TelegramClient,
    private readonly reports: ReportService,
    private readonly agent: ObserverAgent,
    private readonly allowedUserIds: number[],
    private readonly metrics: ObserverMetrics,
    private readonly logger: Logger,
  ) {}

  get enabled(): boolean {
    return this.botToken.length > 0 && this.allowedUserIds.length > 0;
  }

  start(): void {
    if (!this.enabled) {
      this.logger.warn("telegram", "bot disabled (token or TELEGRAM_ALLOWED_USER_IDS missing)");
      return;
    }
    this.running = true;
    void this.pollLoop();
    this.logger.info("telegram", "polling started", `allowed: ${this.allowedUserIds.join(",")}`);
  }

  stop(): void {
    this.running = false;
  }

  private async pollLoop(): Promise<void> {
    while (this.running) {
      let updates: TelegramUpdate[] | null = null;
      try {
        updates = await this.fetchUpdates();
      } catch (err) {
        this.logger.warn("telegram", "getUpdates failed", err instanceof Error ? err.message : String(err));
      }
      if (updates) {
        for (const update of updates) {
          this.offset = (update.update_id ?? this.offset) + 1;
          await this.handleUpdate(update).catch((err) =>
            this.logger.error("telegram", "update handling failed", err instanceof Error ? err.message : String(err)),
          );
        }
      }
      await new Promise((resolve) => setTimeout(resolve, updates && updates.length > 0 ? 200 : 1_500));
    }
  }

  private async fetchUpdates(): Promise<TelegramUpdate[]> {
    const res = await fetch(
      `https://api.telegram.org/bot${this.botToken}/getUpdates`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(45_000),
        body: JSON.stringify({ offset: this.offset, timeout: 30, allowed_updates: ["message"] }),
      },
    );
    if (!res.ok) throw new Error(`getUpdates HTTP ${res.status}`);
    const body = (await res.json()) as { result?: TelegramUpdate[] };
    return body.result ?? [];
  }

  async handleUpdate(update: TelegramUpdate): Promise<void> {
    const msg = update.message;
    const text = msg?.text?.trim();
    const userId = msg?.from?.id;
    if (!text || !userId) return;
    if (!this.allowedUserIds.includes(userId)) {
      this.logger.warn("telegram", `unauthorized user ${userId} (@${msg?.from?.username ?? "?"})`);
      this.metrics.alertEvents.labels("unauthorized").inc();
      await this.telegram.sendMessageTo(userId, "⛔ Доступ к наблюдению не разрешён для этого пользователя.");
      return;
    }
    const answer = await this.buildAnswer(text);
    if (answer.ok) {
      await this.telegram.sendMessageTo(userId, answer.text);
    } else {
      await this.telegram.sendMessageTo(userId, `Ошибка: ${answer.text}`);
    }
  }

  /** Pure routing: command -> report handler; free text -> agent. */
  async buildAnswer(text: string): Promise<{ ok: boolean; text: string }> {
    if (isCommand(text)) {
      return this.buildCommandAnswer((text.split(/[\s@]+/)[0] ?? "").toLowerCase());
    }
    const outcome = await this.agent.answer(text);
    if (!outcome.ok) {
      return { ok: false, text: `Не удалось ответить: ${outcome.error}` };
    }
    return { ok: true, text: outcome.text };
  }

  private async buildCommandAnswer(command: string): Promise<{ ok: boolean; text: string }> {
    switch (command) {
      case "/start":
      case "/help": {
        const help = this.reports.help();
        return { ok: true, text: help.text };
      }
      case "/status": return this.wrap(this.reports.status());
      case "/report": return this.wrap(this.reports.report());
      case "/today": return this.wrap(this.reports.today());
      case "/week": return this.wrap(this.reports.week());
      case "/cost": return this.wrap(this.reports.cost());
      case "/budget": return this.wrap(this.reports.budgetStatus());
      case "/errors": return this.wrap(this.reports.errors());
      case "/slow": return this.wrap(this.reports.slow());
      case "/expensive": return this.wrap(this.reports.expensive());
      case "/tools": return this.wrap(this.reports.toolsStats());
      case "/server": return this.wrap(this.reports.server());
      default:
        return { ok: true, text: "Неизвестная команда. Список: /help" };
    }
  }

  private async wrap(promise: Promise<{ ok: true; text: string } | { ok: false; error: string }>): Promise<{
    ok: boolean;
    text: string;
  }> {
    const outcome = await promise;
    return outcome.ok ? { ok: true, text: outcome.text } : { ok: false, text: `Ошибка: ${outcome.error}` };
  }
}
