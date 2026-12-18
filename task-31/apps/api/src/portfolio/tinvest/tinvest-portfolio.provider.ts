import { Injectable } from "@nestjs/common";
import type { Portfolio, PortfolioPosition } from "@investai/contracts";
import { ConfigService } from "../../config/config.service";
import type { PortfolioProvider } from "../portfolio-provider";
import {
  GetAccountsResponseSchema,
  GetInstrumentByResponseSchema,
  GetPortfolioResponseSchema,
  PortfolioPositionWireSchema,
  T_INVEST_PATHS,
  mapInstrumentType,
  quotationToMinorUnits,
  tinvestFetch,
} from "./tinvest.client";

/**
 * Read-only T-Invest portfolio provider (BROKER_MODE=sandbox|live).
 *
 * Reads the first brokerage account and its positions. Instrument metadata
 * (ticker/name/sector) is resolved per instrument and cached in-memory for
 * the process lifetime. No trading operations are implemented.
 */
@Injectable()
export class TInvestPortfolioProvider implements PortfolioProvider {
  readonly dataMode: "sandbox" | "live";

  /** Injectable HTTP transport (overridden in tests). */
  fetchImpl: typeof tinvestFetch = tinvestFetch;

  private readonly instrumentCache = new Map<
    string,
    { ticker?: string; name?: string; sector?: string; instrumentType?: string }
  >();

  constructor(private readonly config: ConfigService) {
    this.dataMode = config.env.BROKER_MODE === "sandbox" ? "sandbox" : "live";
  }

  async getPortfolio(): Promise<Portfolio> {
    const accounts = await this.fetchImpl(
      this.config,
      T_INVEST_PATHS.accounts,
      {},
      GetAccountsResponseSchema.parse,
    );
    const account = accounts.accounts[0];
    if (!account) {
      throw new Error("T-Invest: no accounts available for this token");
    }

    const wire = await this.fetchImpl(
      this.config,
      T_INVEST_PATHS.portfolio,
      { accountId: account.id },
      GetPortfolioResponseSchema.parse,
    );

    const positions: PortfolioPosition[] = [];
    for (const raw of wire.positions) {
      const parsed = PortfolioPositionWireSchema.safeParse(raw);
      if (!parsed.success) continue;
      positions.push(await this.mapPosition(parsed.data));
    }

    return {
      id: `tinvest-${account.id}`,
      name: account.name && account.name.length > 0 ? account.name : "T-Invest портфель",
      currency: this.resolveCurrency(positions),
      isDemo: false,
      positions,
    };
  }

  private resolveCurrency(positions: PortfolioPosition[]): string {
    return positions[0]?.currency ?? "RUB";
  }

  private async mapPosition(wire: {
    figi?: string;
    instrumentUid?: string;
    instrumentType?: string;
    quantity: { units: string; nano: number };
    averagePositionPrice?: { units: string; nano: number; currency?: string } | null;
    currentPrice?: { units: string; nano: number; currency?: string } | null;
  }): Promise<PortfolioPosition> {
    const instrumentId = wire.instrumentUid ?? wire.figi ?? "";
    const meta = await this.resolveInstrument(instrumentId);

    const currency = (wire.averagePositionPrice?.currency ?? "rub").toUpperCase();
    const safeCurrency = /^[A-Z]{3}$/.test(currency) ? currency : "RUB";
    const quantity = quotationToMinorUnits(wire.quantity) / 100;

    return {
      id: instrumentId,
      ticker: meta?.ticker ?? instrumentId,
      name: meta?.name ?? meta?.ticker ?? instrumentId,
      assetType: mapInstrumentType(wire.instrumentType ?? meta?.instrumentType),
      sector: meta?.sector && meta.sector.length > 0 ? meta.sector : null,
      quantity,
      averagePrice: {
        amountMinor: quotationToMinorUnits(wire.averagePositionPrice),
        currency: safeCurrency,
      },
      currentPrice: {
        amountMinor: quotationToMinorUnits(wire.currentPrice),
        currency: safeCurrency,
      },
      currency: safeCurrency,
    };
  }

  private async resolveInstrument(
    instrumentId: string,
  ): Promise<{ ticker?: string; name?: string; sector?: string; instrumentType?: string } | null> {
    if (!instrumentId) return null;
    const cached = this.instrumentCache.get(instrumentId);
    if (cached) return cached;

    try {
      const response = await this.fetchImpl(
        this.config,
        T_INVEST_PATHS.instrument,
        { idType: "INSTRUMENT_ID_TYPE_UID", id: instrumentId },
        GetInstrumentByResponseSchema.parse,
      );
      const instrument = response.instrument;
      if (!instrument) return null;
      const meta = {
        ticker: instrument.ticker,
        name: instrument.name,
        sector: instrument.sector,
        instrumentType: instrument.instrumentType,
      };
      this.instrumentCache.set(instrumentId, meta);
      return meta;
    } catch {
      return null;
    }
  }
}
