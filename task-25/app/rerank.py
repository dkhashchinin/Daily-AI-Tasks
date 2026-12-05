"""Второй этап retrieval: лексический поиск, гибрид, фильтр/реранкинг,
переформулировка запроса.

Строится поверх индексов из indexer.py (data/index/*.json), только stdlib.

Что здесь есть:
  bm25_search      — лексический поиск по точному совпадению слов (Okapi BM25):
                     IDF + насыщение TF + нормировка по длине чанка. Идеален для
                     точных имён функций, кодов ошибок, номеров версий — там,
                     где hash-эмбеддинг «размывает» редкий токен среди частых слов.
  hybrid_search    — объединение векторного и лексического поиска через
                     Reciprocal Rank Fusion (RRF): 1/(rrf_k + rank_i).
  filter_candidates— порог отсечения по косинусной близости (similarity threshold).
  rerank_chunks    — эвристический реранкинг кандидатов: итоговый балл =
                     W_VEC*косинус + W_BM25*BM25(норм.) + W_EXACT*(покрытие
                     токенов запроса + бонус за фразы/числа). Отдельная модель
                     недоступна, поэтому реранкинг — прозрачная эвристика.
  rewrite_query    — LLM переписывает вопрос пользователя в поисковый запрос:
                     ключевые слова + точные идентификаторы + синонимы.

Единая точка входа — retrieve_ex(mode=...): возвращает чанки и диагностику
(что искали, сколько отсеял порог, баллы до/после). Режимы:
  vector  — чистый векторный поиск (бейзлайн дня 21/22);
  filter  — вектор + порог отсечения (без переупорядочивания);
  rerank  — вектор-кандидаты + порог + эвристический реранкинг;
  hybrid  — вектор + BM25, сплав RRF;
  rewrite — LLM-переформулировка вопроса -> векторный поиск;
  full    — rewrite -> гибрид -> реранкинг -> порог на финальном балле.
"""
from __future__ import annotations

import math
import re
from collections import Counter

from . import indexer
from .config import MODEL
from .llm import chat

# ---------------------------------------------------------------- настройки

RETRIEVAL_MODES = ("vector", "filter", "rerank", "hybrid", "rewrite", "full")

SIM_THRESHOLD = 0.16        # порог косинусной близости: ниже — нерелевантно
CANDIDATE_K = 20            # сколько кандидатов подтягивает первая стадия
RRF_K = 60                  # константа Reciprocal Rank Fusion
W_VEC, W_BM25, W_EXACT = 0.55, 0.30, 0.15   # веса реранкинга
BM25_K1, BM25_B = 1.5, 0.75                 # параметры Okapi BM25

REWRITE_SYSTEM_PROMPT = (
    "Ты превращаешь вопрос пользователя в поисковый запрос по базе знаний "
    "об инвестициях (тексты об облигациях, фьючерсах, маржинальной торговле, "
    "криптовалютах, налогах и справка терминала).\n"
    "Правила:\n"
    "1. Выпиши ключевые слова и термины вопроса, добавь 2-4 близких синонима.\n"
    "2. Если в вопросе есть точные идентификаторы (имя функции, код ошибки, "
    "номер версии, сумма, процент) — сохрани их дословно, без искажений.\n"
    "3. Убери приветствия, вежливость и воду. Не выдумывай новых фактов.\n"
    "4. Ответь только строкой поискового запроса, без пояснений и кавычек."
)


# --------------------------------------------------------------------- BM25

_bm25_cache: dict[tuple, tuple] = {}


def _bm25_stats(strategy: str) -> tuple:
    """(doc_counts, df, avgdl) по чанкам индекса — с кешем на версию индекса."""
    data = indexer._load(strategy)
    if data is None:
        return [], Counter(), 1.0
    key = (strategy, data.get("built_at"), len(data["chunks"]))
    cached = _bm25_cache.get(key)
    if cached is not None:
        return cached
    doc_counts, df = [], Counter()
    for c in data["chunks"]:
        tokens = indexer._tokenize(c["text"])
        counts = Counter(tokens)
        doc_counts.append(counts)
        for term in counts:
            df[term] += 1
    n = len(doc_counts)
    avgdl = (sum(sum(cnt.values()) for cnt in doc_counts) / n) if n else 1.0
    stats = (doc_counts, df, avgdl)
    _bm25_cache.clear()          # индексы две, кеш держим только для одной
    _bm25_cache[key] = stats
    return stats


