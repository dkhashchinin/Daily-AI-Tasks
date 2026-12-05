"""RAG-пайплайн с цитатами и анти-галлюцинациями (день 24).

Режимы ответа:
  answer_plain — «чистая» LLM без базы знаний (бейзлайн);
  answer_rag   — retrieval -> контекст -> LLM, которая ОБЯЗАНА вернуть
                 JSON: {"answer": ..., "quotes": [{"fragment": N, "quote": ...}]}.

Память диалога (день 25):
  обе функции принимают history — историю диалога (список сообщений
  user/assistant). Перед поиском неполный вопрос («а как это настроить?»)
  восстанавливается в самодостаточный через memory.rewrite_with_history(),
  восстановленный вопрос уходит в retrieval; в генерацию история подмешивается,
  чтобы «а в проде так же?» интерпретировалось в контексте диалога.

Память задачи (день 25, усиление — модель WM из task-15):
  task_facts — блок фактов текущей задачи (цель, ограничения, что уже
  уточнено), обновляется после каждой реплики пользователя. Уходит в каждый
  запрос system-сообщением — цель диалога не теряется к 15-му сообщению,
  даже когда ранние реплики вышли из окна истории; помогает и при
  восстановлении вопроса.

Анти-галлюцинации (день 24):
  1. Промпт требует дословные цитаты из найденных чанков и запрет выдумывать.
  2. Гейт релевантности: если поиск не вернул чанков выше порога — ассистент
     обязан сказать «не знаю» и попросить уточнение (LLM даже не вызывается).
  3. Каждая цитата после ответа проверяется ДОСЛОВНО по тексту исходного чанка
     (нормировка: регистр, ё/е, кавычки-ёлочки, тире, пробелы). Непрошедшие
     проверку помечаются verified=False — это и есть доля неподтверждённых
     источником цитат в отчёте eval_citations.

Retrieval (день 23) поддерживает режимы из rerank.retrieve_ex:
  vector | filter | rerank | hybrid | rewrite | full — см. app/rerank.py.
  По умолчанию vector (бейзлайн); веб-панель в режиме «С RAG» вызывает
  answer_rag с улучшенным пайплайном (full).
"""
from __future__ import annotations

import json
import re

from . import indexer, memory, rerank
from .config import MODEL
from .llm import chat

RAG_STRATEGY = "structural"   # какой индекс используем для поиска
RAG_MODE = "vector"           # режим retrieval по умолчанию (бейзлайн)
RAG_TOPK = 5                  # сколько чанков подтягиваем в контекст
RAG_TEMPERATURE = 0.0         # детерминированные ответы для eval
MAX_CONTEXT_CHARS = 24000     # страховка от слишком длинного промпта
MAX_QUOTES = 3                # сколько цитат максимум просим у модели

# Гейт релевантности: сырой косинус ниже этого порога = «слабый контекст»,
# отвечать нельзя. Для режимов filter/rerank/full порог уже применён внутри
# retrieve_ex (тот же SIM_THRESHOLD), для hybrid (RRF-баллы ~0.016) порог
# неприменим, там гейт срабатывает только при пустой выдаче.
RELEVANCE_GATE = rerank.SIM_THRESHOLD

REFUSAL_ANSWER = (
    "Не знаю. В базе знаний нет информации по этому вопросу. "
    "Пожалуйста, уточните вопрос."
)

