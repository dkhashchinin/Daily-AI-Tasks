/**
 * Internal helper for resolving a user-mentioned instrument ("Сбербанк",
 * "газпром", "LKOH") to a canonical ticker + name. NOT an agent tool —
 * it is used to fill tool arguments (task 3).
 *
 * Resolution order:
 *  1. exact / normalized ticker match in the user portfolio;
 *  2. name substring match in the user portfolio;
 *  3. static directory match (ticker, name substring, or alias).
 */

export interface ResolvedInstrument {
  ticker: string;
  name: string;
  assetType: "stock" | "bond" | "etf" | "currency" | "cash";
  source: "portfolio" | "directory";
}

interface DirectoryEntry extends ResolvedInstrument {
  aliases: string[];
}

export const INSTRUMENT_DIRECTORY: DirectoryEntry[] = [
  { ticker: "SBER", name: "Сбербанк, акции", assetType: "stock", source: "directory", aliases: ["сбербанк", "сбер", "сбep"] },
  { ticker: "GAZP", name: "Газпром, акции", assetType: "stock", source: "directory", aliases: ["газпром", "газп"] },
  { ticker: "LKOH", name: "ЛУКОЙЛ, акции", assetType: "stock", source: "directory", aliases: ["лукойл", "лукой", "лукоил"] },
  { ticker: "YDEX", name: "Яндекс, акции", assetType: "stock", source: "directory", aliases: ["яндекс", "yandex"] },
  { ticker: "OZON", name: "Озон, акции", assetType: "stock", source: "directory", aliases: ["озон", "ozon"] },
  { ticker: "MTSS", name: "МТС, акции", assetType: "stock", source: "directory", aliases: ["мтс", "мтc"] },
  { ticker: "ROSN", name: "Роснефть, акции", assetType: "stock", source: "directory", aliases: ["роснефть"] },
  { ticker: "NVTK", name: "НОВАТЭК, акции", assetType: "stock", source: "directory", aliases: ["новатэк", "новатек"] },
  { ticker: "GMKN", name: "Норникель, акции", assetType: "stock", source: "directory", aliases: ["норникель", "гмк", "норильский никель"] },
  { ticker: "TATN", name: "Татнефть, акции", assetType: "stock", source: "directory", aliases: ["татнефть"] },
  { ticker: "VTBR", name: "ВТБ, акции", assetType: "stock", source: "directory", aliases: ["втб"] },
  { ticker: "AFLT", name: "Аэрофлот, акции", assetType: "stock", source: "directory", aliases: ["аэрофлот"] },
  { ticker: "MGNT", name: "Магнит, акции", assetType: "stock", source: "directory", aliases: ["магнит"] },
  { ticker: "PHOR", name: "ФосАгро, акции", assetType: "stock", source: "directory", aliases: ["фосагро"] },
  { ticker: "PLZL", name: "Полюс, акции", assetType: "stock", source: "directory", aliases: ["полюс"] },
  { ticker: "TCSG", name: "Т-Технологии (Т-Банк), акции", assetType: "stock", source: "directory", aliases: ["т-банк", "тинькофф", "tinkoff", "т банк"] },
  { ticker: "LQDT", name: "Фонд ликвидности ВИМ", assetType: "etf", source: "directory", aliases: ["lqdt", "фонд ликвидности", "фонд денежного рынка"] },
  { ticker: "TMOS", name: "Фонд Т-Капитал Индекс МосБиржи", assetType: "etf", source: "directory", aliases: ["тмос", "индекс мосбиржи"] },
  { ticker: "RUB", name: "Рубль (свободные средства)", assetType: "cash", source: "directory", aliases: ["рубль", "рубли", "кэш", "наличные"] },
];

export function normalizeQuery(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[«»"']/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function portfolioCandidate(
  positions: Array<{ ticker: string; name: string; assetType: string }>,
  query: string,
  normQuery: string,
): ResolvedInstrument | null {
  // exact ticker
  const byTicker = positions.find((p) => p.ticker.toUpperCase() === query.toUpperCase());
  if (byTicker) {
    return { ticker: byTicker.ticker, name: byTicker.name, assetType: byTicker.assetType as ResolvedInstrument["assetType"], source: "portfolio" };
  }
  // name substring (portfolio names are Russian)
  const byName = positions.find((p) => {
    const normName = normalizeQuery(p.name);
    const head = normName.split(",")[0] ?? normName;
    return normName.includes(normQuery) || normQuery.includes(head);
  });
  if (byName) {
    return { ticker: byTickerSafe(byName.ticker), name: byName.name, assetType: byName.assetType as ResolvedInstrument["assetType"], source: "portfolio" };
  }
  return null;
}

function byTickerSafe(t: string): string {
  return t.toUpperCase();
}

export interface ResolveInput {
  /** Raw user/model text: "SBER", "сбербанк", "Газпром, акции"… */
  query: string;
  /** Positions of the user portfolio (priority source). */
  positions: Array<{ ticker: string; name: string; assetType: string }>;
}

export function resolveInstrument({ query, positions }: ResolveInput): ResolvedInstrument | null {
  const normQuery = normalizeQuery(query);
  if (!normQuery) return null;

  const fromPortfolio = portfolioCandidate(positions, normQuery, normQuery);
  if (fromPortfolio) return fromPortfolio;

  for (const entry of INSTRUMENT_DIRECTORY) {
    if (entry.ticker.toLowerCase() === normQuery) {
      return { ticker: entry.ticker, name: entry.name, assetType: entry.assetType, source: "directory" };
    }
    const normName = normalizeQuery(entry.name);
    const head = normName.split(",")[0] ?? normName;
    if (normName.includes(normQuery) || (normQuery.length >= 3 && normQuery.includes(head))) {
      return { ticker: entry.ticker, name: entry.name, assetType: entry.assetType, source: "directory" };
    }
    for (const alias of entry.aliases) {
      const normAlias = normalizeQuery(alias);
      if (normQuery === normAlias || (normAlias.length >= 4 && normQuery.includes(normAlias))) {
        return { ticker: entry.ticker, name: entry.name, assetType: entry.assetType, source: "directory" };
      }
    }
  }

  // Not found: honest null — callers must fail with a clear error instead of
  // inventing data for an unknown ticker (demo scenario 5).
  return null;
}
