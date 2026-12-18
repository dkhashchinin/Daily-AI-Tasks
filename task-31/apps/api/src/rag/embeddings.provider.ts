import { Injectable } from "@nestjs/common";
import { ConfigService } from "../config/config.service";
import { StructuredLogger } from "../common/logger";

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
  error?: { message?: string };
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
  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const { AI_BASE_URL, AI_API_KEY, AI_EMBEDDINGS_MODEL, EMBEDDING_DIMENSIONS, AI_TIMEOUT_MS } =
      this.config.env;
    if (!this.configured) {
      throw new EmbeddingError(
        "EMBEDDINGS_NOT_CONFIGURED",
        "Провайдер эмбеддингов не настроен (AI_BASE_URL / AI_API_KEY / AI_EMBEDDINGS_MODEL).",
      );
    }

    const base = AI_BASE_URL.replace(/\/+$/, "");
    const out: number[][] = new Array(texts.length);
    const BATCH = 16;
    for (let start = 0; start < texts.length; start += BATCH) {
      const batch = texts.slice(start, start + BATCH);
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
    }
    return out;
  }

  async embedOne(text: string): Promise<number[]> {
    const [vec] = await this.embed([text]);
    if (!vec) {
      throw new EmbeddingError("EMBEDDINGS_UNAVAILABLE", "Провайдер не вернул эмбеддинг для текста");
    }
    return vec;
  }
}
