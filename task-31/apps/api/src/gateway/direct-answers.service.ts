import { Injectable } from "@nestjs/common";
import { PortfolioService } from "../portfolio/portfolio.service";
import { PrismaService } from "../prisma/prisma.service";
import { MetricsService } from "../telemetry/metrics.service";
import type { DirectAnswerKind, RouteDecision } from "./model-router";
import { ModelRouter } from "./model-router";

export interface DirectAnswer {
  answer: string;
  kind: DirectAnswerKind;
  generatedAt: string;
}

function formatRub(amountMinor: number, currency: string): string {
  const amount = amountMinor / 100;
  const formatted = new Intl.NumberFormat("ru-RU", {
    maximumFractionDigits: 2,
    minimumFractionDigits: 0,
  }).format(amount);
  return `${formatted} ${currency === "RUB" ? "₽" : currency}`;
}

/**
 * Deterministic backend answers for simple questions (task 4, section 5).
 * Zero model calls, zero cost; uses the SAME calculated data as the
 * portfolio endpoint, so answers cannot drift from the backend of record.
 */
@Injectable()
export class DirectAnswersService {
  constructor(
    private readonly portfolio: PortfolioService,
    private readonly prisma: PrismaService,
    private readonly router: ModelRouter,
    private readonly metrics: MetricsService,
  ) {}

  /** Tries to produce a direct answer; null when routing is not DIRECT. */
  async tryAnswer(message: string, userId: string): Promise<DirectAnswer | null> {
    const decision: RouteDecision = this.router.routeForChat(message);
    if (decision.route !== "direct") return null;
    const answer = await this.build(decision.answerKind, userId);
    if (answer === null) return null;
    this.metrics.observeRoute("direct");
    return { answer, kind: decision.answerKind, generatedAt: new Date().toISOString() };
  }

  private async build(kind: DirectAnswerKind, userId: string): Promise<string | null> {
    if (kind === "watchlist") return this.buildWatchlist(userId);
    const response = await this.portfolio.getPortfolioResponse();
    const { summary, dataMode } = response;
    switch (kind) {
      case "portfolio_value":
        return `Общая стоимость портфеля: ${formatRub(summary.totalValue.amountMinor, summary.totalValue.currency)} ` +
          `(${summary.positionsCount} позиций, P/L ${summary.profitOrLossPercent > 0 ? "+" : ""}${summary.profitOrLossPercent}%). ` +
          `Данные: ${dataMode}.`;
      case "positions_count":
        return `В портфеле ${summary.positionsCount} ${plural(summary.positionsCount, "позиция", "позиции", "позиций")}. ` +
          `Крупнейшая доля: ${summary.largestPositionWeightPercent}%.`;
      case "top_gainer": {
        const best = [...summary.positions]
          .filter((p) => p.marketValue.amountMinor > 0)
          .sort((a, b) => b.profitOrLossPercent - a.profitOrLossPercent)[0];
        if (!best) return "В портфеле пока нет позиций с рыночной стоимостью.";
        return `Самая доходная позиция: ${best.ticker} (${best.name}) — ${best.profitOrLossPercent > 0 ? "+" : ""}${best.profitOrLossPercent}% ` +
          `(${formatRub(best.profitOrLoss.amountMinor, best.profitOrLoss.currency)}).`;
      }
      case "top_loser": {
        const worst = [...summary.positions]
          .filter((p) => p.marketValue.amountMinor > 0)
          .sort((a, b) => a.profitOrLossPercent - b.profitOrLossPercent)[0];
        if (!worst) return "В портфеле пока нет позиций с рыночной стоимостью.";
        return `Самая убыточная позиция: ${worst.ticker} (${worst.name}) — ${worst.profitOrLossPercent}% ` +
          `(${formatRub(worst.profitOrLoss.amountMinor, worst.profitOrLoss.currency)}).`;
      }
      default:
        return null;
    }
  }

  private async buildWatchlist(userId: string): Promise<string | null> {
    try {
      const items = await this.prisma.watchlistItem.findMany({
        where: { userId },
        orderBy: { createdAt: "asc" },
        take: 50,
      });
      if (items.length === 0) {
        return "В избранном пока пусто. Попросите добавить тикер — например: «добавь SBER в избранное».";
      }
      const list = items.map((i) => `${i.ticker} (${i.name})`).join(", ");
      return `В избранном ${items.length} ${plural(items.length, "инструмент", "инструмента", "инструментов")}: ${list}.`;
    } catch {
      // DB unavailable → fall through to the agent path.
      return null;
    }
  }
}

function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
  return many;
}