CITATION_SYSTEM_PROMPT = (
    "Ты — ассистент инвестора. Отвечай на вопрос пользователя строго на основе "
    "фрагментов базы знаний, приведённых в сообщении.\n"
    "Верни ТОЛЬКО JSON без markdown-обёртки, по схеме:\n"
    '{"answer": "...", "quotes": [{"fragment": 1, "quote": "..."}]}\n'
    "Правила:\n"
    "1. answer — краткий ответ по делу на русском языке. Используй только "
    "факты из фрагментов, ничего не выдумывай.\n"
    "2. quotes — 1-3 подтверждающие цитаты: ДОСЛОВНЫЕ отрывки текста "
    "фрагментов (копируй в точности, без пересказа и сокращений). Каждый "
    "элемент ссылается на номер фрагмента в поле fragment.\n"
    "3. Если ответа во фрагментах нет или фрагменты не относятся к вопросу — "
    'верни {"answer": "Не знаю. В базе знаний нет информации по этому вопросу. '
    'Пожалуйста, уточните вопрос.", "quotes": []} и не сочиняй ответ.\n'
    "4. Не оборачивай JSON в ``` и не добавляй текст вне JSON."
)

PLAIN_SYSTEM_PROMPT = (
    "Ты — ассистент инвестора. Отвечай на вопрос пользователя кратко и по делу, "
    "на русском языке."
)

_JSON_RE = re.compile(r"\{.*\}", re.S)
_REFUSAL_MARKERS = ("не знаю", "нет информации", "нет данных")


# ------------------------------------------------------------- цитаты

def normalize_text(text: str) -> str:
    """Нормировка текста для дословного сравнения цитат.

    Убираем различия, которые модель не обязана воспроизводить в точности
    (регистр, ё/е, вид кавычек и тире, пробельные символы) — всё остальное
    должно совпасть символ в символ, иначе цитата не подтверждена.
    """
    t = (text or "").casefold().replace("ё", "е")
    t = t.replace("«", '"').replace("»", '"')
    t = re.sub(r"[“”„‟'\"]", "", t)
    t = re.sub(r"[‐‑‒–—−]", "-", t)
    t = re.sub(r"\s+", "", t)
    return t


def verify_quote(quote: str, chunks: list[dict],
                 fragment: int | None = None) -> tuple[bool, dict | None]:
    """Проверить цитату дословно по тексту чанка.

    Сначала ищем в чанке с указанным номером фрагмента, если не сошлось —
    по всем чанкам выдачи (модель могла ошибиться номером, но не текстом).
    Возвращает (found, chunk), chunk=None если цитата нигде не найдена.
    """
    needle = normalize_text(quote)
    if not needle or not chunks:
        return False, None
    order = list(chunks)
    if fragment is not None and 1 <= fragment <= len(chunks):
        order = [chunks[fragment - 1]] + [c for c in chunks if c is not chunks[fragment - 1]]
    for chunk in order:
        if needle in normalize_text(chunk["text"]):
            return True, chunk
    return False, None


def _detect_refusal(answer: str) -> bool:
    """Ответ-отказ? (модель сказала «не знаю» / «нет информации»)."""
    low = (answer or "").casefold()
    return any(marker in low for marker in _REFUSAL_MARKERS)


def _parse_citation_json(raw: str, chunks: list[dict]) -> tuple[str, list[dict]]:
    """Разобрать JSON-ответ модели: (answer, quotes).

    Каждая цитата сразу проверяется дословно по исходному чанку:
    {"fragment", "quote", "chunk_id", "source", "section", "verified"}.
    Если номер фрагмента не подошёл, но текст нашёлся в другом чанке —
    привязываем цитату к нему (модель ошиблась номером, не текстом).
    """
    match = _JSON_RE.search(raw or "")
    if not match:
        return (raw or "").strip(), []
    try:
        data = json.loads(match.group(0))
    except ValueError:
        return (raw or "").strip(), []
    answer = str(data.get("answer") or "").strip()
    if not answer:
        answer = (raw or "").strip()
    quotes = []
    for item in (data.get("quotes") or [])[:MAX_QUOTES]:
        if not isinstance(item, dict):
            continue
        quote = str(item.get("quote") or "").strip()
        if not quote:
            continue
        try:
            fragment = int(item.get("fragment"))
        except (TypeError, ValueError):
            fragment = None
        found, chunk = verify_quote(quote, chunks, fragment)
        quotes.append({
            "fragment": fragment,
            "quote": quote,
            "chunk_id": chunk["chunk_id"] if chunk else None,
            "source": chunk["source"] if chunk else None,
            "section": chunk["section"] if chunk else None,
            "verified": found,
        })
    return answer, quotes


