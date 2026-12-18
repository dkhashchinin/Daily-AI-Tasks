"""RAG-пайплайн: retrieve → контекст → генерация → валидация → ретраи.

Одна функция run_rag() прогоняет вопрос целиком и возвращает всё, что нужно
для отчёта: найденные чанки, статистику контекста, каждую попытку генерации
с ошибками валидации, число ретраев, финальный ответ и метрики времени/токенов.

Провайдер задаётся один раз: provider='local' (Ollama) или 'cloud' (GPUStack) —
пайплайн и промпты идентичны, поэтому сравнение честное.
"""
from __future__ import annotations

import time
from typing import Callable

from . import context as ctx_mod
from . import llm, retrieval, schema

# on_event(имя_события, данные) — для стриминга фаз в веб-интерфейс (SSE).
EventCb = Callable[[str, dict], None] | None


def run_rag(question: str, *, provider: str = "local", model: str = "",
            num_ctx: int = 4096, topk: int = 5, strategy: str = "compress",
            budget_chars: int = 6000, per_chunk_cap: int = 2000,
            with_schema: bool = True, native_format: bool = False,
            max_retries: int = 2, temperature: float = 0.0,
            retriever_k: int | None = None,
            template: str = "strict",
            measure_ttft: bool = False,
            on_event: EventCb = None) -> dict:
    """Полный прогон одного вопроса. model обязателен для provider='local'.
    native_format: у Ollama JSON-схема форсируется грамматикой (api 'format')."""
    emit: Callable[[str, dict], None] = on_event or (lambda *_: None)
    t0 = time.monotonic()

    # 1. retrieval (локально, по индексу task-21)
    k = retriever_k if retriever_k is not None else topk
    tr0 = time.perf_counter()
    hits = retrieval.search("structural", question, topk=k)
    retrieval_ms = (time.perf_counter() - tr0) * 1000
    emit("retrieval", {
        "k": len(hits), "ms": round(retrieval_ms, 1),
        "chunks": [{"chunk_id": h["chunk_id"], "source": h["source"],
                    "title": h["title"], "section": h["section"],
                    "score": h["score"], "chars": h["chars"]} for h in hits]})

    # 2. контекст выбранной стратегией
    ctx = ctx_mod.build_context(strategy, hits, question,
                                budget_chars=budget_chars,
                                per_chunk_cap=per_chunk_cap)
    emit("context", {
        "strategy": strategy, "chars": ctx["chars_after"],
        "est_tokens": ctx["est_tokens"], "blocks": ctx["blocks"],
        "dropped": ctx["dropped"], "truncated": ctx["truncated"]})

    titles = sorted({h["title"] for h in hits})
    messages = [{"role": "system",
                 "content": schema.system_prompt(with_schema, template=template)},
                {"role": "user", "content": schema.user_prompt(ctx["text"], question)}]

    attempts: list[dict] = []
    parsed: dict | None = None
    last_raw = ""
    n_retries = 0
    any_truncated = False
    total_wall = 0.0

    for attempt in range(1 + max_retries):
        emit("attempt_start", {"n": attempt + 1})
        gen = llm.chat(messages, provider=provider, model=model, num_ctx=num_ctx,
                       temperature=temperature,
                       json_schema=schema.OLLAMA_FORMAT
                       if (native_format and provider == "local" and with_schema)
                       else None,
                       measure_ttft=measure_ttft)
        total_wall += gen.wall_s
        any_truncated = any_truncated or gen.truncated
        if not gen.ok:
            attempts.append({"raw": "", "gen": _gen_stats(gen), "valid": False,
                             "errors": [gen.error]})
            last_raw = ""
            emit("attempt", {"n": attempt + 1, "valid": False,
                             "errors": [gen.error], "gen": _gen_stats(gen)})
            break  # транспортная ошибка — ретраить бессмысленно
        last_raw = gen.text
        if with_schema:
            parsed, errors = schema.validate(gen.text, ctx["blocks"])
            attempts.append({"raw": gen.text, "gen": _gen_stats(gen),
                             "valid": parsed is not None, "errors": errors})
            emit("attempt", {"n": attempt + 1, "valid": parsed is not None,
                             "errors": errors, "gen": _gen_stats(gen),
                             "raw_preview": gen.text[:400]})
            if parsed is not None:
                break
            if attempt < max_retries:
                n_retries += 1
                messages = messages + [
                    {"role": "assistant", "content": gen.text},
                    {"role": "user", "content": schema.retry_prompt(errors)}]
        else:
            attempts.append({"raw": gen.text, "gen": _gen_stats(gen),
                             "valid": True, "errors": []})
            emit("attempt", {"n": attempt + 1, "valid": True, "errors": [],
                             "gen": _gen_stats(gen), "raw_preview": gen.text[:400]})
            break

    # формат наивного режима (без схемы) — эвристики
    fmt = None if with_schema else schema.format_check(last_raw, titles)

    return {
        "question": question,
        "provider": provider,
        "model": (model or llm.CLOUD_MODEL) if provider == "cloud" else model,
        "num_ctx": num_ctx,
        "strategy": strategy,
        "with_schema": with_schema,
        "native_format": native_format,
        "retrieval": {
            "k": len(hits),
            "ms": round(retrieval_ms, 1),
            "chunks": [{"chunk_id": h["chunk_id"], "source": h["source"],
                        "title": h["title"], "section": h["section"],
                        "score": h["score"], "chars": h["chars"]} for h in hits],
        },
        "context": ctx,
        "prompt_est_tokens": (
            round((len(schema.system_prompt(with_schema, template=template))
                   + len(messages[-1]["content"])) / ctx_mod.CHARS_PER_TOKEN)),
        "attempts": attempts,
        "retries": n_retries,
        "answer": parsed,
        "raw_final": last_raw,
        "format": fmt,
        "truncated": any_truncated,
        "gen_wall_s": round(total_wall, 2),
        "wall_s": round(time.monotonic() - t0, 2),
        "ok": parsed is not None if with_schema else bool(last_raw),
    }


def _gen_stats(gen: llm.GenResult) -> dict:
    return {"wall_s": round(gen.wall_s, 2), "prompt_tokens": gen.prompt_tokens,
            "gen_tokens": gen.gen_tokens, "prompt_tps": gen.prompt_tps,
            "gen_tps": gen.gen_tps, "truncated": gen.truncated,
            "ttft_s": round(gen.ttft_s, 3),
            "detail": gen.detail}
