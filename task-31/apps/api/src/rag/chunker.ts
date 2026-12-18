/**
 * Splits markdown/plain text into chunks of 800–1200 characters with ~150
 * characters of overlap between consecutive chunks (task 5 requirements).
 *
 * Splitting respects paragraph boundaries ("\n\n") first, then sentences.
 * Pure function — fully unit-testable, no I/O.
 */

export const CHUNK_MIN_TARGET = 800;
export const CHUNK_MAX = 1200;
export const CHUNK_OVERLAP = 150;

function splitLongBlock(block: string): string[] {
  // Split by sentence enders, keeping the punctuation.
  const sentences = block.match(/[^.!?…]+[.!?…]*\s*/g) ?? [block];
  const parts: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    if (sentence.length > CHUNK_MAX) {
      if (current.trim()) parts.push(current);
      current = "";
      // Extremely long "sentence" (e.g. a huge line) — hard-split by length.
      for (let i = 0; i < sentence.length; i += CHUNK_MAX) {
        parts.push(sentence.slice(i, i + CHUNK_MAX));
      }
      continue;
    }
    if (current.length + sentence.length > CHUNK_MAX && current.length >= CHUNK_MIN_TARGET / 2) {
      parts.push(current);
      current = sentence;
    } else {
      current += sentence;
    }
  }
  if (current.trim()) parts.push(current);
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

/** Normalizes markdown: strips headers/bullets/quotes markers into plain text. */
function normalize(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*]\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface TextChunk {
  index: number;
  content: string;
}

export function chunkText(text: string): TextChunk[] {
  const normalized = normalize(text);
  if (!normalized) return [];

  const blocks = normalized
    .split(/\n\n+/)
    .map((b) => b.trim())
    .filter((b) => b.length > 0);

  const pieces: string[] = [];
  for (const block of blocks) {
    if (block.length > CHUNK_MAX) {
      pieces.push(...splitLongBlock(block));
    } else {
      pieces.push(block);
    }
  }

  const chunks: string[] = [];
  let current = "";
  const flush = (tail: boolean) => {
    const trimmed = current.trim();
    if (trimmed) chunks.push(trimmed);
    current = tail && trimmed ? trimmed.slice(-CHUNK_OVERLAP) : "";
  };

  for (const piece of pieces) {
    const candidate = current ? `${current}\n\n${piece}` : piece;
    if (candidate.length > CHUNK_MAX) {
      // Flush what we have; next chunk starts from the overlap tail.
      const hadContent = current.trim().length > 0;
      flush(true);
      const withTail = current ? `${current}\n\n${piece}` : piece;
      current = hadContent && withTail.length <= CHUNK_MAX ? withTail : piece;
    } else {
      current = candidate;
    }
  }
  const rest = current.trim();
  if (rest) chunks.push(rest);

  // Enforce the hard max (tail + piece may still exceed in rare cases).
  return chunks.map((content, index) => ({
    index,
    content: content.length > CHUNK_MAX ? content.slice(0, CHUNK_MAX) : content,
  }));
}
