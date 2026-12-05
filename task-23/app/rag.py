"""Первый RAG-запрос: вопрос -> поиск релевантных чанков -> объединение с
вопросом -> запрос к LLM.

Два режима ответа (для честного сравнения оба считают одну и ту же модель
с одинаковой температурой):
  answer_plain — «чистая» LLM без базы знаний (бейзлайн);
  answer_rag   — сначала retrieval по индексу, затем найденные чанки
                 подмешиваются в промпт вместе с вопросом.

Retrieval (день 23) поддерживает режимы из rerank.retrieve_ex:
  vector | filter | rerank | hybrid | rewrite | full — см. app/rerank.py.
  По умолчанию vector (бейзлайн); веб-панель в режиме «С RAG» вызывает
  answer_rag с улучшенным пайплайном (full).

Обе функции возвращают словари с ответом и метаданными (источники, размер
контекста), чтобы веб-панель и eval-прогон показывали, на чём основан ответ.
"""
from __future__ import annotations

from . import indexer, rerank
from .config import MODEL
from .llm import chat

RAG_STRATEGY = "structural"   # какой индекс используем для поиска
RAG_MODE = "vector"           # режим retrieval по умолчанию (бейзлайн)
RAG_TOPK = 5                  # сколько чанков подтягиваем в контекст
RAG_TEMPERATURE = 0.0         # детерминированные ответы для eval
MAX_CONTEXT_CHARS = 24000     # страховка от слишком длинного промпта

RAG_SYSTEM_PROMPT = (
    "Ты — ассистент инвестора. Отвечай на вопрос пользователя строго на основе "
    "фрагментов базы знаний, приведённых в сообщении.\n"
    "Правила:\n"
    "1. Используй только факты из фрагментов, ничего не выдумывай.\n"
    "2. Если ответа во фрагментах нет — так и напиши: «В базе знаний нет "
    "информации по этому вопросу».\n"
    "3. В конце ответа перечисли источники в формате: "
    "Источники: <имя файла> — <раздел>.\n"
    "4. Отвечай кратко и по делу, на русском языке."
)

PLAIN_SYSTEM_PROMPT = (
    "Ты — ассистент инвестора. Отвечай на вопрос пользователя кратко и по делу, "
    "на русском языке."
)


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


def answer_plain(question: str, *, model: str | None = None,
                 temperature: float | None = RAG_TEMPERATURE) -> str:
    """Режим «без RAG»: вопрос уходит в модель как есть, без базы знаний."""
    response = chat(
        [
            {"role": "system", "content": PLAIN_SYSTEM_PROMPT},
            {"role": "user", "content": question},
        ],
        model=model or MODEL,
        temperature=temperature,
    )
    return (response.choices[0].message.content or "").strip()


def answer_rag(question: str, *, strategy: str = RAG_STRATEGY,
               topk: int = RAG_TOPK, mode: str = RAG_MODE,
               model: str | None = None,
               temperature: float | None = RAG_TEMPERATURE) -> dict:
    """Режим «с RAG»: поиск чанков -> контекст + вопрос -> LLM.

    Возвращает {"answer", "sources", "context_chars", "strategy", "topk",
    "retrieval", "rewritten_query"}.
    """
    result = retrieve_ex(question, strategy=strategy, mode=mode,
                         topk=topk, model=model)
    chunks, diagnostics = result["chunks"], result["diagnostics"]
    context = build_context(chunks)
    user_content = (
        f"Фрагменты базы знаний:\n\n{context or '(ничего не найдено)'}\n\n"
        f"Вопрос: {question}"
    )
    response = chat(
        [
            {"role": "system", "content": RAG_SYSTEM_PROMPT},
            {"role": "user", "content": user_content},
        ],
        model=model or MODEL,
        temperature=temperature,
    )
    return {
        "answer": (response.choices[0].message.content or "").strip(),
        "sources": [
            {
                "chunk_id": c["chunk_id"],
                "source": c["source"],
                "section": c["section"],
                "score": c["score"],
            }
            for c in chunks
        ],
        "context_chars": len(context),
        "strategy": strategy,
        "topk": topk,
        "retrieval": diagnostics,
        "rewritten_query": diagnostics.get("query_used") != question
                           and diagnostics.get("query_used") or None,
    }