def _quote_stats(quotes: list[dict]) -> dict:
    verified = sum(1 for q in quotes if q["verified"])
    return {"total": len(quotes), "verified": verified,
            "unverified": len(quotes) - verified}


# ------------------------------------------------------------- retrieval

def retrieve(question: str, strategy: str = RAG_STRATEGY,
             topk: int = RAG_TOPK) -> list[dict]:
    """Шаг 1: вопрос -> релевантные чанки (векторный поиск, бейзлайн)."""
    return indexer.search(strategy, question, topk=topk)


def retrieve_ex(question: str, *, strategy: str = RAG_STRATEGY,
                mode: str = RAG_MODE, topk: int = RAG_TOPK,
                model: str | None = None) -> dict:
    """Шаг 1 (день 23): retrieval с реранкингом/лексикой/rewrite + диагностика."""
    return rerank.retrieve_ex(question, strategy=strategy, mode=mode,
                              topk=topk, model=model)


def build_context(chunks: list[dict]) -> str:
    """Шаг 2 (подготовка): чанки -> единый блок контекста для промпта."""
    parts: list[str] = []
    used = 0
    for i, chunk in enumerate(chunks, 1):
        block = f"[Фрагмент {i}] {chunk['title']} · {chunk['section']}\n{chunk['text']}"
        if parts and used + len(block) > MAX_CONTEXT_CHARS:
            break
        parts.append(block)
        used += len(block)
    return "\n\n---\n\n".join(parts)


def _relevance_ok(chunks: list[dict], mode: str) -> bool:
    """Гейт релевантности (день 24): False = обязан сказать «не знаю».

    Слабый контекст: поиск ничего не вернул, либо (в режимах с сырым
    косинусом) лучший чанк ниже порога. В filter/rerank/full порог уже
    отрезал слабые чанки внутри retrieve_ex — там отказ только при пустой
    выдаче; в hybrid баллы RRF несопоставимы с косинусом, порог не применяем.
    """
    if not chunks:
        return False
    if mode in ("vector", "rewrite"):
        return max(c["score"] for c in chunks) >= RELEVANCE_GATE
    return True


def answer_plain(question: str, *, history: list[dict] | None = None,
                 task_facts: dict | None = None,
                 model: str | None = None,
                 temperature: float | None = RAG_TEMPERATURE) -> str:
    """Режим «без RAG»: история + память задачи + вопрос, без базы знаний."""
    messages = [
        {"role": "system", "content": PLAIN_SYSTEM_PROMPT},
        *memory.context_system_messages(task_facts),
        *memory.build_history_messages(history),
        {"role": "user", "content": question},
    ]
    response = chat(
        messages,
        model=model or MODEL,
        temperature=temperature,
    )
    return (response.choices[0].message.content or "").strip()


