"""Гибридный оркестратор: локально → валидация → эскалация в облако.

Пайплайн одного запроса:

  1. retrieval + контекст (всегда локально, по индексу task-21);
  2. маршрутизация — rag/router.classify() (правила в коде, не в промпте);
  3. исполнение маршрута:
       - локально первым: до (1 + max_local_retries) локальных попыток,
         каждая валидируется строгой схемой; если валидация не прошла
         и эскалация разрешена — запрос (вопрос + контекст) уходит в облако;
       - облако первым (R3): облачные попытки; сетевой сбой → откат
         на локальную модель (graceful degradation);
       - офлайн / приватность: эскалация отключена, работает только
         локальная часть; если локальный ответ не прошёл валидацию —
         отдаём лучшую попытку с пометкой degraded (наверх не уходит).
  4. телеметрия: маршрут, причины, байты «в облако / осталось на устройстве»,
     токены по провайдерам (для модели стоимости в bench-отчёте).

Каждая фаза — событие on_event для SSE в вебе: route → retrieval → context
→ attempt_start/attempt → escalate → final.
"""
from __future__ import annotations

import os
import time
from typing import Callable

from . import context as ctx_mod
from . import llm, netcheck, retrieval, router, schema

EventCb = Callable[[str, dict], None] | None

CLOUD_ATTEMPTS = 2   # облачных попыток при эскалации (1 ретрай)

# Модель стоимости облака (USD за 1 млн токенов). Цены настраиваются через
# .env — по умолчанию публичные расценки класса DeepSeek-chat: $0.27 вход /
# $1.10 выход. Локальная модель всегда бесплатна.
PRICE_IN = float(os.getenv("CLOUD_PRICE_IN_PER_MTOK", "0.27"))
PRICE_OUT = float(os.getenv("CLOUD_PRICE_OUT_PER_MTOK", "1.10"))


def cost_usd(prompt_tokens: int, gen_tokens: int) -> float:
    """Стоимость одного облачного вызова в USD по текущим ценам."""
    return prompt_tokens / 1e6 * PRICE_IN + gen_tokens / 1e6 * PRICE_OUT


def _msg_bytes(messages: list[dict]) -> int:
    """Сколько байт уходит наружу с этим промптом (UTF-8)."""
    return sum(len((m.get("content") or "").encode("utf-8")) for m in messages)


def _gen_stats(gen: llm.GenResult) -> dict:
    return {"wall_s": round(gen.wall_s, 2), "prompt_tokens": gen.prompt_tokens,
            "gen_tokens": gen.gen_tokens, "gen_tps": gen.gen_tps,
            "error": gen.error, "truncated": gen.truncated}


