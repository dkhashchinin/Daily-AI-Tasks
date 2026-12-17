import { z } from "zod";
import { ConfigService } from "../../config/config.service";

/**
 * Minimal client for the T-Invest Invest API REST mirror (read-only).
 *
 * Documentation: https://russianinvestments.github.io/investAPI/
 * (section "REST" — REST-зеркало gRPC-методов).
 *
 * Only two read operations are implemented: accounts and portfolio snapshot,
 * plus instrument metadata lookup. No trading operations.
 *
 * NOTE: this integration could NOT be verified against the real API because
 * no broker token was available during development; the request/response
 * shapes follow the official docs and are covered by tests with a mocked
 * HTTP transport. Re-verify against the official docs before enabling
 * BROKER_MODE=sandbox|live.
 */

export const T_INVEST_PATHS = {
  accounts: "tinkoff.public.invest.api.contract.v1.UsersService/GetAccounts",
  portfolio: "tinkoff.public.invest.api.contract.v1.OperationsService/GetPortfolio",
  instrument: "tinkoff.public.invest.api.contract.v1.InstrumentsService/GetInstrumentBy",
} as const;

export const QuotationSchema = z.object({
  units: z.string(),
  nano: z.number(),
  currency: z.string().optional(),
});
export type Quotation = z.infer<typeof QuotationSchema>;

export const GetAccountsResponseSchema = z.object({
  accounts: z
    .array(
      z.object({
        id: z.string(),
        type: z.string().optional(),
        name: z.string().optional(),
        openedDate: z.string().optional(),
      }),
    )
    .default([]),
});
export type GetAccountsResponse = z.infer<typeof GetAccountsResponseSchema>;

export const GetPortfolioResponseSchema = z.object({
  accountId: z.string().optional(),
  totalAmountShares: QuotationSchema.optional().nullable(),
  positions: z.array(z.record(z.unknown())).default([]),
});
export type GetPortfolioResponse = z.infer<typeof GetPortfolioResponseSchema>;

export const PortfolioPositionWireSchema = z.object({
  figi: z.string().optional(),
  instrumentUid: z.string().optional(),
  instrumentType: z.string().optional(),
  quantity: QuotationSchema,
  averagePositionPrice: QuotationSchema.optional().nullable(),
  currentPrice: QuotationSchema.optional().nullable(),
});
export type PortfolioPositionWire = z.infer<typeof PortfolioPositionWireSchema>;

export const GetInstrumentByResponseSchema = z.object({
  instrument: z
    .object({
      figi: z.string().optional(),
      uid: z.string().optional(),
      ticker: z.string().optional(),
      name: z.string().optional(),
      sector: z.string().optional(),
      instrumentType: z.string().optional(),
    })
    .optional()
    .nullable(),
});
export type GetInstrumentByResponse = z.infer<typeof GetInstrumentByResponseSchema>;

/** POST {base}/{method} with Bearer auth; returns parsed JSON or throws. */
export async function tinvestFetch<T>(
  config: ConfigService,
  path: string,
  body: Record<string, unknown>,
  parse: (raw: unknown) => T,
): Promise<T> {
  const base = config.env.T_INVEST_API_BASE_URL.replace(/\/+$/, "");
  const token = config.env.T_INVEST_TOKEN;
  if (!token) {
    throw new Error("T_INVEST_TOKEN is not configured");
  }
  const res = await fetch(`${base}/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "x-app-name": "investai",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`T-Invest API ${path} failed: HTTP ${res.status}`);
  }
  return parse(await res.json());
}

/** MoneyValue quotation -> integer minor units (kopecks). */
export function quotationToMinorUnits(q: Quotation | null | undefined): number {
  if (!q) return 0;
  const units = Number.parseInt(q.units, 10);
  const safeUnits = Number.isFinite(units) ? units : 0;
  const nano = Number.isFinite(q.nano) ? q.nano : 0;
  const value = safeUnits + nano / 1e9;
  return Math.round(value * 100);
}

export function mapInstrumentType(raw: string | undefined): "stock" | "bond" | "etf" | "currency" | "cash" {
  switch (raw) {
    case "share":
      return "stock";
    case "bond":
      return "bond";
    case "etf":
    case "exchange_fund":
      return "etf";
    case "currency":
      return "currency";
    default:
      return "stock";
  }
}
