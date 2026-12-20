import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "../config/config.service";
import { StructuredLogger } from "../common/logger";
import { hashKey } from "../gateway/llm-cache";
import type { StrategyLimits } from "@investai/finance";

const STRATEGY_FILE = "my-investment-strategy.md";
const READ_TTL_MS = 60_000;

/**
 * Parsed owner limits from docs/knowledge-base/my-investment-strategy.md
 * (task 5 §10). Returns null whenever the document is missing or unreadable —
 * the strategy comparison then degrades to "unavailable" checks instead of
 * failing the simulation.
 */
@Injectable()
export class ScenarioStrategyService {
  private cached: { contentHash: string; limits: StrategyLimits; source: string } | null = null;
  private lastReadAt = 0;

  constructor(
    private readonly config: ConfigService,
    private readonly logger: StructuredLogger,
  ) {}

  async getLimits(): Promise<{ limits: StrategyLimits; source: string } | null> {
    const dir = this.config.env.KB_DOCS_DIR;
    const filePath = path.join(dir, STRATEGY_FILE);
    try {
      await stat(filePath);
      const content = await readFile(filePath, "utf-8");
      const contentHash = hashKey("strategy-doc", content).slice(0, 32);
      if (this.cached && Date.now() - this.lastReadAt < READ_TTL_MS && this.cached.contentHash === contentHash) {
        return { limits: this.cached.limits, source: this.cached.source };
      }
      const limits = this.parse(content);
      const source = `${dir}/${STRATEGY_FILE}`;
      this.cached = { contentHash, limits, source };
      this.lastReadAt = Date.now();
      return { limits, source };
    } catch (error) {
      this.logger.warn(
        `scenario.strategy_doc_unavailable: ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private parse(content: string): StrategyLimits {
    const percent = (pattern: RegExp): number | null => {
      const match = content.match(pattern);
      if (!match || match[1] === undefined) return null;
      const value = Number.parseFloat(match[1].replace(",", "."));
      return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
    };

    const maxSingleCompanyPercent = percent(
      /компани[аи][^\n]*?не более\s*(\d+(?:[.,]\d+)?)\s*%/i,
    );
    const maxSectorPercent = percent(/отрасл[а-яё]*[^\n]*?не более\s*(\d+(?:[.,]\d+)?)\s*%/i);
    const minBondsPercent = percent(/облигац[а-яё]*[^\n]*?не менее\s*(\d+(?:[.,]\d+)?)\s*%/i);
    const minFreeMoneyPercent = percent(
      /свободн[а-яё]*\s*деньг[а-яё]*[^\n]*?не менее\s*(\d+(?:[.,]\d+)?)\s*%/i,
    );

    return {
      source: "strategy_document",
      maxSingleCompanyPercent,
      maxSectorPercent,
      minBondsPercent,
      minFreeMoneyPercent,
    };
  }
}

/**
 * Money-market ETFs treated as "free money" alongside cash (§10). Kept as a
 * documented heuristic list: the demo portfolio uses LQDT.
 */
export const MONEY_MARKET_TICKERS = new Set(["LQDT", "SBMM", "AKMM", "TMON", "SBFR"]);
