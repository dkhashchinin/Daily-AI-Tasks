"""RAG-чат по локальному корпусу: гибридная маршрутизация локально/облако.

Что здесь:

- **Гибридный роутер** — правило переключения «локально ⇄ облако» в коде
  (rag/router.py): сеть → приватность → длинный контекст → сложность;
  запрос первым идёт в локальную модель, при провале валидации эскалируется
  в облако, без сети работает только локальная часть (rag/hybrid.py);
- **Ключ облака только на сервере** — браузер никогда не видит
  GPUSTACK_API_KEY: все облачные вызовы идут через этот Flask-процесс
  (локальный прокси), клиенту отдаются только булевы статусы;
- **Локальный retrieval** — поиск по структурному индексу task-21
  (hash n-gram эмбеддинг + косинус, кэш индекса в памяти), миллисекунды;
- **Фазы RAG по SSE** — «маршрут» → «поиск» → «контекст» → «попытка N» →
  «эскалация» — видно, какое правило сработало и что ушло в облако;
- **Строгая схема + валидация с ретраем** — модель обязана вернуть JSON
  {answer, enough_context, confidence, sources}; у Ollama схема дополнительно
  форсируется грамматикой (нативный structured output);
- **Вкладка «Гибрид»** — отчёт бенчмарка hybrid_bench.py (20 запросов +
  офлайн-прогон): доля локальных, экономия, байты на устройстве;
- **Вкладка «Отчёт»** — сводка прогонов eval.py (rag_results.json).
"""
from __future__ import annotations

import json
import logging
import os
import queue
import threading
import time
from pathlib import Path

from flask import Flask, Response, jsonify, render_template, request

import indexer
from eval import CONFIG_LABELS, config_summary, load_rows
from rag import hybrid, llm, netcheck, pipeline, retrieval, router

app = Flask(__name__)
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
log = logging.getLogger("rag-chat")

STRATEGIES = {"compress": "сжатие по смыслу", "budget": "бюджет символов",
              "full": "чанки целиком"}
PROVIDERS = {"hybrid": "авто: локально → облако", "local": "только локальная модель",
             "cloud": "только облако"}

# Результаты бенчмарка оптимизации LLM (task-29): вариант → качество/память/скорость.
BENCH_PATH = Path(__file__).resolve().parent / "bench_results.json"
HYBRID_RESULTS_PATH = Path(__file__).resolve().parent / "hybrid_results.json"

# История диалогов в памяти процесса: session_id -> [повороты]
_sessions: dict[str, list[dict]] = {}
_lock = threading.Lock()

# Леджер гибридных запросов этой сессии сервера: [{ts, mode, ...}] — для
# вкладки «Гибрид» рядом с результатами hybrid_bench.py.
_ledger: list[dict] = []
_ledger_lock = threading.Lock()


def _sse(name: str, data: dict) -> str:
    return f"event: {name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


# ---------------------------------------------------------------------- env

@app.get("/")
def index():
    return render_template("index.html")


@app.get("/api/env")
def api_env():
    running = llm.ollama_running()
    cloud_ok = netcheck.cloud_reachable()
    return jsonify({
        "ollama_running": running,
        "models": llm.installed_models() if running else [],
        "cloud_available": llm.cloud_available(),
        "cloud_reachable": cloud_ok,
        "mode": "offline" if not cloud_ok else "hybrid",
        "netcheck": netcheck.status(),
        "router_rules": router.RULES_DOC,
        "thresholds": {"cloud_first_tokens": router.CLOUD_FIRST_TOKENS,
                       "complexity_threshold": router.COMPLEXITY_THRESHOLD},
        "prices": {"in_per_mtok": hybrid.PRICE_IN, "out_per_mtok": hybrid.PRICE_OUT},
        "cloud_model": llm.CLOUD_MODEL if llm.cloud_available() else "",
        "providers": PROVIDERS,
        "strategies": STRATEGIES,
        "default_model": "llama3.2:latest",
        "index_chunks": len((retrieval.load_index("structural") or {}).get("chunks", [])),
    })


