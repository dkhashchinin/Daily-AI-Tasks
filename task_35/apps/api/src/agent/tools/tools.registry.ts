import { Injectable } from "@nestjs/common";
import { z, type ZodTypeAny } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import type { DataMode } from "@investai/contracts";
import { ASSET_TYPE_LABELS } from "@investai/finance";
import { PortfolioService } from "../../portfolio/portfolio.service";
import { PriceHistoryService } from "../../portfolio/price-history.service";
import { RagService } from "../../rag/rag.service";
import { PrismaService } from "../../prisma/prisma.service";
import { ConfigService } from "../../config/config.service";
import { resolveInstrument } from "./resolve-instrument";
import {
  AddToWatchlistArgsSchema,
  CalculateAllocationArgsSchema,
  CreateNoteArgsSchema,
  CreatePriceAlertArgsSchema,
  DeleteNoteArgsSchema,
  DeletePriceAlertArgsSchema,
  GetPortfolioArgsSchema,
  GetPositionsArgsSchema,
  GetPriceHistoryArgsSchema,
  GetUserListsArgsSchema,
  RemoveFromWatchlistArgsSchema,
  SearchKnowledgeBaseArgsSchema,
} from "./tool-schemas";

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export interface ToolExecutionContext {
  requestId: string;
  userId: string;
  sessionId?: string;
  dataMode: DataMode;
  /** Parent AI telemetry aggregate (task 3), when available. */
  aiRequestId?: string | null;
}

export type ToolHandler<TSchema extends ZodTypeAny> = (
  args: z.infer<TSchema>,
  ctx: ToolExecutionContext,
) => Promise<unknown>;

export interface AgentTool {
  name: string;
  description: string;
  /** Mutating tools never execute in the agent loop — only via confirm. */
  mutates: boolean;
  schema: ZodTypeAny;
  jsonSchema: Record<string, unknown>;
  handler?: ToolHandler<ZodTypeAny>;
  /** Human-readable confirmation description for mutating tools. */
  describe?: (validatedArgs: unknown) => string;
}

/** Money for the model: rubles, never kopecks (see analysis.service). */
function rub(m: { amountMinor: number; currency: string }): { amount: number; currency: string } {
  return { amount: Math.round(m.amountMinor) / 100, currency: m.currency };
}

function percent(p: number): number {
  return Math.round(p * 100) / 100;
}

/** Zod -> JSON Schema for the provider (strips the $schema wrapper key). */
function toProviderJsonSchema(schema: ZodTypeAny): Record<string, unknown> {
  const toJson = zodToJsonSchema as unknown as (s: ZodTypeAny) => Record<string, unknown>;
  const json = toJson(schema);
  const { $schema, ...rest } = json;
  void $schema;
  return rest;
}

@Injectable()
export class ToolsRegistry {
  private readonly tools: Map<string, AgentTool>;

