import { Injectable } from "@nestjs/common";
import {
  PortfolioAutoReportSchema,
  type PortfolioAutoReport,
  type PortfolioResponse,
} from "@investai/contracts";
import { PortfolioService } from "./portfolio.service";
import { ConfigService } from "../config/config.service";
import { getRequestId } from "../common/request-context";

/**
 * Task 4 §11: deterministic portfolio auto-report WITHOUT any AI. Served when
 * the AI is unavailable/over budget so the user always gets a useful answer
 * (basis facts of the portfolio: value, P/L, allocation, concentration).
 */
@Injectable()
export class PortfolioAutoReportService {
  constructor(
    private readonly portfolioService: PortfolioService,
    private readonly config: ConfigService,
  ) {}

  async generate(): Promise<PortfolioAutoReport> {
    const response: PortfolioResponse = await this.portfolioService.getPortfolioResponse();
    const p = response;
    const threshold = this.config.env.PORTFOLIO_CONCENTRATION_THRESHOLD_PERCENT;
    const money = (m: { amountMinor: number; currency: string }) => ({
      amountMinor: m.amountMinor,
      currency: m.currency,
    });

    const largest = [...p.summary.positions].sort(
      (a, b) => b.weightPercent - a.weightPercent,
    )[0];

    return PortfolioAutoReportSchema.parse({
      requestId: getRequestId() ?? "unknown",
      generatedAt: new Date().toISOString(),
      dataMode: p.dataMode,
      kind: "auto-report",
      notice:
        "Это автоматический отчёт без ИИ: сервис рассчитан на основе данных вашего портфеля. " +
        "Полный AI-анализ временно недоступен (лимит запросов или бюджет ИИ исчерпан) — он станет доступен позже.",
      currency: p.portfolio.currency,
      totalValue: money(p.summary.totalValue),
      investedValue: money(p.summary.investedValue),
      profitOrLoss: money(p.summary.profitOrLoss),
      profitOrLossPercent: p.summary.profitOrLossPercent,
      positionsCount: p.summary.positionsCount,
      largestPosition: largest
        ? {
            ticker: largest.ticker,
            name: largest.name,
            weightPercent: largest.weightPercent,
            marketValue: money(largest.marketValue),
          }
        : null,
      assetAllocation: p.summary.assetAllocation.map((a) => ({
        key: a.key,
        label: a.label,
        weightPercent: a.weightPercent,
        value: money(a.value),
      })),
      concentrationWarnings: p.summary.positions
        .filter((pos) => pos.weightPercent >= threshold)
        .map((pos) => ({
          ticker: pos.ticker,
          name: pos.name,
          weightPercent: pos.weightPercent,
          thresholdPercent: threshold,
        })),
    });
  }
}
