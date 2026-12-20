import { Injectable } from "@nestjs/common";
import { ConfigService } from "../config/config.service";
import { StructuredLogger } from "../common/logger";
import { TelemetryService } from "../telemetry/telemetry.service";
import { caches } from "../gateway/caches";
import { hashKey } from "../gateway/llm-cache";

export class EmbeddingError extends Error {
  constructor(
    readonly code: "EMBEDDINGS_NOT_CONFIGURED" | "EMBEDDINGS_UNAVAILABLE" | "EMBEDDING_DIMENSION_MISMATCH",
    message: string,
  ) {
    super(message);
    this.name = "EmbeddingError";
  }
}

interface EmbeddingsWireResponse {
  data?: Array<{ embedding?: number[]; index?: number }>;
  usage?: { prompt_tokens?: number; total_tokens?: number };
  error?: { message?: string };
}

/** Optional telemetry context attached by the caller. */
export interface EmbedMeta {
  aiRequestId?: string | null;
}

/**
 * OpenAI-compatible embeddings provider (`POST {AI_BASE_URL}/embeddings`).
 * Model and expected dimension come strictly from env
 * (AI_EMBEDDINGS_MODEL / EMBEDDING_DIMENSIONS) — no hardcode.
 */
@Injectable()
export class EmbeddingsProvider {
  constructor(
    private readonly config: ConfigService,
    private readonly telemetry: TelemetryService,
    private readonly logger: StructuredLogger,
  ) {}

  get model(): string {
    return this.config.env.AI_EMBEDDINGS_MODEL;
  }

  get configured(): boolean {
    const { AI_BASE_URL, AI_API_KEY, AI_EMBEDDINGS_MODEL } = this.config.env;
    return Boolean(AI_BASE_URL && AI_API_KEY && AI_EMBEDDINGS_MODEL);
  }

  /** Embeds a batch of texts; input order is preserved. */
  async embed(texts: string[], meta?: EmbedMeta): Promise<number[][]> {
    if (texts.length === 0) return [];
    const { AI_BASE_URL, AI_API_KEY, AI_EMBEDDINGS_MODEL, EMBEDDING_DIMENSIONS, AI_TIMEOUT_MS } =
      this.config.env;
    if (!this.configured) {
      throw new EmbeddingError(
        "EMBEDDINGS_NOT_CONFIGURED",
        "Провайдер эмбеддингов не настроен (AI_BASE_URL / AI_API_KEY / AI_EMBEDDINGS_MODEL).",
      );
    }
    // Test failure mode (task 3, section 7) also covers the embeddings calls.
    if (this.config.env.AI_TEST_FAILURE_MODE === "provider_unavailable") {
      throw new EmbeddingError(
        "EMBEDDINGS_UNAVAILABLE",
        "AI_PROVIDER_UNAVAILABLE: тестовый режим AI_TEST_FAILURE_MODE=provider_unavailable",
      );
    }

    const base = AI_BASE_URL.replace(/\/+$/, "");
    const out: number[][] = new Array(texts.length);
    const BATCH = 16;
    for (let start = 0; start < texts.length; start += BATCH) {
      const batch = texts.slice(start, start + BATCH);
      const startedAt = Date.now();
      try {
        const res = await fetch(`${base}/embeddings`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${AI_API_KEY}` },
          body: JSON.stringify({ model: AI_EMBEDDINGS_MODEL, input: batch }),
          signal: AbortSignal.timeout(AI_TIMEOUT_MS),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new EmbeddingError(
            "EMBEDDINGS_UNAVAILABLE",
            `Провайдер эмбеддингов вернул HTTP ${res.status}: ${text.slice(0, 200)}`,
          );
        }
        const body = (await res.json()) as EmbeddingsWireResponse;
        const items = body.data ?? [];
        if (items.length !== batch.length) {
          throw new EmbeddingError(
            "EMBEDDINGS_UNAVAILABLE",
            `Провайдер вернул ${items.length} эмбеддингов на ${batch.length} текстов`,
          );
        }
        for (const item of items) {
          const vec = item.embedding;
          if (!Array.isArray(vec) || vec.length === 0) {
            throw new EmbeddingError("EMBEDDINGS_UNAVAILABLE", "Пустой эмбеддинг в ответе провайдера");
          }
          if (vec.length !== EMBEDDING_DIMENSIONS) {
            throw new EmbeddingError(
              "EMBEDDING_DIMENSION_MISMATCH",
              `Размерность эмбеддингов модели ${AI_EMBEDDINGS_MODEL} = ${vec.length}, а EMBEDDING_DIMENSIONS = ${EMBEDDING_DIMENSIONS}. ` +
                `Обновите EMBEDDING_DIMENSIONS и пересоздайте колонку вектора (см. docs/model-selection.md), затем выполните переиндексацию (kb:ingest).`,
            );
          }
          out[start + (item.index ?? 0)] = vec;
        }
        // Telemetry: metadata only (tokens, latency, status) — no text content.
        await this.telemetry.recordModelCall({
          aiRequestId: meta?.aiRequestId ?? null,
          provider: "openai-compatible",
          model: AI_EMBEDDINGS_MODEL,
          callType: "embedding",
          inputTokens: typeof body.usage?.prompt_tokens === "number" ? body.usage.prompt_tokens : null,
          outputTokens: null,
          cachedTokens: null,
          latencyMs: Date.now() - startedAt,
          status: "success",
          attempt: 1,
        });
      } catch (err) {
        await this.telemetry.recordModelCall({
          aiRequestId: meta?.aiRequestId ?? null,
          provider: "openai-compatible",
          model: AI_EMBEDDINGS_MODEL,
          callType: "embedding",
          latencyMs: Date.now() - startedAt,
          status: "error",
          errorType: err instanceof EmbeddingError ? err.code : "EMBEDDINGS_UNAVAILABLE",
          errorMessage: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
          attempt: 1,
        });
        throw err;
      }
    }
    return out;
  }

  async embedOne(text: string, meta?: EmbedMeta): Promise<number[]> {
    // Task 4 §4: embeddings cache for single-query lookups (the RAG hot path).
    // Ingestion batches are one-shot and stay uncached.
    const cacheKey = hashKey("emb", this.model, text.trim().toLowerCase());
    const hit = caches.embeddings.get<{ vector: number[] }>(cacheKey);
    if (hit) {
      this.telemetry.observeCache("embeddings", true);
      return hit.value.vector;
    }
    this.telemetry.observeCache("embeddings", false);
    const [vec] = await this.embed([text], meta);
    if (!vec) {
      throw new EmbeddingError("EMBEDDINGS_UNAVAILABLE", "Провайдер не вернул эмбеддинг для текста");
    }
    caches.embeddings.set(cacheKey, { vector: vec }, this.config.env.AI_CACHE_EMBEDDINGS_TTL_MS, {
      createdAt: new Date().toISOString(),
    });
    return vec;
  }
}
