import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "../config/config.service";
import { PrismaService } from "../prisma/prisma.service";
import { TelemetryService } from "../telemetry/telemetry.service";
import { EmbeddingError, EmbeddingsProvider } from "./embeddings.provider";
import { chunkText } from "./chunker";

export interface RagHit {
  documentSlug: string;
  documentTitle: string;
  chunkIndex: number;
  text: string;
  /** Cosine similarity (1 = identical). */
  similarity: number;
}

export interface RagSearchMeta {
  /** Parent AI telemetry aggregate, when the search runs inside an AI request. */
  aiRequestId?: string | null;
}

/** Converts a float vector to pgvector's text literal `[1,2,3]`. */
export function toPgVectorText(vec: number[]): string {
  return `[${vec.join(",")}]`;
}

/**
 * RAG storage and search on PostgreSQL + pgvector (cosine distance).
 *
 * - Ingestion is idempotent per document: a document is (re)indexed only when
 *   its content hash changed or chunks are missing.
 * - Search: top-K by cosine similarity above KNOWLEDGE_RELEVANCE_THRESHOLD.
 */
@Injectable()
export class RagService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly embeddings: EmbeddingsProvider,
    private readonly config: ConfigService,
    private readonly telemetry: TelemetryService,
  ) {}

  async ingestDocument(
    input: {
      slug: string;
      title: string;
      sourcePath: string;
      content: string;
    },
    force = false,
  ): Promise<{ skipped: boolean; chunks: number; reason?: string }> {
    const contentHash = createHash("sha256").update(input.content).digest("hex");

    const existing = await this.prisma.knowledgeDocument.findUnique({
      where: { slug: input.slug },
      include: { chunks: { select: { id: true }, take: 1 } },
    });

    if (!force && existing && existing.contentHash === contentHash && existing.chunks.length > 0 && existing.ingestedAt !== null) {
      return { skipped: true, chunks: existing.chunkCount, reason: "unchanged" };
    }

    const chunks = chunkText(input.content);
    if (!this.embeddings.configured) {
      // Register the document so the catalog is visible; embedding happens on
      // a later ingestion run once the provider is configured.
      await this.prisma.$transaction(async (tx) => {
        const doc = await tx.knowledgeDocument.upsert({
          where: { slug: input.slug },
          create: {
            slug: input.slug,
            title: input.title,
            sourcePath: input.sourcePath,
            contentHash,
            chunkCount: chunks.length,
            ingestedAt: null,
          },
          update: { title: input.title, sourcePath: input.sourcePath, contentHash, ingestedAt: null },
        });
        await tx.knowledgeChunk.deleteMany({ where: { documentId: doc.id } });
      });
      return { skipped: false, chunks: 0, reason: "embeddings_not_configured" };
    }

    const vectors = await this.embeddings.embed(chunks.map((c) => c.content));
    await this.prisma.$transaction(async (tx) => {
      const doc = await tx.knowledgeDocument.upsert({
        where: { slug: input.slug },
        create: {
          slug: input.slug,
          title: input.title,
          sourcePath: input.sourcePath,
          contentHash,
          chunkCount: chunks.length,
          ingestedAt: new Date(),
        },
        update: { title: input.title, sourcePath: input.sourcePath, contentHash, ingestedAt: new Date() },
      });
      await tx.knowledgeChunk.deleteMany({ where: { documentId: doc.id } });
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const vector = vectors[i];
        if (!chunk || !vector) {
          throw new EmbeddingError(
            "EMBEDDINGS_UNAVAILABLE",
            "Количество векторов не совпало с количеством чанков",
          );
        }
        await tx.$executeRaw`INSERT INTO "KnowledgeChunk" ("id", "documentId", "idx", "content", "embedding", "createdAt")
          VALUES (gen_random_uuid(), ${doc.id}, ${chunk.index}, ${chunk.content}, ${toPgVectorText(vector)}::vector, now())`;
      }
    });
    return { skipped: false, chunks: chunks.length };
  }

  async search(
    query: string,
    topK = this.config.env.KNOWLEDGE_TOP_K,
    meta?: RagSearchMeta,
  ): Promise<RagHit[]> {
    if (!query.trim()) return [];
    if (!this.embeddings.configured) return [];
    const startedAt = Date.now();
    try {
      const vec = await this.embeddings.embedOne(query, { aiRequestId: meta?.aiRequestId ?? null });
      const embeddingLatencyMs = Date.now() - startedAt;
      const threshold = this.config.env.KNOWLEDGE_RELEVANCE_THRESHOLD;

      const rows = await this.prisma.$queryRaw<
        Array<{
          slug: string;
          title: string;
          idx: number;
          content: string;
          similarity: number;
        }>
      >`
        SELECT d."slug" AS slug, d."title" AS title, c."idx" AS idx, c."content" AS content,
               1 - (c."embedding" <=> ${toPgVectorText(vec)}::vector) AS similarity
        FROM "KnowledgeChunk" c
        JOIN "KnowledgeDocument" d ON d."id" = c."documentId"
        WHERE d."ingestedAt" IS NOT NULL
        ORDER BY c."embedding" <=> ${toPgVectorText(vec)}::vector
        LIMIT ${topK}
      `;

      const hits = rows
        .filter((r) => r.similarity >= threshold)
        .map((r) => ({
          documentSlug: r.slug,
          documentTitle: r.title,
          chunkIndex: r.idx,
          text: r.content,
          similarity: Number(r.similarity),
        }));

      // Metadata only: counts and sizes, never the query or chunk text.
      await this.telemetry.recordRagSearch({
        aiRequestId: meta?.aiRequestId ?? null,
        durationMs: Date.now() - startedAt,
        embeddingLatencyMs,
        chunksReturned: hits.length,
        contextChars: hits.reduce((sum, h) => sum + h.text.length, 0),
        status: "success",
      });
      return hits;
    } catch (err) {
      await this.telemetry.recordRagSearch({
        aiRequestId: meta?.aiRequestId ?? null,
        durationMs: Date.now() - startedAt,
        embeddingLatencyMs: Date.now() - startedAt,
        chunksReturned: 0,
        contextChars: 0,
        status: "error",
      });
      throw err;
    }
  }
}