def bm25_scores(strategy: str, query: str) -> dict[str, float]:
    """Okapi BM25 каждого чанка индекса по запросу -> {chunk_id: score}."""
    data = indexer._load(strategy)
    if data is None:
        return {}
    doc_counts, df, avgdl = _bm25_stats(strategy)
    n = len(doc_counts)
    q_tokens = [t for t in indexer._tokenize(query) if t]
    scores: dict[str, float] = {}
    for counts, chunk in zip(doc_counts, data["chunks"]):
        dl = sum(counts.values()) or 1
        s = 0.0
        for term in q_tokens:
            tf = counts.get(term, 0)
            if not tf:
                continue
            idf = math.log(1 + (n - df[term] + 0.5) / (df[term] + 0.5))
            s += idf * (tf * (BM25_K1 + 1)) / (
                tf + BM25_K1 * (1 - BM25_B + BM25_B * dl / avgdl)
            )
        if s > 0:
            scores[chunk["chunk_id"]] = s
    return scores


def bm25_search(strategy: str, query: str, topk: int = 5) -> list[dict]:
    """Лексический поиск: точное совпадение слов запроса со словами чанка."""
    scores = bm25_scores(strategy, query)
    data = indexer._load(strategy)
    if data is None:
        return []
    by_id = {c["chunk_id"]: c for c in data["chunks"]}
    ranked = sorted(scores.items(), key=lambda kv: -kv[1])[:topk]
    return [_chunk_record(by_id[cid], score) for cid, score in ranked
            if cid in by_id]


# ------------------------------------------------- фичи точного совпадения

def _token_coverage(query: str, text: str) -> float:
    """Доля токенов запроса, дословно присутствующих в тексте."""
    q_tokens = {t for t in indexer._tokenize(query) if len(t) > 2}
    if not q_tokens:
        return 0.0
    t_tokens = set(indexer._tokenize(text))
    hit = sum(1 for t in q_tokens if t in t_tokens)
    return hit / len(q_tokens)


def _phrase_bonus(query: str, text: str) -> float:
    """1.0 — точная подстрока запроса (≥6 симв.) или все его числа в тексте."""
    low = text.casefold()
    numbers = re.findall(r"\d[\d.,]*\d|\d", query)
    if numbers and all(num in low for num in numbers):
        return 1.0
    phrase = " ".join(indexer._tokenize(query))
    if len(phrase) >= 6 and phrase in " ".join(indexer._tokenize(text)):
        return 1.0
    return 0.0


def _chunk_record(chunk: dict, score: float) -> dict:
    return {
        "score": round(score, 4),
        "chunk_id": chunk["chunk_id"],
        "source": chunk["source"],
        "title": chunk["title"],
        "section": chunk["section"],
        "chars": chunk["chars"],
        "flags": chunk["flags"],
        "preview": chunk["text"][:400],
        "text": chunk["text"],
    }


# ------------------------------------------------------- фильтр и реранкинг

def filter_candidates(candidates: list[dict],
                      threshold: float = SIM_THRESHOLD) -> tuple[list[dict], int]:
    """Порог отсечения: вернуть (прошедшие, сколько отсеяно)."""
    kept = [c for c in candidates if c["score"] >= threshold]
    return kept, len(candidates) - len(kept)


def rerank_chunks(query: str, candidates: list[dict], *,
                  bm25: dict[str, float], topk: int = 5) -> list[dict]:
    """Эвристический реранкинг: косинус + лексика + точное совпадение.

    Итоговый балл (0..1): W_VEC*косинус + W_BM25*bm25_norm +
    W_EXACT*(0.5*покрытие_токенов + 0.5*фразовый_бонус).
    """
    max_bm25 = max(bm25.values()) if bm25 else 0.0
    scored = []
    for c in candidates:
        bm25_norm = (bm25.get(c["chunk_id"], 0.0) / max_bm25) if max_bm25 else 0.0
        coverage = _token_coverage(query, c["text"])
        phrase = _phrase_bonus(query, c["text"])
        exact = 0.5 * coverage + 0.5 * phrase
        final = W_VEC * c["score"] + W_BM25 * bm25_norm + W_EXACT * exact
        out = dict(c)
        out["score"] = round(final, 4)
        out["score_parts"] = {
            "vector": round(c["score"], 4),
            "bm25_norm": round(bm25_norm, 4),
            "token_coverage": round(coverage, 3),
            "phrase_bonus": phrase,
        }
        scored.append(out)
    scored.sort(key=lambda x: -x["score"])
    return scored[:topk]


# ------------------------------------------------------------------ rewrite

def rewrite_query(question: str, *, model: str | None = None) -> str:
    """LLM переписывает вопрос пользователя в поисковый запрос.

    При любой ошибке возвращаем исходный вопрос — rewrite не должен ломать
    пайплайн (деградация до обычного поиска).
    """
    try:
        response = chat(
            [
                {"role": "system", "content": REWRITE_SYSTEM_PROMPT},
                {"role": "user", "content": question},
            ],
            model=model or MODEL,
            temperature=0.0,
        )
        rewritten = (response.choices[0].message.content or "").strip().strip("\"'`")
        if not rewritten:
            return question
        return rewritten[:600]
    except Exception:
        return question


# ------------------------------------------------------------------- fusion

