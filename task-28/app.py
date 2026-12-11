"""RAG-чат по локальному корпусу: Ollama/GPUStack + индекс из task-21.

Что здесь:

- **Локальный retrieval** — поиск по структурному индексу task-21
  (hash n-gram эмбеддинг + косинус, кэш индекса в памяти), миллисекунды;
- **Фазы RAG по SSE** — «поиск» → «контекст» → «попытка N»: видно, что
  нашлось, сколько символов ушло в контекст и были ли ретраи;
- **Строгая схема + валидация с ретраем** — модель обязана вернуть JSON
  {answer, enough_context, confidence, sources}; у Ollama схема дополнительно
  форсируется грамматикой (нативный structured output), цитаты сверяются
  с контекстом, проваленные попытки показываются в UI;
- **Выбор конфигурации** — локальная модель (список из Ollama) или облако
  (GPUStack), стратегия контекста (compress/budget/full), размер окна num_ctx;
- **Вкладка «Отчёт»** — сводка прогонов eval.py (rag_results.json):
  локальный RAG vs облако на 10 контрольных вопросах.
"""
from __future__ import annotations

import json
import logging
import queue
import threading

from flask import Flask, Response, jsonify, render_template, request

import indexer
from eval import CONFIG_LABELS, config_summary, load_rows
from rag import llm, pipeline, retrieval

app = Flask(__name__)
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
log = logging.getLogger("rag-chat")

STRATEGIES = {"compress": "сжатие по смыслу", "budget": "бюджет символов",
              "full": "чанки целиком"}

# История диалогов в памяти процесса: session_id -> [повороты]
_sessions: dict[str, list[dict]] = {}
_lock = threading.Lock()


def _sse(name: str, data: dict) -> str:
    return f"event: {name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


# ---------------------------------------------------------------------- env

@app.get("/")
def index():
    return render_template("index.html")


@app.get("/api/env")
def api_env():
    running = llm.ollama_running()
    return jsonify({
        "ollama_running": running,
        "models": llm.installed_models() if running else [],
        "cloud_available": llm.cloud_available(),
        "cloud_model": llm.CLOUD_MODEL if llm.cloud_available() else "",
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

@app.get("/api/ask")
def api_ask() -> Response:
    args = request.args
    question = (args.get("question") or "").strip()
    provider = args.get("provider", "local")
    model = (args.get("model") or "").strip()
    strategy = args.get("strategy", "compress")
    num_ctx = int(args.get("num_ctx") or 4096)
    if not question:
        return jsonify({"error": "пустой вопрос"}), 400
    if strategy not in STRATEGIES:
        return jsonify({"error": f"неизвестная стратегия {strategy}"}), 400
    if provider == "local":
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
                log.exception("run_rag failed")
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


if __name__ == "__main__":
    indexer.ensure_built()
    app.run(host="127.0.0.1", port=5000, debug=False, threaded=True)
