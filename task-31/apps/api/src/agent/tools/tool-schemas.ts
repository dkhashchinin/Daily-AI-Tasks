import { z } from "zod";

/**
 * Zod schemas for the 8 agent tools (task 3). The same schema validates the
 * model-provided arguments on the backend and is converted to JSON Schema for
 * the provider (no hand-written duplication).
 */

// --- read tools (execute immediately) ---------------------------------------

export const GetPortfolioArgsSchema = z.object({}).strict();
export type GetPortfolioArgs = z.infer<typeof GetPortfolioArgsSchema>;

export const GetPositionsArgsSchema = z
  .object({
    assetType: z
      .enum(["stock", "bond", "etf", "currency", "cash"])
      .optional()
      .describe("Фильтр по типу актива"),
    losersOnly: z.boolean().optional().describe("true — только убыточные позиции"),
    profitableOnly: z.boolean().optional().describe("true — только прибыльные позиции"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe("Максимум позиций в ответе (по умолчанию 10)"),
  })
  .strict();
export type GetPositionsArgs = z.infer<typeof GetPositionsArgsSchema>;

export const CalculateAllocationArgsSchema = z
  .object({
    dimension: z
      .enum(["asset", "sector", "company"])
      .describe("Разрез распределения: классы активов / отрасли / компании"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe("Максимум групп в ответе (по умолчанию 10)"),
  })
  .strict();
export type CalculateAllocationArgs = z.infer<typeof CalculateAllocationArgsSchema>;

export const GetPriceHistoryArgsSchema = z
  .object({
    instrument: z
      .string()
      .min(2)
      .max(80)
      .describe("Актив: тикер или название (например, SBER или «Сбербанк»)"),
    days: z
      .number()
      .int()
      .min(1)
      .max(365)
      .optional()
      .describe("Период в календарных днях (по умолчанию 30, максимум 365)"),
  })
  .strict();
export type GetPriceHistoryArgs = z.infer<typeof GetPriceHistoryArgsSchema>;

export const SearchKnowledgeBaseArgsSchema = z
  .object({
    query: z.string().min(2).max(500).describe("Поисковый запрос по базе знаний"),
    topK: z.number().int().min(1).max(8).optional().describe("Сколько фрагментов вернуть (по умолчанию 5)"),
  })
  .strict();
export type SearchKnowledgeBaseArgs = z.infer<typeof SearchKnowledgeBaseArgsSchema>;

// --- mutating tools (execute ONLY after user confirmation) -------------------

export const AddToWatchlistArgsSchema = z
  .object({
    instrument: z
      .string()
      .min(2)
      .max(80)
      .describe("Актив для списка наблюдения: тикер или название"),
  })
  .strict();
export type AddToWatchlistArgs = z.infer<typeof AddToWatchlistArgsSchema>;

export const CreateNoteArgsSchema = z
  .object({
    title: z.string().min(1).max(200).describe("Короткий заголовок записи дневника"),
    body: z.string().min(1).max(5000).describe("Текст записи инвестиционного дневника"),
  })
  .strict();
export type CreateNoteArgs = z.infer<typeof CreateNoteArgsSchema>;

export const CreatePriceAlertArgsSchema = z
  .object({
    instrument: z.string().min(2).max(80).describe("Актив для уведомления: тикер или название"),
    direction: z
      .enum(["above", "below"])
      .describe("Условие: above — цена поднимется выше, below — опустится ниже"),
    priceRub: z.number().positive().max(10_000_000).describe("Ценовое условие в рублях (пользователь должен указать сам)"),
  })
  .strict();
export type CreatePriceAlertArgs = z.infer<typeof CreatePriceAlertArgsSchema>;