def rrf_fuse(rankings: list[list[str]], k: int = RRF_K) -> dict[str, float]:
    """Reciprocal Rank Fusion: балл чанка = Σ 1/(k + rank) по всем спискам."""
    fused: dict[str, float] = {}
    for ranking in rankings:
        for rank, cid in enumerate(ranking, 1):
            fused[cid] = fused.get(cid, 0.0) + 1.0 / (k + rank)
    return fused


def hybrid_search(strategy: str, query: str, topk: int = 5,
                  candidate_k: int = CANDIDATE_K) -> list[dict]:
    """Векторный + лексический поиск -> единая выдача через RRF."""
    vector_hits = indexer.search(strategy, query, topk=candidate_k)
    lexical_hits = bm25_search(strategy, query, topk=candidate_k)
    fused = rrf_fuse([
        [c["chunk_id"] for c in vector_hits],
        [c["chunk_id"] for c in lexical_hits],
    ])
    data = indexer._load(strategy)
    if data is None:
        return []
    by_id = {c["chunk_id"]: c for c in data["chunks"]}
    ranked = sorted(fused.items(), key=lambda kv: -kv[1])[:topk]
    out = []
    for cid, rrf_score in ranked:
        if cid not in by_id:
            continue
        rec = _chunk_record(by_id[cid], rrf_score)
        rec["score_kind"] = "rrf"
        out.append(rec)
    return out


# ------------------------------------------------------------- retrieval API

def retrieve_ex(question: str, *, strategy: str, mode: str = "vector",
                topk: int = 5, threshold: float = SIM_THRESHOLD,
                model: str | None = None) -> dict:
    """Единый retrieval с диагностикой. Режимы — см. докстринг модуля.

    Возвращает {"chunks": [...], "query": str, "diagnostics": {...}}.
    """
    mode = mode if mode in RETRIEVAL_MODES else "vector"
    query = question
    diagnostics: dict = {"mode": mode, "threshold": threshold}

    def _vector(k: int) -> list[dict]:
        return indexer.search(strategy, query, topk=k)

    def _bm25_all() -> dict[str, float]:
        return bm25_scores(strategy, query)

    if mode == "vector":
        chunks = _vector(topk)
        diagnostics["candidates"] = len(chunks)
    elif mode == "filter":
        candidates = _vector(CANDIDATE_K)
        diagnostics["candidates"] = len(candidates)
        kept, dropped = filter_candidates(candidates, threshold)
        diagnostics["dropped_by_threshold"] = dropped
        chunks = kept[:topk]
    elif mode == "rerank":
        candidates = _vector(CANDIDATE_K)
        diagnostics["candidates"] = len(candidates)
        kept, dropped = filter_candidates(candidates, threshold)
        diagnostics["dropped_by_threshold"] = dropped
        chunks = rerank_chunks(query, kept, bm25=_bm25_all(), topk=topk)
    elif mode == "hybrid":
        chunks = hybrid_search(strategy, query, topk=topk)
        diagnostics["fusion"] = f"RRF(vector@{CANDIDATE_K}, bm25@{CANDIDATE_K})"
    elif mode == "rewrite":
        query = rewrite_query(question, model=model)
        diagnostics["rewritten_from"] = question
        chunks = _vector(topk)
    elif mode == "full":
        query = rewrite_query(question, model=model)
        diagnostics["rewritten_from"] = question
        vec = indexer.search(strategy, query, topk=CANDIDATE_K)
        lex = bm25_search(strategy, query, topk=CANDIDATE_K)
        diagnostics["vector_candidates"] = len(vec)
        diagnostics["lexical_candidates"] = len(lex)
        fused = rrf_fuse([[c["chunk_id"] for c in vec],
                          [c["chunk_id"] for c in lex]])
        data = indexer._load(strategy)
        by_id = {c["chunk_id"]: c for c in (data["chunks"] if data else [])}
        vec_scores = {c["chunk_id"]: c["score"] for c in vec}
        pool = []
        for cid, rrf_score in fused.items():
            if cid not in by_id:
                continue
            rec = _chunk_record(by_id[cid], vec_scores.get(cid, 0.0))
            rec["rrf"] = round(rrf_score, 4)
            rec["lex_only"] = cid not in vec_scores
            pool.append(rec)
        diagnostics["candidates"] = len(pool)
        # Реранкинг всего пула, затем порог отсечения на финальном балле
        # (0..1: вектор + BM25 + точное совпадение). Порог по «сырому»
        # косинусу здесь не годится: keyword-запрос после rewrite размывает
        # косинус, а финальный балл устойчив к этому и единообразно
        # измеряет релевантность векторных и лексических кандидатов.
        ranked = rerank_chunks(query, pool, bm25=_bm25_all(), topk=len(pool))
        kept = [c for c in ranked if c["score"] >= threshold]
        diagnostics["dropped_by_threshold"] = len(ranked) - len(kept)
        chunks = kept[:topk]

    diagnostics["query_used"] = query
    return {"chunks": chunks, "query": query, "diagnostics": diagnostics}
