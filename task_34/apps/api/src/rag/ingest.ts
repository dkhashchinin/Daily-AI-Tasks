import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { RagService } from "./rag.service";
import { EmbeddingError } from "./embeddings.provider";const REQUIRED_DOCS: Array<{ slug: string; title: string; file: string }> = [
  { slug: "my-investment-strategy", title: "Моя инвестиционная стратегия", file: "my-investment-strategy.md" },
  { slug: "investor-glossary", title: "Глоссарий инвестора", file: "investor-glossary.md" },
  {
    slug: "risk-and-diversification",
    title: "Концентрация, диверсификация и риски",
    file: "risk-and-diversification.md",
  },
  { slug: "investai-guide", title: "Путеводитель по InvestAI", file: "investai-guide.md" },
  {
    slug: "portfolio-companies-demo",
    title: "Демо-заметки по компаниям портфеля",
    file: "portfolio-companies-demo.md",
  },
];

export interface IngestReport {
  docsDir: string;
  processed: Array<{ slug: string; chunks: number; skipped: boolean; reason?: string }>;
  warnings: string[];
  ok: boolean;
}

/** Ingests every required knowledge-base document. Idempotent unless force. */
export async function ingestKnowledgeBase(
  rag: RagService,
  docsDir: string,
  force = false,
): Promise<IngestReport> {
  const report: IngestReport = { docsDir, processed: [], warnings: [], ok: true };

  try {
    // Fail fast (with a clear warning) when the directory is missing/unreadable.
    readdirSync(docsDir);
  } catch (err) {
    report.ok = false;
    report.warnings.push(`Не удалось прочитать каталог документов ${docsDir}: ${(err as Error).message}`);
    return report;
  }

  for (const doc of REQUIRED_DOCS) {
    const path = join(docsDir, doc.file);
    try {
      if (!statSync(path).isFile()) throw new Error("not a file");
    } catch {
      report.ok = false;
      report.warnings.push(`Документ отсутствует: ${path}`);
      continue;
    }
    const content = readFileSync(path, "utf-8");
    try {
      const result = await rag.ingestDocument(
        {
          slug: doc.slug,
          title: doc.title,
          sourcePath: doc.file,
          content,
        },
        force,
      );
      report.processed.push({ slug: doc.slug, chunks: result.chunks, skipped: result.skipped, reason: result.reason });
    } catch (err) {
      if (err instanceof EmbeddingError && err.code === "EMBEDDING_DIMENSION_MISMATCH") {
        report.ok = false;
        report.warnings.push(`${doc.slug}: ${err.message}`);
      } else if (err instanceof EmbeddingError && err.code === "EMBEDDINGS_NOT_CONFIGURED") {
        report.warnings.push(`${doc.slug}: ${err.message}`);
      } else {
        report.ok = false;
        report.warnings.push(`${doc.slug}: ошибка ingestion: ${(err as Error).message}`);
      }
    }
  }
  return report;
}