  constructor(
    private readonly portfolioService: PortfolioService,
    private readonly priceHistory: PriceHistoryService,
    private readonly rag: RagService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {
    this.tools = this.build();
  }

  get(name: string): AgentTool | undefined {
    return this.tools.get(name);
  }

  /** OpenAI function-calling array for the provider. */
  listForProvider(): Array<{ type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }> {
    return [...this.tools.values()].map((t) => ({
      type: "function" as const,
      function: { name: t.name, description: t.description, parameters: t.jsonSchema },
    }));
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  private build(): Map<string, AgentTool> {
    const defs: AgentTool[] = [
      {
        name: "get_portfolio",
        description:
          "Получить состав и стоимость портфеля пользователя: все позиции (тикер, название, тип, количество, средняя и текущая цена, стоимость, P/L), суммарная стоимость. Используй первым, когда нужны общие данные портфеля.",
        mutates: false,
        schema: GetPortfolioArgsSchema,
        jsonSchema: toProviderJsonSchema(GetPortfolioArgsSchema),
        handler: async () => this.getPortfolio(),
      },
      {
        name: "get_positions",
        description:
          "Получить позиции портфеля с фильтрами: тип актива, только прибыльные/только убыточные, лимит количества. Отсортированы по результату (худшие первыми по умолчанию для убыточных). Пример запроса «3 самые убыточные акции» → assetType=stock, losersOnly=true, limit=3.",
        mutates: false,
        schema: GetPositionsArgsSchema,
        jsonSchema: toProviderJsonSchema(GetPositionsArgsSchema),
        handler: async (args) => this.getPositions(args as z.infer<typeof GetPositionsArgsSchema>),
      },
      {
        name: "calculate_allocation",
        description:
          "Рассчитать распределение портфеля: по классам активов (asset), отраслям (sector) или компаниям (company). Возвращает суммы и доли в процентах. Все расчёты делает backend, не модель.",
        mutates: false,
        schema: CalculateAllocationArgsSchema,
        jsonSchema: toProviderJsonSchema(CalculateAllocationArgsSchema),
        handler: async (args) => this.calculateAllocation(args as z.infer<typeof CalculateAllocationArgsSchema>),
      },
      {
        name: "get_price_history",
        description:
          "Получить историю цены актива за период (1–365 дней). В mock-режиме данные детерминированно генерируются и помечены как демо. instrument — тикер или название («Сбербанк»).",
        mutates: false,
        schema: GetPriceHistoryArgsSchema,
        jsonSchema: toProviderJsonSchema(GetPriceHistoryArgsSchema),
        handler: async (args) => this.getPriceHistory(args as z.infer<typeof GetPriceHistoryArgsSchema>),
      },
      {
        name: "search_knowledge_base",
        description:
          "Поиск по базе знаний пользователя (стратегия, глоссарий, риски, путеводитель, демо-заметки). Возвращает фрагменты с названием документа-источника. ОБЯЗАТЕЛЬНО ссылайся на источники в ответе форматом [1], [2] в порядке фрагментов.",
        mutates: false,
        schema: SearchKnowledgeBaseArgsSchema,
        jsonSchema: toProviderJsonSchema(SearchKnowledgeBaseArgsSchema),
        handler: async (args, ctx) => this.searchKnowledgeBase(args as z.infer<typeof SearchKnowledgeBaseArgsSchema>, ctx),
      },
      {
        name: "get_user_lists",
        description:
          "Получить служебные данные пользователя: список наблюдения, записи дневника (с id и заголовками) и уведомления о цене (с id). Используй перед удалением записи или уведомления, чтобы указать точный id, а также когда пользователь спрашивает содержимое этих списков.",
        mutates: false,
        schema: GetUserListsArgsSchema,
        jsonSchema: toProviderJsonSchema(GetUserListsArgsSchema),
        handler: async () => this.getUserLists(),
      },
      {
        name: "add_to_watchlist",
        description:
          "Добавить актив в список наблюдения пользователя (изменяющее действие — требует подтверждения). instrument — тикер или название: это может быть как бумага из портфеля, так и любой популярный актив российского рынка из каталога (например, «Т-Технологии», «Газпром», SBER, «Фонд ликвидности»). Если пользователь просит добавить конкретный актив — вызывай инструмент, а не отказывайся.",
        mutates: true,
        schema: AddToWatchlistArgsSchema,
        jsonSchema: toProviderJsonSchema(AddToWatchlistArgsSchema),
        describe: (raw) => {
          const args = AddToWatchlistArgsSchema.parse(raw);
          return `Добавить «${args.instrument}» в список наблюдения`;
        },
        handler: async (args, ctx) => this.addToWatchlist(AddToWatchlistArgsSchema.parse(args), ctx),
      },
      {
        name: "create_note",
        description:
          "Создать запись в инвестиционном дневнике пользователя (изменяющее действие — требует подтверждения). title — заголовок, body — текст записи.",
        mutates: true,
        schema: CreateNoteArgsSchema,
        jsonSchema: toProviderJsonSchema(CreateNoteArgsSchema),
        describe: (raw) => {
          const args = CreateNoteArgsSchema.parse(raw);
          return `Создать заметку в дневнике: «${args.title}»`;
        },
        handler: async (args, ctx) => this.createNote(CreateNoteArgsSchema.parse(args), ctx),
      },
      {
        name: "create_price_alert",
        description:
          "Создать уведомление о цене (изменяющее действие — требует подтверждения). Требует direction (above/below) и priceRub. ЕСЛИ пользователь не назвал точное ценовое условие и цену — НЕ ВЫЗЫВАЙ инструмент, задай уточняющий вопрос. Не выдумывай цену сам.",
        mutates: true,
        schema: CreatePriceAlertArgsSchema,
        jsonSchema: toProviderJsonSchema(CreatePriceAlertArgsSchema),
        describe: (raw) => {
          const args = CreatePriceAlertArgsSchema.parse(raw);
          const word = args.direction === "above" ? "выше" : "ниже";
          return `Создать уведомление: цена «${args.instrument}» ${word} ${args.priceRub} ₽`;
        },
        handler: async (args, ctx) => this.createPriceAlert(CreatePriceAlertArgsSchema.parse(args), ctx),
      },
      {
        name: "remove_from_watchlist",
        description:
          "Удалить актив из списка наблюдения пользователя (изменяющее действие — требует подтверждения). instrument — тикер или название, как в списке. Список наблюдения может содержать активы, которых нет в портфеле, — удаляй по названию из списка.",
        mutates: true,
        schema: RemoveFromWatchlistArgsSchema,
        jsonSchema: toProviderJsonSchema(RemoveFromWatchlistArgsSchema),
        describe: (raw) => {
          const args = RemoveFromWatchlistArgsSchema.parse(raw);
          return `Удалить «${args.instrument}» из списка наблюдения`;
        },
        handler: async (args, ctx) => this.removeFromWatchlist(RemoveFromWatchlistArgsSchema.parse(args), ctx),
      },
      {
        name: "delete_note",
        description:
          "Удалить запись из инвестиционного дневника пользователя (изменяющее действие — требует подтверждения). Укажи noteId, если знаешь, иначе titleQuery — подстроку заголовка. Перед удалением без id получи записи через список дневника, чтобы не удалить не ту запись.",
        mutates: true,
        schema: DeleteNoteArgsSchema,
        jsonSchema: toProviderJsonSchema(DeleteNoteArgsSchema),
        describe: (raw) => {
          const args = DeleteNoteArgsSchema.parse(raw);
          return `Удалить запись дневника${args.titleQuery ? ` «${args.titleQuery}»` : ""}`;
        },
        handler: async (args, ctx) => this.deleteNote(DeleteNoteArgsSchema.parse(args), ctx),
      },
      {
        name: "delete_price_alert",
        description:
          "Удалить уведомление о цене пользователя (изменяющее действие — требует подтверждения). Укажи alertId, если знаешь, иначе instrument (тикер или название) и опционально direction.",
        mutates: true,
        schema: DeletePriceAlertArgsSchema,
        jsonSchema: toProviderJsonSchema(DeletePriceAlertArgsSchema),
        describe: (raw) => {
          const args = DeletePriceAlertArgsSchema.parse(raw);
          const word = args.direction === "above" ? "выше" : args.direction === "below" ? "ниже" : "";
          return `Удалить уведомление о цене${args.instrument ? ` «${args.instrument}»` : ""}${word ? ` ${word}` : ""}`.trim();
        },
        handler: async (args, ctx) => this.deletePriceAlert(DeletePriceAlertArgsSchema.parse(args), ctx),
      },
    ];

    return new Map(defs.map((d) => [d.name, d]));
  }

  // --- read tool implementations ---------------------------------------------

  private async getUserLists(): Promise<unknown> {
    const [watchlist, notes, alerts] = await Promise.all([
      this.prisma.watchlistItem.findMany({ orderBy: { createdAt: "asc" } }),
      this.prisma.note.findMany({ orderBy: { createdAt: "desc" } }),
      this.prisma.priceAlert.findMany({ orderBy: { createdAt: "desc" } }),
    ]);
    return {
      watchlist: watchlist.map((i) => ({ ticker: i.ticker, name: i.name })),
      notes: notes.map((n) => ({
        noteId: n.id,
        title: n.title,
        body: n.body.length > 200 ? `${n.body.slice(0, 200)}…` : n.body,
        createdAt: n.createdAt.toISOString(),
      })),
      alerts: alerts.map((a) => ({
        alertId: a.id,
        ticker: a.ticker,
        name: a.name,
        direction: a.direction,
        priceRub: a.priceMinor / 100,
      })),
    };
  }

  private async getPortfolio(): Promise<unknown> {
    const p = await this.portfolioService.getPortfolioResponse();
    return {
      isDemo: p.portfolio.isDemo,
      dataMode: p.dataMode,
      portfolioName: p.portfolio.name,
      currency: p.portfolio.currency,
      totalValue: rub(p.summary.totalValue),
      investedValue: rub(p.summary.investedValue),
      profitOrLoss: rub(p.summary.profitOrLoss),
      profitOrLossPercent: p.summary.profitOrLossPercent,
      positionsCount: p.summary.positionsCount,
      positions: p.summary.positions.map((m) => ({
        ticker: m.ticker,
        name: m.name,
        assetType: m.assetType,
        assetTypeLabel: ASSET_TYPE_LABELS[m.assetType],
        sector: m.sector,
        quantity: m.quantity,
        averagePrice: rub(m.averagePrice),
        currentPrice: rub(m.currentPrice),
        marketValue: rub(m.marketValue),
        profitOrLoss: rub(m.profitOrLoss),
        profitOrLossPercent: m.profitOrLossPercent,
        weightPercent: m.weightPercent,
      })),
      note:
        p.dataMode === "mock"
          ? "Демо-режим: статичный демонстрационный портфель, не реальные котировки."
          : undefined,
    };
  }

  private async getPositions(
    args: z.infer<typeof GetPositionsArgsSchema>,
  ): Promise<unknown> {
    const p = await this.portfolioService.getPortfolioResponse();
    let metrics = p.summary.positions;
    if (args.assetType) metrics = metrics.filter((m) => m.assetType === args.assetType);
    if (args.losersOnly) metrics = metrics.filter((m) => m.profitOrLoss.amountMinor < 0);
    if (args.profitableOnly) metrics = metrics.filter((m) => m.profitOrLoss.amountMinor > 0);
    // Sort by result: worst (biggest loss) first by default.
    metrics = [...metrics].sort((a, b) => a.profitOrLoss.amountMinor - b.profitOrLoss.amountMinor);
    const limited = metrics.slice(0, args.limit ?? 10);
    return {
      total: metrics.length,
      returned: limited.length,
      positions: limited.map((m) => ({
        ticker: m.ticker,
        name: m.name,
        assetType: m.assetType,
        assetTypeLabel: ASSET_TYPE_LABELS[m.assetType],
        sector: m.sector,
        quantity: m.quantity,
        averagePrice: rub(m.averagePrice),
        currentPrice: rub(m.currentPrice),
        marketValue: rub(m.marketValue),
        profitOrLoss: rub(m.profitOrLoss),
        profitOrLossPercent: m.profitOrLossPercent,
        weightPercent: m.weightPercent,
      })),
      note:
        p.dataMode === "mock"
          ? "Демо-режим: статичный демонстрационный портфель, не реальные котировки."
          : undefined,
    };
  }

  private async calculateAllocation(
    args: z.infer<typeof CalculateAllocationArgsSchema>,
  ): Promise<unknown> {
    const p = await this.portfolioService.getPortfolioResponse();
    const limit = args.limit ?? 10;
    const source =
      args.dimension === "asset"
        ? p.summary.assetAllocation
        : args.dimension === "sector"
          ? p.summary.sectorAllocation
          : p.summary.positions.map((m) => ({
              key: m.ticker,
              label: `${m.name} (${m.ticker})`,
              value: m.marketValue,
              weightPercent: m.weightPercent,
            }));
    return {
      dimension: args.dimension,
      currency: p.portfolio.currency,
      totalValue: rub(p.summary.totalValue),
      items: source.slice(0, limit).map((a) => ({
        label: a.label,
        value: rub(a.value),
        weightPercent: percent(a.weightPercent),
      })),
      note:
        p.dataMode === "mock"
          ? "Демо-режим: статичный демонстрационный портфель, не реальные котировки."
          : undefined,
    };
  }

  private async getPriceHistory(
    args: z.infer<typeof GetPriceHistoryArgsSchema>,
  ): Promise<unknown> {
    // Test failure mode (task 3, section 7): the tool fails deterministically.
    if (this.config.env.AI_TEST_FAILURE_MODE === "tool_error") {
      throw new ToolError(
        "TEST_FAILURE_MODE: get_price_history возвращает ошибку, т.к. включён AI_TEST_FAILURE_MODE=tool_error",
      );
    }
    const p = await this.portfolioService.getPortfolioResponse();
    const resolved = resolveInstrument({ query: args.instrument, positions: p.portfolio.positions });
    const pos = resolved ? p.portfolio.positions.find((cand) => cand.ticker === resolved.ticker) : undefined;
    if (!resolved || !pos) {
      throw new ToolError(
        `Инструмент «${args.instrument}» не найден ни в портфеле, ни в каталоге, либо история цен для него недоступна в ${p.dataMode}-режиме. Сообщи пользователю, что такой актив недоступен, не придумывай цену.`,
      );
    }
    return this.priceHistory.history(
      pos.ticker,
      pos.name,
      pos.currentPrice.amountMinor / 100,
      args.days ?? 30,
      // Position id is the T-Invest instrumentId (uid/figi) in live mode;
      // lets the service fetch real candles instead of the demo series.
      pos.id,
    );
  }

  private async searchKnowledgeBase(
    args: z.infer<typeof SearchKnowledgeBaseArgsSchema>,
    ctx?: ToolExecutionContext,
  ): Promise<unknown> {
    // Test failure mode (task 3, section 7): an artificial ~5s delay makes the
    // latency spike visible in tool/latency statistics.
    if (this.config.env.AI_TEST_FAILURE_MODE === "slow_tool") {
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    // Task 4 §6: the model may pass topK; otherwise the RAG service derives a
    // dynamic top-K (1-5) from the query length.
    const hits = await this.rag.search(args.query, args.topK ?? undefined, {
      aiRequestId: ctx?.aiRequestId ?? null,
    });
    return {
      results: hits.map((h, i) => ({
        ref: i + 1,
        source: h.documentTitle,
        sourceSlug: h.documentSlug,
        similarity: percent(h.similarity),
        text: h.text,
      })),
      citationsNote:
        hits.length > 0
          ? "Обязательно указывай источники в ответе как [1], [2] — по полю ref каждого фрагмента."
          : "Релевантных фрагментов не найдено. Скажи пользователю, что в базе знаний ответа нет, и не придумывай факты.",
    };
  }

  // --- mutating tool implementations (confirm-only) ---------------------------

  private async addToWatchlist(
    args: z.infer<typeof AddToWatchlistArgsSchema>,
    ctx: ToolExecutionContext,
  ): Promise<unknown> {
    const p = await this.portfolioService.getPortfolioResponse();
    const resolved = resolveInstrument({ query: args.instrument, positions: p.portfolio.positions });
    if (!resolved) {
      throw new ToolError(
        `Инструмент «${args.instrument}» не найден в каталоге. Сообщи пользователю и не добавляй его в наблюдение.`,
      );
    }
    const existing = await this.prisma.watchlistItem.findUnique({
      where: { userId_ticker: { userId: ctx.userId, ticker: resolved.ticker } },
    });
    if (existing) {
      return { created: false, alreadyPresent: true, ticker: resolved.ticker, name: resolved.name };
    }
    const item = await this.prisma.watchlistItem.create({
      data: { userId: ctx.userId, ticker: resolved.ticker, name: resolved.name },
    });
    return {
      created: true,
      ticker: item.ticker,
      name: item.name,
      createdAt: item.createdAt.toISOString(),
    };
  }

  private async createNote(
    args: z.infer<typeof CreateNoteArgsSchema>,
    ctx: ToolExecutionContext,
  ): Promise<unknown> {
    const note = await this.prisma.note.create({
      data: { userId: ctx.userId, title: args.title, body: args.body },
    });
    return { created: true, noteId: note.id, title: note.title, createdAt: note.createdAt.toISOString() };
  }

  private async createPriceAlert(
    args: z.infer<typeof CreatePriceAlertArgsSchema>,
    ctx: ToolExecutionContext,
  ): Promise<unknown> {
    const p = await this.portfolioService.getPortfolioResponse();
    const resolved = resolveInstrument({ query: args.instrument, positions: p.portfolio.positions });
    if (!resolved) {
      throw new ToolError(
        `Инструмент «${args.instrument}» не найден в каталоге. Сообщи пользователю и не создавай уведомление.`,
      );
    }
    const priceMinor = Math.round(args.priceRub * 100);
    const alert = await this.prisma.priceAlert.create({
      data: {
        userId: ctx.userId,
        ticker: resolved.ticker,
        name: resolved.name,
        direction: args.direction,
        priceMinor,
        currency: "RUB",
      },
    });
    return {
      created: true,
      alertId: alert.id,
      ticker: alert.ticker,
      name: alert.name,
      direction: alert.direction,
      priceRub: priceMinor / 100,
      note: "Уведомление сохранено; движок автоматического срабатывания появится позже.",
    };
  }

  // --- mutating removal tools (confirm-only) -----------------------------------

  private async removeFromWatchlist(
    args: z.infer<typeof RemoveFromWatchlistArgsSchema>,
    ctx: ToolExecutionContext,
  ): Promise<unknown> {
    // Watchlist items are always directory/portfolio tickers, but resolve the
    // user's wording first and fall back to an exact ticker match on the list.
    const p = await this.portfolioService.getPortfolioResponse();
    const resolved = resolveInstrument({ query: args.instrument, positions: p.portfolio.positions });
    const items = await this.prisma.watchlistItem.findMany({ where: { userId: ctx.userId } });
    const target =
      (resolved && items.find((i) => i.ticker === resolved.ticker)) ||
      items.find((i) => i.ticker.toUpperCase() === args.instrument.trim().toUpperCase());
    if (!target) {
      throw new ToolError(
        `«${args.instrument}» нет в списке наблюдения. Сообщи пользователю, что такого актива в списке нет, и ничего не удаляй.`,
      );
    }
    await this.prisma.watchlistItem.delete({ where: { id: target.id } });
    return { deleted: true, ticker: target.ticker, name: target.name };
  }

  private async deleteNote(
    args: z.infer<typeof DeleteNoteArgsSchema>,
    ctx: ToolExecutionContext,
  ): Promise<unknown> {
    let target: { id: string; title: string } | null = null;
    if (args.noteId) {
      const note = await this.prisma.note.findUnique({ where: { id: args.noteId } });
      if (note && note.userId === ctx.userId) target = { id: note.id, title: note.title };
    } else if (args.titleQuery) {
      const norm = args.titleQuery.toLowerCase().trim();
      const notes = await this.prisma.note.findMany({
        where: { userId: ctx.userId },
        orderBy: { createdAt: "desc" },
      });
      const matches = notes.filter((n) => n.title.toLowerCase().includes(norm));
      if (matches.length > 1) {
        throw new ToolError(
          `По запросу «${args.titleQuery}» найдено ${matches.length} записей (${matches
            .slice(0, 5)
            .map((n) => `«${n.title}»`)
            .join(", ")}). Уточни у пользователя, какую удалить, и повтори с noteId.`,
        );
      }
      target = matches.length > 0 ? { id: matches[0]!.id, title: matches[0]!.title } : null;
    }
    if (!target) {
      throw new ToolError(
        `Запись дневника не найдена${args.titleQuery ? ` по запросу «${args.titleQuery}»` : ""}. Сообщи пользователю и ничего не удаляй.`,
      );
    }
    await this.prisma.note.delete({ where: { id: target.id } });
    return { deleted: true, noteId: target.id, title: target.title };
  }

  private async deletePriceAlert(
    args: z.infer<typeof DeletePriceAlertArgsSchema>,
    ctx: ToolExecutionContext,
  ): Promise<unknown> {
    let alerts = await this.prisma.priceAlert.findMany({
      where: { userId: ctx.userId },
      orderBy: { createdAt: "desc" },
    });
    if (args.alertId) alerts = alerts.filter((a) => a.id === args.alertId);
    if (args.direction) alerts = alerts.filter((a) => a.direction === args.direction);
    if (!args.alertId && args.instrument) {
      const p = await this.portfolioService.getPortfolioResponse();
      const resolved = resolveInstrument({ query: args.instrument, positions: p.portfolio.positions });
      const norm = args.instrument.toLowerCase().trim();
      alerts = alerts.filter(
        (a) =>
          (resolved && a.ticker === resolved.ticker) ||
          a.ticker.toLowerCase() === norm ||
          a.name.toLowerCase().includes(norm),
      );
    }
    if (alerts.length === 0) {
      throw new ToolError(
        `Подходящих уведомлений о цене не найдено. Сообщи пользователю и ничего не удаляй.`,
      );
    }
    if (alerts.length > 1) {
      throw new ToolError(
        `Найдено ${alerts.length} подходящих уведомлений (${alerts
          .slice(0, 5)
          .map((a) => `${a.ticker} ${a.direction === "above" ? "выше" : "ниже"} ${a.priceMinor / 100} ₽`)
          .join("; ")}). Уточни у пользователя, какое удалить, и повтори с alertId.`,
      );
    }
    const target = alerts[0];
    if (!target) {
      throw new ToolError(`Подходящих уведомлений о цене не найдено. Сообщи пользователю и ничего не удаляй.`);
    }
    await this.prisma.priceAlert.delete({ where: { id: target.id } });
    return {
      deleted: true,
      alertId: target.id,
      ticker: target.ticker,
      direction: target.direction,
      priceRub: target.priceMinor / 100,
    };
  }
}