def run_hybrid(question: str, *, model: str = "", num_ctx: int = 4096,
               topk: int = 5, strategy: str = "compress",
               budget_chars: int = 6000, per_chunk_cap: int = 2000,
               temperature: float = 0.0, force_route: str | None = None,
               on_event: EventCb = None) -> dict:
    """Гибридный прогон одного вопроса. force_route — для тестов:
    'local' (только локально) | 'cloud' (только облако) | None (авто)."""
    emit: Callable[[str, dict], None] = on_event or (lambda *_: None)
    t0 = time.monotonic()

    # 1. retrieval — всегда локально
    tr0 = time.perf_counter()
    hits = retrieval.search("structural", question, topk=topk)
    retrieval_ms = (time.perf_counter() - tr0) * 1000
    emit("retrieval", {"k": len(hits), "ms": round(retrieval_ms, 1),
                       "chunks": [{"chunk_id": h["chunk_id"], "source": h["source"],
                                   "title": h["title"], "section": h["section"],
                                   "score": h["score"], "chars": h["chars"]} for h in hits]})

    # 2. контекст
    ctx = ctx_mod.build_context(strategy, hits, question,
                                budget_chars=budget_chars, per_chunk_cap=per_chunk_cap)
    emit("context", {"strategy": strategy, "chars": ctx["chars_after"],
                     "est_tokens": ctx["est_tokens"], "blocks": ctx["blocks"],
                     "dropped": ctx["dropped"], "truncated": ctx["truncated"]})

    sys_prompt = schema.system_prompt(True, template="strict")
    base_messages = [
        {"role": "system", "content": sys_prompt},
        {"role": "user", "content": schema.user_prompt(ctx["text"], question)},
    ]
    est_tokens = round((len(sys_prompt) + len(base_messages[-1]["content"]))
                       / ctx_mod.CHARS_PER_TOKEN)

    # 3. маршрутизация — правило в коде
    cloud_ok = netcheck.cloud_reachable()
    if force_route == "offline":
        cloud_ok = False
    decision = router.classify(question, est_tokens, cloud_ok)
    emit("route", decision.to_dict())

    attempts: list[dict] = []
    counters = {"local_prompt": 0, "local_gen": 0, "cloud_prompt": 0,
                "cloud_gen": 0, "bytes_sent_cloud": 0, "bytes_received_cloud": 0,
                "bytes_local": 0}
    escalated: dict | None = None
    fallback_local = False
    best_invalid: dict | None = None   # лучшая непрошедшая попытка для degraded-ответа

    def do_local(msgs: list[dict], native: bool = True) -> tuple[dict | None, dict]:
        """Локальная попытка + валидация. Возвращает (parsed, attempt)."""
        gen = llm.chat(msgs, provider="local", model=model or "llama3.2:latest",
                       num_ctx=num_ctx, temperature=temperature,
                       json_schema=schema.OLLAMA_FORMAT if native else None)
        counters["local_prompt"] += gen.prompt_tokens
        counters["local_gen"] += gen.gen_tokens
        counters["bytes_local"] += _msg_bytes(msgs) + len(gen.text.encode("utf-8"))
        if not gen.ok:
            at = {"provider": "local", "raw": "", "gen": _gen_stats(gen),
                  "valid": False, "errors": [gen.error]}
            return None, at
        parsed, errors = schema.validate(gen.text, ctx["blocks"])
        at = {"provider": "local", "raw": gen.text, "gen": _gen_stats(gen),
              "valid": parsed is not None, "errors": errors}
        if parsed is None and (gen.text.strip() or errors):
            nonlocal best_invalid
            best_invalid = at
        return parsed, at

    def do_cloud(msgs: list[dict]) -> tuple[dict | None, dict]:
        """Облачная попытка + валидация. Сетевой сбой — помечаем облако вниз."""
        gen = llm.chat(msgs, provider="cloud", temperature=temperature)
        counters["cloud_prompt"] += gen.prompt_tokens
        counters["cloud_gen"] += gen.gen_tokens
        sent = _msg_bytes(msgs)
        counters["bytes_sent_cloud"] += sent
        counters["bytes_received_cloud"] += len(gen.text.encode("utf-8"))
        if not gen.ok:
            netcheck.report_failure()
            at = {"provider": "cloud", "raw": "", "gen": _gen_stats(gen),
                  "valid": False, "errors": [gen.error]}
            return None, at
        parsed, errors = schema.validate(gen.text, ctx["blocks"])
        at = {"provider": "cloud", "raw": gen.text, "gen": _gen_stats(gen),
              "valid": parsed is not None, "errors": errors}
        return parsed, at

    def run_loop(provider: str, n_attempts: int) -> tuple[dict | None, list[dict], int]:
        """Попытки одного провайдера с ретраем по ошибкам валидации."""
        nonlocal best_invalid
        msgs = list(base_messages)
        tries = 0
        parsed = None
        for i in range(n_attempts):
            tries = i + 1
            emit("attempt_start", {"n": len(attempts) + 1, "provider": provider})
            if provider == "local":
                parsed, at = do_local(msgs)
            else:
                parsed, at = do_cloud(msgs)
            attempts.append(at)
            emit("attempt", {"n": len(attempts), "provider": provider,
                             "valid": at["valid"], "errors": at["errors"],
                             "gen": at["gen"], "raw_preview": (at["raw"] or "")[:400]})
            if parsed is not None:
                break
            if i < n_attempts - 1:
                # ретрай: конкретные ошибки валидации в конце переписки
                msgs = msgs + [
                    {"role": "assistant", "content": at["raw"] or "(пустой ответ)"},
                    {"role": "user", "content": schema.retry_prompt(at["errors"])}]
        return parsed, attempts[-tries:], tries

    # ------- исполнение маршрута
    parsed = None
    if decision.primary == "cloud":
        # R3: облако первым; сетевой сбой → откат на локальную модель
        parsed, _, _ = run_loop("cloud", CLOUD_ATTEMPTS)
        if parsed is None and all(a["gen"]["error"] for a in attempts if a["provider"] == "cloud"):
            fallback_local = True
            emit("fallback", {"from": "cloud", "to": "local",
                              "reason": "облако недоступно — откат на локальную модель"})
            parsed, _, _ = run_loop("local", 1 + decision.max_local_retries)
    else:
        parsed, _, _ = run_loop("local", 1 + decision.max_local_retries)
        if parsed is None and decision.escalate:
            local_errors = [e for a in attempts if a["provider"] == "local"
                            for e in a["errors"]]
            escalated = {
                "from": "local", "to": "cloud",
                "reason": "локальный ответ не прошёл проверку (" +
                          "; ".join(local_errors)[:220] + ")",
            }
            emit("escalate", escalated)
            parsed, _, _ = run_loop("cloud", CLOUD_ATTEMPTS)

    ok = parsed is not None
    if not ok:
        # degraded: эскалация запрещена (офлайн/приватность) или облако тоже
        # провалился — отдаём лучшую локальную попытку с пометкой
        degraded_raw = (best_invalid or {}).get("raw", "") or ""
        degraded_parsed = None
        if degraded_raw.strip():
            degraded_parsed, _ = schema.validate(degraded_raw, ctx["blocks"])
        answer = degraded_parsed or {
            "answer": (degraded_raw.strip()[:400] or
                       "Не знаю — локальная модель не смогла ответить, "
                       "а облако в этом режиме недоступно."),
            "enough_context": False, "confidence": "low", "sources": []}
    else:
        answer = parsed

    providers_used = list(dict.fromkeys(a["provider"] for a in attempts))
    result = {
        "question": question,
        "route": decision.to_dict(),
        "mode": decision.mode,
        "primary": decision.primary,
        "escalated": escalated,
        "fallback_local": fallback_local,
        "degraded": not ok,
        "providers_used": providers_used,
        "answer": answer,
        "raw_final": attempts[-1]["raw"] if attempts else "",
        "attempts": attempts,
        "n_attempts": len(attempts),
        "retries_total": max(0, len(attempts) - len(providers_used)),
        "retrieval": {"k": len(hits), "ms": round(retrieval_ms, 1),
                      "chunks": [{"chunk_id": h["chunk_id"], "source": h["source"],
                                  "title": h["title"], "section": h["section"],
                                  "score": h["score"], "chars": h["chars"]} for h in hits]},
        "context": ctx,
        "tokens": counters,
        "gen_wall_s": round(sum(a["gen"]["wall_s"] for a in attempts), 2),
        "wall_s": round(time.monotonic() - t0, 2),
        "ok": ok,
        "model_local": model or "llama3.2:latest",
        "model_cloud": llm.CLOUD_MODEL,
    }
    emit("final", {k: result[k] for k in (
        "mode", "primary", "route", "escalated", "fallback_local", "degraded",
        "ok", "n_attempts", "retries_total", "providers_used",
        "gen_wall_s", "wall_s", "tokens", "model_local", "model_cloud")})
    return result
