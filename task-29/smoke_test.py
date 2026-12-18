# -*- coding: utf-8 -*-
"""Смоук-тест компонентов RAG (не для бенчмарка)."""
import json

from rag import context, retrieval, schema

Q = "Какая ставка НДФЛ с 2025 года применяется, если годовой доход не превышает 2,4 млн рублей?"

hits = retrieval.search("structural", Q, topk=5)
print("retrieval top-5:")
for h in hits:
    print(f"  {h['score']:.3f} {h['title']} :: {h['section'][:50]} ({h['chars']} sym)")
print()
for strat in ("full", "budget", "compress"):
    c = context.build_context(strat, hits, Q)
    print(f"{strat:9}: {c['chars_after']:>6} симв ~{c['est_tokens']:>5} tok, "
          f"блоков {c['n_blocks']}, урезано {c['truncated']}, отброшено {c['dropped']}")
print()
c = context.build_context("compress", hits, Q)
blocks = c["blocks"]

good = {
    "answer": "Ставка НДФЛ — 13% для дохода до 2,4 млн рублей в год.",
    "enough_context": True,
    "confidence": "high",
    "sources": [{"file": blocks[0]["title"],
                 "quote": "ставка — 13%, если годовой доход не превышает 2,4 млн рублей"}],
}
parsed, errs = schema.validate(
    "```json\n" + json.dumps(good, ensure_ascii=False) + "\n```", blocks)
print("валидатор, корректный ответ:", "OK" if parsed else errs)

bad = {
    "answer": "Ставка 13%.",
    "enough_context": True,
    "confidence": "high",
    "sources": [{"file": "крипт.txt",
                 "quote": "ставка налога на биткоин составляет семь процентов"}],
}
parsed, errs = schema.validate(json.dumps(bad, ensure_ascii=False), blocks)
print("валидатор, сочинённая цитата:",
      "ОТЛОВЛЕНА" if not parsed and any("сочинена" in e for e in errs) else f"ПРОПУСК: {errs}")

lazy = {"answer": "Это вопрос про ключевую ставку, смотрите сайт ЦБ.",
        "enough_context": False, "confidence": "low", "sources": []}
parsed, errs = schema.validate(json.dumps(lazy, ensure_ascii=False), blocks)
print("валидатор, отказ без «не знаю»:",
      "ОТЛОВЛЕН" if not parsed and any("не знаю" in e for e in errs) else f"ПРОПУСК: {errs}")

# ---- indexer (панель «Индекс»): строим во временных каталогах, корпус не трогаем
import sys
import tempfile
from pathlib import Path

import indexer as ix

tmp = Path(tempfile.mkdtemp(prefix="rag28-smoke-"))
ix.ROOT = tmp
ix.UPLOAD_DIR = tmp / "uploads"
ix.INDEX_DIR = tmp / "index"
ix.UPLOAD_DIR.mkdir(parents=True)
(ix.UPLOAD_DIR / "note.md").write_text(
    "# Заголовок\n\nАмортизация облигации — постепенный возврат номинала.\n", encoding="utf-8")
(ix.UPLOAD_DIR / "code.py").write_text(
    "def add(a, b):\n    \"\"\"Складывает.\"\"\"\n    return a + b\n", encoding="utf-8")
summary = ix.build_index()
fixed_n = summary["fixed"]["chunks"]
struct_n = summary["structural"]["chunks"]
again = ix.build_index()
deterministic = (again["fixed"]["chunks"] == fixed_n
                 and again["structural"]["chunks"] == struct_n)
hits = ix.search("structural", "амортизация", topk=3)
print(f"indexer: fixed={fixed_n} structural={struct_n}, "
      f"детерминизм={'OK' if deterministic else 'ПРОВАЛ'}, "
      f"поиск={'OK' if hits else 'ПУСТО'}, stale={ix.is_stale()}")
ix.clear_index()
print(f"indexer clear: uploads={len(ix.list_uploads())}, "
      f"чанков={ix.index_chunk_count('structural')}")