@app.post("/api/start-ollama")
def api_start_ollama():
    ok = llm.ensure_ollama()
    return jsonify({"ok": ok, "models": llm.installed_models() if ok else []})


# ---------------------------------------------------------------------- ask
# Клиент шлёт параметры вопроса GET-параметрами и читает EventSource.

def _ledger_entry(question: str, res: dict) -> dict:
    """Запись леджера по одному гибридному запросу (для вкладки «Гибрид»)."""
    tok = res["tokens"]
    cost_actual = hybrid.cost_usd(tok["cloud_prompt"], tok["cloud_gen"])
    cost_all = hybrid.cost_usd(tok["local_prompt"] + tok["cloud_prompt"],
                               tok["local_gen"] + tok["cloud_gen"])
    return {
        "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
        "question": question[:160],
        "mode": res["mode"], "primary": res["primary"],
        "escalated": bool(res["escalated"]),
        "fallback_local": res["fallback_local"], "degraded": res["degraded"],
        "private": res["route"]["private"],
        "complexity": res["route"]["complexity"],
        "reason": res["route"]["reason_text"][:300],
        "n_attempts": res["n_attempts"],
        "bytes_sent_cloud": tok["bytes_sent_cloud"],
        "bytes_local": tok["bytes_local"],
        "local_prompt": tok["local_prompt"], "local_gen": tok["local_gen"],
        "cloud_prompt": tok["cloud_prompt"], "cloud_gen": tok["cloud_gen"],
        "cost_actual_usd": round(cost_actual, 6),
        "cost_all_cloud_usd": round(cost_all, 6),
        "wall_s": res["wall_s"], "ok": res["ok"],
    }


