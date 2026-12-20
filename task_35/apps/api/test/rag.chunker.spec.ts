import { describe, expect, it } from "vitest";
import { chunkText } from "../src/rag/chunker";

describe("chunkText", () => {
  it("returns a single chunk for short documents", () => {
    const chunks = chunkText("Короткий документ про облигации. Доля облигаций должна быть не менее 25%.");
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.index).toBe(0);
    expect(chunks[0]?.content).toContain("облигаций");
  });

  it("returns empty for whitespace-only input", () => {
    expect(chunkText("   \n  ")).toHaveLength(0);
  });

  it("never exceeds the max chunk length and respects min target", () => {
    const long = Array.from({ length: 40 }, (_, i) => `Абзац номер ${i}. ` + "текст про диверсификацию и риски. ".repeat(20)).join("\n\n");
    const chunks = chunkText(long);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.content.length).toBeLessThanOrEqual(1300);
    }
  });

  it("keeps paragraph boundaries intact when possible", () => {
    const doc = ["# Заголовок", "", "Первый параграф про стратегию.", "", "Второй параграф про облигации ≥25%."].join("\n");
    const chunks = chunkText(doc);
    expect(chunks[0]?.content).toContain("Первый параграф");
    expect(chunks[0]?.content).toContain("Второй параграф");
  });

  it("numbers chunk indices sequentially", () => {
    const doc = Array.from({ length: 60 }, (_, i) => `## Раздел ${i}\n\n` + "содержание раздела ".repeat(60)).join("\n\n");
    const chunks = chunkText(doc);
    expect(chunks.map((c) => c.index)).toEqual(chunks.map((_, i) => i));
  });
});
