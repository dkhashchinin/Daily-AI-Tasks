/**
 * Pricing seed (task 3): loads model tariffs from a JSON file into ModelPricing.
 *
 * Prices are NEVER invented here. The file is filled manually from the
 * provider's official price list; see infra/pricing.example.json and
 * docs/monitoring.md ("Тарифы и стоимость").
 *
 * Usage: pnpm --filter @investai/api pricing:seed
 *   AI_PRICING_FILE (default infra/pricing.example.json) points at the file.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { bootstrapScriptContext, shutdownScriptContext } from "./script-context";

const PricingEntrySchema = z.object({
  model: z.string().min(1),
  provider: z.string().min(1),
  /** RUB per 1M prompt tokens (non-cached). */
  priceInputPer1M: z.number().min(0),
  /** RUB per 1M completion tokens. */
  priceOutputPer1M: z.number().min(0),
  /** RUB per 1M cached prompt tokens, when the provider discounts them. */
  priceCachedPer1M: z.number().min(0).nullish(),
  /** RUB per 1M input tokens for embedding models. */
  priceEmbeddingPer1M: z.number().min(0).nullish(),
  currency: z.string().min(1).default("RUB"),
  /** ISO date the tariff becomes effective; defaults to now. */
  effectiveFrom: z.string().min(1).optional(),
  /** Where this price came from (price page URL, contract, ...). */
  source: z.string().min(1),
});

const PricingFileSchema = z.object({
  pricing: z.array(PricingEntrySchema),
});

async function main(): Promise<void> {
  const ctx = bootstrapScriptContext();
  try {
    const filePath = resolve(
      process.env.AI_PRICING_FILE?.trim() || "infra/pricing.example.json",
    );
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(filePath, "utf-8"));
    } catch {
      ctx.logger.warn(
        `pricing-seed: файл ${filePath} не найден или не является JSON. Тарифы не загружены — стоимость будет costStatus=unknown. Заполните копию infra/pricing.example.json по официальному прайсу провайдера.`,
        "pricing-seed",
      );
      return;
    }

    const parsed = PricingFileSchema.safeParse(raw);
    if (!parsed.success) {
      ctx.logger.warn(
        `pricing-seed: некорректная структура файла ${filePath}: ${parsed.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ")}. Тарифы не загружены.`,
        "pricing-seed",
      );
      return;
    }

    if (parsed.data.pricing.length === 0) {
      ctx.logger.warn(
        "pricing-seed: список тарифов пуст (шаблон ещё не заполнен) — стоимость вызовов останется unknown, пока тарифы не внесут вручную.",
        "pricing-seed",
      );
      return;
    }

    let created = 0;
    let skipped = 0;
    for (const entry of parsed.data.pricing) {
      const effectiveFrom = entry.effectiveFrom ? new Date(entry.effectiveFrom) : new Date();
      if (Number.isNaN(effectiveFrom.getTime())) {
        ctx.logger.warn(`pricing-seed: некорректная дата effectiveFrom для ${entry.model} — пропущен`, "pricing-seed");
        skipped++;
        continue;
      }
      const existing = await ctx.prisma.modelPricing.findUnique({
        where: { model_effectiveFrom: { model: entry.model, effectiveFrom } },
      });
      if (existing) {
        skipped++;
        continue;
      }
      await ctx.prisma.modelPricing.create({
        data: {
          model: entry.model,
          provider: entry.provider,
          priceInputPer1M: entry.priceInputPer1M,
          priceOutputPer1M: entry.priceOutputPer1M,
          priceCachedPer1M: entry.priceCachedPer1M ?? null,
          priceEmbeddingPer1M: entry.priceEmbeddingPer1M ?? null,
          currency: entry.currency,
          effectiveFrom,
          source: entry.source,
        },
      });
      created++;
      ctx.logger.log(`pricing-seed: тариф ${entry.model} (effectiveFrom ${effectiveFrom.toISOString()}) добавлен`, "pricing-seed");
    }

    ctx.logger.log(`pricing-seed: готово — добавлено ${created}, пропущено ${skipped}`, "pricing-seed");
  } finally {
    await shutdownScriptContext(ctx);
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`pricing-seed failed: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