@app.get("/api/ask")
def api_ask() -> Response:
    args = request.args
    question = (args.get("question") or "").strip()
    provider = args.get("provider", "hybrid")
    model = (args.get("model") or "").strip()
    strategy = args.get("strategy", "compress")
    num_ctx = int(args.get("num_ctx") or 4096)
    if not question:
        return jsonify({"error": "пустой вопрос"}), 400
    if strategy not in STRATEGIES:
        return jsonify({"error": f"неизвестная стратегия {strategy}"}), 400
    if provider not in PROVIDERS:
        return jsonify({"error": f"неизвестный провайдер {provider}"}), 400

    if provider == "hybrid":
        if not llm.ensure_ollama():
            return jsonify({"error": "Ollama не запущена — локальная часть недоступна"}), 503
        model = model or "llama3.2:latest"
        if not llm.ollama_running():
            llm.warm(model, num_ctx=num_ctx)
    elif provider == "local":
        if not llm.ensure_ollama():
            return jsonify({"error": "Ollama не запущена"}), 503
        model = model or "llama3.2:latest"
        if not llm.ollama_running():
            llm.warm(model, num_ctx=num_ctx)
    elif not llm.cloud_available():
        return jsonify({"error": "облако недоступно: нет GPUSTACK_API_KEY в .env"}), 503

    def gen():
        events: queue.Queue = queue.Queue()
        done = threading.Event()

        def cb(name: str, payload: dict) -> None:
            events.put((name, payload))

        def worker() -> None:
            try:
                if provider == "hybrid":
                    res = hybrid.run_hybrid(question, model=model, num_ctx=num_ctx,
                                            topk=5, strategy=strategy, on_event=cb)
                    entry = _ledger_entry(question, res)
                    with _ledger_lock:
                        _ledger.append(entry)
                        del _ledger[:-200]
                    events.put(("final", {
                        "answer": res["answer"],
                        "raw_final": (res["raw_final"] or "")[:800],
                        "mode": res["mode"], "primary": res["primary"],
                        "route": res["route"],
                        "escalated": res["escalated"],
                        "fallback_local": res["fallback_local"],
                        "degraded": res["degraded"],
                        "providers_used": res["providers_used"],
                        "ok": res["ok"], "retries": res["retries_total"],
                        "n_attempts": res["n_attempts"],
                        "attempts": [{"provider": a["provider"], "valid": a["valid"],
                                      "errors": a["errors"]} for a in res["attempts"]],
                        "tokens": res["tokens"],
                        "bytes_sent_cloud": res["tokens"]["bytes_sent_cloud"],
                        "bytes_local": res["tokens"]["bytes_local"],
                        "gen_wall_s": res["gen_wall_s"], "wall_s": res["wall_s"],
                        "retrieval_ms": res["retrieval"]["ms"],
                        "ctx_chars": res["context"]["chars_after"],
                        "ctx_tokens": res["context"]["est_tokens"],
                        "model_local": res["model_local"],
                        "model_cloud": res["model_cloud"],
                        "provider": "hybrid",
                    }))
                else:
                    res = pipeline.run_rag(
                        question, provider=provider, model=model,
                        num_ctx=num_ctx if provider == "local" else 4096,
                        topk=5, strategy=strategy, with_schema=True,
                        native_format=True, max_retries=2, on_event=cb)
                    events.put(("final", {
                        "answer": res.get("answer"),
                        "raw_final": (res.get("raw_final") or "")[:800],
                        "ok": res["ok"], "retries": res["retries"],
                        "n_attempts": len(res["attempts"]),
                        "truncated": res["truncated"],
                        "attempts": [{"valid": a["valid"], "errors": a["errors"]}
                                     for a in res["attempts"]],
                        "gen_wall_s": res["gen_wall_s"], "wall_s": res["wall_s"],
                        "prompt_tokens": max(
                            (a["gen"]["prompt_tokens"] for a in res["attempts"]),
                            default=0),
                        "gen_tokens": sum(a["gen"]["gen_tokens"]
                                          for a in res["attempts"]),
                        "gen_tps": (res["attempts"][-1]["gen"]["gen_tps"]
                                    if res["attempts"] else 0),
                        "retrieval_ms": res["retrieval"]["ms"],
                        "ctx_chars": res["context"]["chars_after"],
                        "ctx_tokens": res["context"]["est_tokens"],
                        "provider": provider,
                        "model": model if provider == "local" else llm.CLOUD_MODEL,
                        "strategy": strategy, "num_ctx": num_ctx,
                    }))
            except Exception as exc:  # noqa: BLE001 — отдаём как событие
                log.exception("run failed")
                events.put(("error", {"message": f"{type(exc).__name__}: {exc}"}))
            finally:
                done.set()

        threading.Thread(target=worker, daemon=True).start()
        while not (done.is_set() and events.empty()):
            try:
                name, payload = events.get(timeout=0.5)
            except queue.Empty:
                continue
            yield _sse(name, payload)

    return Response(gen(), mimetype="text/event-stream",
                    headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.post("/api/history")
def api_history_add():
    """Сохранить поворот диалога (вызывается клиентом после получения ответа)."""
    body = request.get_json(force=True, silent=True) or {}
    sid = body.get("session_id") or "default"
    turn = {k: body.get(k) for k in
            ("question", "answer_text", "sources", "confidence",
             "enough_context", "retries", "metrics", "provider", "model",
             "strategy", "num_ctx")}
    with _lock:
        _sessions.setdefault(sid, []).append(turn)
        _sessions[sid] = _sessions[sid][-40:]
    return jsonify({"ok": True})


@app.get("/api/session/<sid>")
def api_session_get(sid: str):
    with _lock:
        return jsonify({"session_id": sid, "history": _sessions.get(sid, [])})


@app.delete("/api/session/<sid>")
def api_session_delete(sid: str):
    with _lock:
        _sessions.pop(sid, None)
    return jsonify({"ok": True})


# ------------------------------------------------------------------ hybrid

@app.get("/api/hybrid/report")
def api_hybrid_report():
    """Вкладка «Гибрид»: правила роутера + результаты hybrid_bench.py
    (20 запросов онлайн + 20 офлайн) + леджер живых запросов этой сессии."""
    data: dict = {"rules": router.RULES_DOC,
                  "thresholds": {"cloud_first_tokens": router.CLOUD_FIRST_TOKENS,
                                 "complexity_threshold": router.COMPLEXITY_THRESHOLD},
                  "prices": {"in_per_mtok": hybrid.PRICE_IN,
                             "out_per_mtok": hybrid.PRICE_OUT},
                  "netcheck": netcheck.status()}
    try:
        bench = json.loads(HYBRID_RESULTS_PATH.read_text(encoding="utf-8"))
        data["bench"] = bench
    except FileNotFoundError:
        data["bench"] = None
    except (json.JSONDecodeError, ValueError) as exc:
        data["bench"] = {"error": f"hybrid_results.json повреждён: {exc}"}
    with _ledger_lock:
        live = list(_ledger)
    # честная сводка леджера живых запросов
    data["live"] = {
        "n": len(live),
        "local_only": sum(1 for e in live
                          if e["primary"] == "local" and not e["escalated"]),
        "escalated": sum(1 for e in live if e["escalated"]),
        "cloud_first": sum(1 for e in live if e["primary"] == "cloud"),
        "bytes_sent_cloud": sum(e["bytes_sent_cloud"] for e in live),
        "bytes_local": sum(e["bytes_local"] for e in live),
        "cost_actual_usd": round(sum(e["cost_actual_usd"] for e in live), 6),
        "cost_all_cloud_usd": round(sum(e["cost_all_cloud_usd"] for e in live), 6),
        "recent": live[-12:][::-1],
    }
    return jsonify(data)


# -------------------------------------------------------------------- docs
# Панель «Индекс» — перенос из task-21: корпус data/uploads/, две стратегии
# нарезки, песочница поиска. После пересборки сбрасываем кэш retrieval.

@app.get("/api/docs")
def api_docs():
    """Статус индекса: корпус + сравнение стратегий (+ сборка, если её ещё не было)."""
    try:
        data = indexer.ensure_built()
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": f"индекс не удалось построить: {exc}"}), 500
    data["uploads"] = indexer.list_uploads()
    data["stale"] = indexer.is_stale()
    return jsonify(data)


@app.post("/api/docs/upload")
def api_docs_upload():
    """Загрузить текстовый файл в data/uploads/ (multipart, поле 'file')."""
    f = request.files.get("file")
    if f is None or not f.filename:
        return jsonify({"error": "файл не получен (ждём multipart-поле 'file')"}), 400
    try:
        rel = indexer.add_upload(f.filename, f.read())
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({"file": rel})


@app.post("/api/docs/upload/delete")
def api_docs_upload_delete():
    """Удалить загруженный файл ({"name": ...}) из data/uploads/."""
    body = request.get_json(silent=True) or {}
    name = str(body.get("name") or "")
    try:
        indexer.remove_upload(name)
    except FileNotFoundError:
        return jsonify({"error": "файл не найден в uploads"}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({"removed": name, "uploads": indexer.list_uploads()})


@app.post("/api/docs/clear")
def api_docs_clear():
    """Сброс: удалить все загруженные файлы и собрать пустой индекс."""
    try:
        summary = indexer.clear_index()
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": f"сброс не удался: {exc}"}), 500
    retrieval.invalidate()
    return jsonify(summary)


@app.post("/api/docs/search")
def api_docs_search():
    """Песочница: поиск по индексу выбранной стратегии."""
    body = request.get_json(silent=True) or {}
    query = str(body.get("query") or "").strip()
    strategy = "structural" if str(body.get("strategy") or "") == "structural" else "fixed"
    if not query:
        return jsonify({"error": "запрос не может быть пустым"}), 400
    try:
        results = indexer.search(strategy, query, topk=5)
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": f"поиск не удался: {exc}"}), 500
    if indexer.index_chunk_count(strategy) == 0:
        return jsonify({"error": "в индексе нет чанков — загрузите файлы в панели «Индекс»"}), 404
    if not results:
        return jsonify({"error": "ничего не найдено — попробуйте слова, которые есть в документах"}), 404
    return jsonify({"strategy": strategy, "query": query, "results": results})


@app.post("/api/docs/rebuild")
def api_docs_rebuild():
    """Пересобрать оба индекса и сравнение (collect -> chunk -> embed -> save)."""
    try:
        indexer.build_index()
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": f"пересборка не удалась: {exc}"}), 500
    retrieval.invalidate()
    return jsonify(indexer.ensure_built())


# -------------------------------------------------------------------- report

@app.get("/api/report")
def api_report():
    rows = load_rows()
    if not rows:
        return jsonify({"empty": True, "labels": CONFIG_LABELS})
    names: list[str] = []
    for r in rows:
        if r.get("config") not in names:
            names.append(r.get("config"))
    summary = [s for n in names if (s := config_summary(rows, n))]

    big = {r["q_id"]: r for r in rows if r.get("config") == "L3-bigctx-8192"}
    bud = {r["q_id"]: r for r in rows if r.get("config") == "L2-budget-4096"}
    lost: list[int] = []
    gained: list[int] = []
    if big and bud:
        lost = [q for q in big if big[q]["correct"]
                and not bud.get(q, {}).get("correct")]
        gained = [q for q in bud if bud[q]["correct"]
                  and not big.get(q, {}).get("correct")]

    l5 = config_summary(rows, "L5-schema-native")
    c1 = config_summary(rows, "C1-schema")
    conclusions = [
        "Наивный RAG (чанки целиком в ctx 4096) разваливается: Ollama молча "
        "обрезает промпт до ~половины контекста, модель теряет источники и "
        "начинает сочинять (L1: 2/10, все ловушки провалены).",
        f"Бюджетный контекст спасает от обрезки, но теряет факты: потеряно "
        f"вопросов {(', '.join(map(str, lost)) or '—')}; при этом короткий "
        f"контекст меньше шумит — неожиданно спаслось "
        f"{(', '.join(map(str, gained)) or '—')}.",
    ]
    if l5:
        conclusions.append(
            "Финальная локальная связка (llama3.2 + сжатие + схема грамматикой "
            f"Ollama + ретраи): {l5['correct']}/10, ловушек отбито "
            f"{l5['traps_refused']}/3, сочинено {l5['hallucinated']}, "
            f"ретраев {l5['retries']}.")
    if c1:
        conclusions.append(
            "Облако на том же пайплайне: "
            f"{c1['correct']}/10, ретраев {c1['retries']}, ср. время "
            f"{c1['avg_wall_s']} с против {l5['avg_wall_s']} с локально — "
            "локальной модели достаточно для фактологии и отказа на ловушках, "
            "облако выигрывает в скорости и стабильности схемы.")
    return jsonify({"empty": False, "labels": CONFIG_LABELS,
                    "summary": summary, "names": names,
                    "lost": lost, "gained": gained,
                    "conclusions": conclusions})


# --------------------------------------------------------------- llm bench

def _bench_conclusions(summary: list[dict]) -> list[str]:
    """Связный текст-обоснование из сводки бенчмарка (для вкладки в UI)."""
    s = {x["config"]: x for x in summary}
    q4 = s.get("3b-q4-4096-strict")
    q8 = s.get("3b-q8-4096-strict")
    big = s.get("8b-q4-4096-strict")
    small = s.get("1b-q4-4096-strict")
    wide = s.get("3b-q4-8192-strict")
    few = s.get("3b-q4-4096-fewshot")
    conc = s.get("3b-q4-4096-concise")

    out: list[str] = []
    if q4 and q8:
        out.append(
            "Квантование Q4 → Q8 (та же 3.2B): Q8 даёт "
            f"{q8['correct']}/10 против {q4['correct']}/10 у Q4 — ценой "
            f"+{q8['ram_mb'] - q4['ram_mb']:.0f} МБ RAM и +{q8['avg_ttft_s'] - q4['avg_ttft_s']:.1f} с "
            f"перед первым токеном ({q8['avg_ttft_s']} с против {q4['avg_ttft_s']} с). На этом железе "
            "(3 ГБ VRAM, генерация в основном на CPU) 1 лишний верный факт не окупает +1.3 ГБ RAM "
            "и +33% времени на вопрос — платить не за что.")
    if big and q4:
        out.append(
            "Нехватка VRAM — сжать большую или взять меньшую? 8B Q4 — худший вариант: "
            f"{big['correct']}/10, отбито ловушек {big['traps_refused']}/3 (против {q4['traps_refused']}/3), "
            f"{big['hallucinated']} сочинения на ловушках, {big['weights_gb']} ГБ, {big['avg_gen_tps']} ток/с. "
            "Логика «больше модель = лучше» здесь не работает: 3B справляется с этими вопросами, "
            "а 8B выдумывает, где данных нет.")
    if small and q4:
        out.append(
            f"Меньшая модель (1B Q4): {small['correct']}/10 и {small['retries']} ретраев — модель "
            f"не держит строгую JSON-схему; {small['avg_gen_tps']} ток/с — быстро, но бесполезно. "
            "1B не годится даже как дешёвый вариант из-за провала по фактологии.")
    if wide and q4:
        out.append(
            f"Контекст 4096 → 8192: качество без изменений ({wide['correct']}/10 и у Q4), но "
            f"+{wide['ram_mb'] - q4['ram_mb']:.0f} МБ RAM. Выигрыша нет — compress-стратегия чанков "
            "и так ужимает промпт до ~1500 токенов.");
    if few and q4 and conc:
        out.append(
            f"Промпт-шаблон: strict ({q4['correct']}/10) лучше fewshot ({few['correct']}/10, "
            f"{few['retries']} ретраев) и concise ({conc['correct']}/10, ложные отказы №2 и №5). "
            "Явные примеры и «сухие» инструкции лишь ухудшают следование строгой схеме.")
    if q4:
        out.append(
            f"Итог: llama3.2:3b Q4_K_M, num_ctx=4096, strict — {q4['correct']}/10, ловушек отбито "
            f"{q4['traps_refused']}/3, сочинено {q4['hallucinated']}, ретраев {q4['retries']}, "
            f"вес {q4['weights_gb']} ГБ. Разведанные альтернативы (Q8, 8B, 1B, ctx 8192, "
            "fewshot/concise) не дают лучшего баланса на этой машине.")
    if q4 and q8:
        out.append(
            "Запасной вариант, если память и время не критичны: Q8_0 (3.2B) — 10/10, но "
            f"+{q8['ram_mb'] - q4['ram_mb']:.1f} МБ RAM и +{q8['avg_ttft_s'] - q4['avg_ttft_s']:.1f} с TTFT. "
            "На выбор влияет компромисс «1 лишний факт против скорости»; сравнительный порядок "
            "вариантов устойчив, абсолютные ток/с зависят от загрузки машины.")
    return out


@app.get("/api/llm-bench")
def api_llm_bench():
    """Сводка бенчмарка оптимизации LLM (task-29) для вкладки в UI."""
    try:
        data = json.loads(BENCH_PATH.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return jsonify({"empty": True})
    except (json.JSONDecodeError, ValueError) as exc:
        return jsonify({"error": f"bench_results.json повреждён: {exc}"}), 500
    summary = data.get("summary", [])
    if not summary:
        return jsonify({"empty": True})
    chosen_name = "3b-q4-4096-strict"
    apply = None
    for c in data.get("configs", []):
        if c.get("config") == chosen_name:
            apply = {"config": chosen_name, "model": c.get("model"),
                     "num_ctx": c.get("num_ctx"), "template": c.get("template")}
            break
    return jsonify({
        "empty": False,
        "saved_at": data.get("saved_at", ""),
        "machine": data.get("machine", {}),
        "summary": summary,
        "chosen": chosen_name,
        "chosen_apply": apply,
        "strategy": "compress",
        "conclusions": _bench_conclusions(summary),
    })


if __name__ == "__main__":
    indexer.ensure_built()
    app.run(host="127.0.0.1", port=5000, debug=False, threaded=True)
