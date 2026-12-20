import { Injectable } from "@nestjs/common";
import { ConfigService } from "../config/config.service";
import { BudgetService } from "./budget.service";
import type { BudgetMode } from "./budget.service";

export type AiRoute = "direct" | "cache" | "economy" | "standard" | "fallback";

export type RouteDecision =
  | { route: "direct"; answerKind: DirectAnswerKind }
  | { route: "economy" | "standard"; model: string; reason: string };

export type DirectAnswerKind = "portfolio_value" | "positions_count" | "top_gainer" | "top_loser" | "watchlist";

const DIRECT_RULES: Array<{ kind: DirectAnswerKind; patterns: RegExp[] }> = [
  {
    kind: "portfolio_value",
    patterns: [
      // "Сколько (сейчас/сегодня/примерно) стоит (мой) портфель" — anchored to
      // the portfolio, so stock-price questions ("сколько стоит SBER?") are
      // NOT direct-answered with the portfolio total.
      /сколько\s+(сейчас\s+|сегодня\s+|примерно\s+|там\s+)?стоит\s+(мой\s+|весь\s+|наш\s+)?портфел/i,
      /сколько\s+(стоил\w*)\s+(мой\s+|весь\s+|наш\s+)?портфел/i,
      /поч[её]м\s+(мой\s+|весь\s+)?портфел/i,
      /стоимость\s+(моего\s+)?портфел/i,
      /общая\s+стоимость/i,
      /итого(вая)?\s+стоимость/i,
      /капитал\s+портфел/i,
    ],
  },
  {
    kind: "positions_count",
    patterns: [
      /сколько\s+(позиций|активов|бумаг|инструментов)/i,
      /количество\s+(позиций|активов|бумаг|инструментов)/i,
      /кол-во\s+(позиций|активов|бумаг)/i,
    ],
  },
  {
    kind: "top_gainer",
    patterns: [
      /самая?\s+(прибыльн|доходн)/i,
      /лучший\s+актив/i,
      /наибольшая\s+прибыл/i,
      /топ\s*-?\s*(1|один)\s*(по\s*)?прибыл/i,
    ],
  },
  {
    kind: "top_loser",
    patterns: [
      /самая?\s+(убыточн|убыт)/i,
      /худший\s+актив/i,
      /наибольший\s+убыток/i,
      /(самая|максимальная)\s+(просадк|потер)/i,
    ],
  },
  {
    kind: "watchlist",
    patterns: [
      /(что|что\s+там)\s+в\s+(мо[её]м\s+)?(избран|списке\s+избран)/i,
      /(мо[иё]|моих)\s+(избранн|отслеживаем)/i,
      /\bwatchlist\b/i,
      /список\s+отслеживания/i,
    ],
  },
];

/**
 * Intent markers that MUST go through the full agent (mutations, actions,
 * confirmations, advice) — a DIRECT answer is never allowed for them.
 */
const MUTATING_INTENT =
  /(добав|удали|убер|созда|постав|напомин|заметк|купи|прода|отмен|подтверд|уведом|оповест|алерт)/i;

/** Questions that need reasoning/multi-step tools — never DIRECT. */
const COMPLEX_INTENT =
  /(анализ|проанализ|риск|диверсифик|стратег|совет|рекоменд|почему|что\s+если|сравн|долю|аллокаци|перспектив|прогноз)/i;

/**
 * Deterministic model router (task 4, section 5). No extra AI classification
 * call: rules are regex-based, cheap and auditable. Ambiguity (two different
 * direct kinds matching, or mutating/complex intent) falls through to the
 * agent loop.
 */
@Injectable()
export class ModelRouter {
  constructor(
    private readonly config: ConfigService,
    private readonly budget: BudgetService,
  ) {}

  /**
   * Resolves the route for an agent-chat message. `route` "cache" is set by
   * the cache layer and never produced here.
   */
  routeForChat(message: string): RouteDecision {
    if (this.config.env.AI_DIRECT_ENABLED && !MUTATING_INTENT.test(message)) {
      const matched = DIRECT_RULES.map((rule) =>
        rule.patterns.some((p) => p.test(message)) ? rule.kind : null,
      ).filter((k): k is DirectAnswerKind => k !== null);
      const unique = [...new Set(matched)];
      const first = unique[0];
      if (unique.length === 1 && first !== undefined && !COMPLEX_INTENT.test(message)) {
        return { route: "direct", answerKind: first };
      }
    }
    return this.routeForNoToolCall();
  }

  /**
   * Resolves the model for AI calls that do NOT need tool calling
   * (portfolio analysis, RAG-adjacent tasks) based on the budget mode.
   */
  routeForNoToolCall(): { route: "economy" | "standard"; model: string; reason: string } {
    const standard = this.config.env.AI_MODEL;
    const economy = this.config.env.AI_ECONOMY_MODEL;
    const mode = this.budgetModeSafe();
    if (economy && (mode === "ECONOMY" || mode === "WARNING")) {
      return { route: "economy", model: economy, reason: `budget mode ${mode}` };
    }
    return { route: "standard", model: standard, reason: mode === "NORMAL" ? "default" : `budget mode ${mode}` };
  }

  private budgetModeSafe(): BudgetMode {
    // Synchronous best-effort: the cached status is refreshed by the gateway
    // on each reserve; if the cache is empty the mode defaults to NORMAL.
    return this.budget.cachedMode() ?? "NORMAL";
  }

  /** True when the message looks mutating/complex and must reach the agent. */
  isAgentRequired(message: string): boolean {
    return MUTATING_INTENT.test(message) || COMPLEX_INTENT.test(message);
  }
}
