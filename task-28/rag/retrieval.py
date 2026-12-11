"""Локальный retrieval по индексу из task-21.

Индекс (data/index/index_*.json) — чанки + предвычисленные hash n-gram
эмбеддинги (512 измерений). На запрос эмбеддинг считается так же, как в
indexer.py task-21 (unigram+bigram, md5-хеш в измерение, знак, L2-норма),
поиск — косинусная близость. Сети нет: всё считается на CPU за миллисекунды.
"""
from __future__ import annotations

import hashlib
import json
import math
import re
import threading
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INDEX_DIR = ROOT / "data" / "index"

EMBED_DIM = 512
_TOKEN_RE = re.compile(r"[a-zа-яё0-9_]+")

_lock = threading.Lock()
_cache: dict[str, dict] = {}


def _tokenize(text: str) -> list[str]:
    return _TOKEN_RE.findall(text.lower())


def embed(text: str) -> list[float]:
    """Та же функция эмбеддинга, что в task-21: hash n-gram uni+bi, L2-норма."""
    v = [0.0] * EMBED_DIM
    tokens = _tokenize(text)
    grams = tokens + [f"{a}_{b}" for a, b in zip(tokens, tokens[1:])]
    for gram, count in Counter(grams).items():
        h = int(hashlib.md5(gram.encode("utf-8")).hexdigest(), 16)
        idx = h % EMBED_DIM
        sign = 1.0 if (h >> 16) & 1 == 0 else -1.0
        v[idx] += sign * count
    norm = math.sqrt(sum(x * x for x in v))
    if norm > 0:
        v = [x / norm for x in v]
    return v


def load_index(strategy: str = "structural") -> dict | None:
    """Загрузить индекс стратегии (кэш в памяти процесса)."""
    with _lock:
        if strategy in _cache:
            return _cache[strategy]
    path = INDEX_DIR / f"index_{strategy}.json"
    if not path.is_file():
        return None
    data = json.loads(path.read_text(encoding="utf-8"))
    with _lock:
        _cache[strategy] = data
    return data


def invalidate() -> None:
    """Сбросить кэш индексов (после пересборки/очистки корпуса в панели)."""
    with _lock:
        _cache.clear()


def search(strategy: str, query: str, topk: int = 5) -> list[dict]:
    """Топ-k чанков по косинусу: score, метаданные и полный текст."""
    data = load_index(strategy)
    if data is None:
        return []
    qv = embed(query)
    scored = []
    for c in data["chunks"]:
        score = sum(x * y for x, y in zip(qv, c["vector"]))
        if score > 0:
            scored.append((score, c))
    scored.sort(key=lambda x: -x[0])
    return [
        {
            "score": round(score, 4),
            "chunk_id": c["chunk_id"],
            "source": c["source"],
            "title": c["title"],
            "section": c["section"],
            "chars": c["chars"],
            "text": c["text"],
        }
        for score, c in scored[:topk]
    ]