def answer_rag(question: str, *, history: list[dict] | None = None,
               task_facts: dict | None = None,
               strategy: str = RAG_STRATEGY,
               topk: int = RAG_TOPK, mode: str = RAG_MODE,
               model: str | None = None,
               temperature: float | None = RAG_TEMPERATURE) -> dict:
    """Режим «с RAG» (день 24): поиск -> гейт релевантности -> LLM с цитатами.

    Память диалога (день 25): если передана history, неполный вопрос
    восстанавливается из истории (memory.rewrite_with_history) и в поиск
    уходит уже самодостаточная формулировка; сама история подмешивается
    и в генерацию ответа.

    Память задачи (день 25, усиление): task_facts — цель/ограничения/уточнения
    (WM из task-15); уходит system-сообщением в генерацию и помогает
    восстановлению вопроса.

    Возвращает {"answer", "quotes", "quote_stats", "refused", "refuse_reason",
    "sources", "context_chars", "strategy", "topk", "retrieval",
    "rewritten_query", "dialog_question", "dialog_rewritten_from"}.

    sources — все чанки, попавшие в контекст (source + section + chunk_id);
    quotes — цитаты модели, каждая проверена дословно по исходному чанку;
    refused=True — сработал гейт релевантности или модель сама сказала
    «не знаю» (ответа в базе нет).
    """
    # Шаг 0 (день 25): восстановить полный вопрос из истории диалога.
    dialog_rewrite = memory.rewrite_with_history(history, question,
                                                 task_facts=task_facts,
                                                 model=model)
    search_question = dialog_rewrite["question"]

    result = retrieve_ex(search_question, strategy=strategy, mode=mode,
                         topk=topk, model=model)
    chunks, diagnostics = result["chunks"], result["diagnostics"]

    # Гейт релевантности: слабый контекст -> «не знаю» без вызова LLM.
    if not _relevance_ok(chunks, mode):
        return {
            "answer": REFUSAL_ANSWER,
            "quotes": [],
            "quote_stats": {"total": 0, "verified": 0, "unverified": 0},
            "refused": True,
            "refuse_reason": "релевантность ниже порога "
                             f"{RELEVANCE_GATE} (слабый контекст)",
            "sources": [],
            "context_chars": 0,
            "strategy": strategy,
            "topk": topk,
            "retrieval": diagnostics,
            "rewritten_query": diagnostics.get("query_used") != search_question
                               and diagnostics.get("query_used") or None,
            "dialog_question": search_question,
            "dialog_rewritten_from": question if dialog_rewrite["changed"] else None,
        }

    context = build_context(chunks)
    # В генерацию подмешиваем историю диалога: «а в проде так же?» имеет
    # смысл только вместе с предыдущими репликами. К вопросу прикладываем
    # восстановленную формулировку — она снимает местоимения.
    question_block = f"Вопрос: {question}"
    if dialog_rewrite["changed"]:
        question_block += f"\n(Полная формулировка вопроса: {search_question})"
    user_content = (
        f"Фрагменты базы знаний:\n\n{context}\n\n{question_block}"
    )
    messages = [
        {"role": "system", "content": CITATION_SYSTEM_PROMPT},
        *memory.context_system_messages(task_facts),
        *memory.build_history_messages(history, limit=6),
        {"role": "user", "content": user_content},
    ]
    raw = ""
    answer, quotes = "", []
    # Один ретрай: если модель вернула не-JSON, просим её исправиться.
    for attempt in range(2):
        response = chat(messages, model=model or MODEL,
                        temperature=temperature)
        raw = (response.choices[0].message.content or "").strip()
        answer, quotes = _parse_citation_json(raw, chunks)
        if _JSON_RE.search(raw) and answer:
            break
        messages.append({"role": "assistant", "content": raw})
        messages.append({
            "role": "user",
            "content": "Верни только JSON по схеме {\"answer\": ..., "
                       "\"quotes\": [{\"fragment\": N, \"quote\": \"...\"}]}, "
                       "без markdown и пояснений.",
        })

    sources = [
        {
            "chunk_id": c["chunk_id"],
            "source": c["source"],
            "section": c["section"],
            "score": c["score"],
            "cited": any(q["chunk_id"] == c["chunk_id"] for q in quotes),
        }
        for c in chunks
    ]
    return {
        "answer": answer,
        "quotes": quotes,
        "quote_stats": _quote_stats(quotes),
        "refused": _detect_refusal(answer),
        "refuse_reason": None,
        "sources": sources,
        "context_chars": len(context),
        "strategy": strategy,
        "topk": topk,
        "retrieval": diagnostics,
        "rewritten_query": diagnostics.get("query_used") != search_question
                           and diagnostics.get("query_used") or None,
        "dialog_question": search_question,
        "dialog_rewritten_from": question if dialog_rewrite["changed"] else None,
    }
