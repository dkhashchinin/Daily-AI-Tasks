import { Injectable } from "@nestjs/common";
import type { PortfolioPosition } from "@investai/contracts";
import type { ScenarioSnapshot } from "@investai/contracts";
import { positionValueMinor } from "@investai/finance";
import { ConfigService } from "../config/config.service";
import { caches } from "../gateway/caches";
import { hashKey } from "../gateway/llm-cache";
import { PortfolioService } from "../portfolio/portfolio.service";

/**
 * Builds immutable portfolio snapshots for the Scenario Lab (task 5 §7):
 * a content-hashed, cacheable projection of the portfolio used both for
 * on-the-fly simulations and for reproducible saved scenarios.
 */
@Injectable()
export class ScenarioSnapshotService {
  constructor(
    private readonly portfolioService: PortfolioService,
    private readonly config: ConfigService,
  ) {}

  /** Current snapshot (cached by content hash; TTL follows the portfolio cache). */
  async current(): Promise<ScenarioSnapshot> {
    const response = await this.portfolioService.getPortfolioResponse();
    const portfolio = response.portfolio;
    const positions = portfolio.positions.map((p) => this.toSnapshotPosition(p));
    const id = this.computeId(response.dataMode, portfolio.currency, positions);
    const snapshot: ScenarioSnapshot = {
      id,
      dataMode: response.dataMode,
      isDemo: portfolio.isDemo,
      currency: portfolio.currency,
      asOf: response.generatedAt,
      positions,
    };
    caches.scenario.set(`snapshot:${id}`, snapshot, this.config.env.AI_CACHE_SCENARIO_TTL_MS);
    return snapshot;
  }

  /**
   * Returns the stored snapshot by id, or null when it is no longer available
   * (process restart / TTL expiry). Callers refresh from the current portfolio
   * and surface `snapshotRefreshed` to the user.
   */
  getById(id: string): ScenarioSnapshot | null {
    if (!id) return null;
    const hit = caches.scenario.get<ScenarioSnapshot>(`snapshot:${id}`);
    return hit?.value ?? null;
  }

  private toSnapshotPosition(p: PortfolioPosition): ScenarioSnapshot["positions"][number] {
    return {
      id: p.id,
      ticker: p.ticker,
      name: p.name,
      assetType: p.assetType,
      sector: p.sector,
      quantity: p.quantity,
      currency: p.currency,
      valueMinor: positionValueMinor(p.quantity, p.currentPrice.amountMinor),
    };
  }

  private computeId(dataMode: string, currency: string, positions: ScenarioSnapshot["positions"]): string {
    // Sort a copy for a deterministic id independent of provider ordering.
    const ordered = [...positions].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const canonical = ordered.map((p) =>
      [
        p.id,
        p.ticker,
        p.name,
        p.assetType,
        p.sector ?? "",
        p.quantity,
        p.currency,
        p.valueMinor,
      ].join("\u0001"),
    );
    return `snap_${hashKey(dataMode, currency, canonical.join("\u0002")).slice(0, 24)}`;
  }
}
