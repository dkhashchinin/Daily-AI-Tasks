import type { Logger } from "./logger";

export type TelegramSendStatus = "sent" | "error" | "not_configured";

interface SendOptions {
  parseMode?: "HTML" | undefined;
}

/**
 * Thin Telegram Bot API client. All failures are reported via the return
 * value and logs; nothing ever throws into the caller's request path.
 */
export class TelegramClient {
  constructor(
    private readonly botToken: string,
    private readonly chatId: string,
    private readonly logger: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get configured(): boolean {
    return this.botToken.length > 0 && this.chatId.length > 0;
  }

  async sendMessage(text: string, options?: SendOptions): Promise<TelegramSendStatus> {
    if (!this.configured) {
      this.logger.warn("telegram", "not configured; message dropped", text.slice(0, 80));
      return "not_configured";
    }
    return this.sendMessageTo(this.chatId, text, options);
  }

  /** Sends to an explicit chat id (used by the polling bot for replies). */
  async sendMessageTo(chatId: number | string, text: string, options?: SendOptions): Promise<TelegramSendStatus> {
    try {
      const res = await this.fetchImpl(
        `https://api.telegram.org/bot${this.botToken}/sendMessage`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({
            chat_id: chatId,
            text: text.slice(0, 3_900),
            parse_mode: options?.parseMode ?? "HTML",
            disable_web_page_preview: true,
          }),
        },
      );
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        this.logger.error("telegram", `sendMessage failed: HTTP ${res.status}`, body.slice(0, 300));
        return "error";
      }
      return "sent";
    } catch (err) {
      this.logger.error(
        "telegram",
        "sendMessage network failure",
        err instanceof Error ? err.message : String(err),
      );
      return "error";
    }
  }
}
