"""Flask-чат на локальной Ollama (llama3.2) с честным жизненным циклом генерации.

Поверх чата из task-25/26 добавлено:

- **Стриминг** — ответ приходит по частям (SSE), а не целиком в конце;
- **Фазы** — «грузим модель в память» → «обрабатываем промпт» → «генерируем»:
  пользователь видит, что происходит и сколько секунд это длится;
- **Отмена** — кнопка «Стоп» и закрытие страницы останавливают генерацию
  в Ollama (стрим рвётся — Ollama перестаёт считать); частичный ответ
  сохраняется в историю с пометкой;
- **Политика конкуренции** — новый запрос в той же сессии перебивает текущий
  (старая генерация останавливается), а не встаёт в очередь;
- **Отказы** — «модель не найдена», «не хватило памяти», «Ollama не запущена»,
  обрыв посреди генерации и молчание дольше FIRST_TOKEN_TIMEOUT_S превращаются
  в человекочитаемое сообщение, а не в молча висящий запрос.
"""
import json
import logging
import os
import queue
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request

from flask import Flask, Response, jsonify, render_template_string, request
from openai import APIConnectionError, OpenAI

BASE_URL = "http://localhost:11434/v1"
OLLAMA_HOST = "http://localhost:11434"
DEFAULT_MODEL = "llama3.2:latest"  # стартовая модель; меняется в вебе (POST /api/model)

SYSTEM_PROMPT = "Ты полезный ассистент. Отвечай кратко и по делу."

HEARTBEAT_S = 2.0              # период служебных SSE-событий, пока Ollama молчит
FIRST_TOKEN_TIMEOUT_S = 120.0  # сколько ждём первый токен (холодный старт бывает долгим)

app = Flask(__name__)
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
log = logging.getLogger("chat")
# max_retries=0 — при падении Ollama пользователь получает ошибку сразу, а не ждёт ретраи;
# read-тайм-аут большой: пока модель грузится в память, байтов не приходит по 10-20 секунд
client = OpenAI(base_url=BASE_URL, api_key="ollama", timeout=300.0, max_retries=0)

# История диалогов в памяти процесса: session_id -> [сообщения]
_sessions: dict[str, list[dict]] = {}
_lock = threading.Lock()
_current_model = DEFAULT_MODEL  # активная модель для чата
_active_gens: dict[str, "_ActiveGen"] = {}  # sid -> активная генерация (под _lock)


def current_model() -> str:
    with _lock:
        return _current_model


# ---------------------------------------------------------------- Жизненный цикл генерации

class _ActiveGen:
    """Активная генерация: ручка отмены для «Стоп», вытеснения и обрыва клиента.

    Отмена работает так: cancel() закрывает HTTP-стрим к Ollama — та видит
    обрыв соединения и прекращает генерацию.
    """

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.event = threading.Event()
        self.closer = None  # callable, закрывающий стрим к Ollama (появляется позже)
        self.reason: str | None = None

    def cancel(self, reason: str = "stopped") -> None:
        if self.event.is_set():
            return
        self.reason = reason
        self.event.set()
        with self.lock:
            closer = self.closer
        if closer is not None:
            try:
                closer()
            except Exception:  # noqa: BLE001 — уже закрыт/упал, не важно
                pass


def _friendly_error(exc: BaseException, model: str) -> tuple[str, str]:
    """Человекочитаемое объяснение отказа + техническая деталь для консоли."""
    detail = f"{type(exc).__name__}: {exc}"
    low = str(exc).lower()
    if isinstance(exc, APIConnectionError):
        msg = (f"Ollama не отвечает на {OLLAMA_HOST} — сервис не запущен или упал. "
               "Нажмите «▶ Запустить Ollama» в шапке и повторите вопрос.")
    elif "not found" in low and ("pull" in low or "model" in low):
        msg = (f"Модель «{model}» не найдена на диске — её файл не скачан. "
               f"Выполните «ollama pull {model}» или выберите другую модель в шапке.")
    elif "memory" in low:
        msg = (f"Не хватило памяти, чтобы загрузить «{model}». "
               "Выберите модель поменьше в шапке или закройте другие приложения.")
    elif "timed out" in low or "timeout" in low:
        msg = "Ollama не прислала данные вовремя — тайм-аут соединения."
    elif any(k in low for k in ("connection", "peer closed", "reset", "broken pipe",
                                "incomplete", "closed without")):
        msg = ("Соединение с Ollama оборвалось посреди генерации — процесс мог упасть. "
               "Проверьте статус Ollama в шапке и повторите вопрос.")
    else:
        msg = f"Ошибка генерации: {detail}"
    return msg, detail


# ---------------------------------------------------------------- Запуск Ollama из веба

def _http_json(path: str, *, timeout: float = 2.0, payload: dict | None = None) -> dict:
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(OLLAMA_HOST + path, data=data,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def ollama_running() -> bool:
    try:
        _http_json("/api/tags")
        return True
    except Exception:  # noqa: BLE001 — недоступен = не запущен
        return False


def model_loaded(model: str | None = None) -> bool:
    """Загружена ли модель в память (видна в `ollama ps`)."""
    try:
        ps = _http_json("/api/ps")
        base = (model or current_model()).split(":")[0]
        return any(m.get("name", "").startswith(base) for m in ps.get("models", []))
    except Exception:  # noqa: BLE001
        return False


def installed_models() -> list[dict]:
    """Локальные модели из `ollama list` (через GET /api/tags)."""
    tags = _http_json("/api/tags", timeout=3)
    models = [{"name": m.get("name", ""),
               "size_gb": round((m.get("size") or 0) / 1e9, 1)}
              for m in tags.get("models", [])]
    return sorted(models, key=lambda x: x["name"])


def _find_ollama_binary() -> str | None:
    exe = "ollama.exe" if os.name == "nt" else "ollama"
    found = shutil.which(exe)
    if found:
        return found
    if os.name == "nt":
        candidates = (
            os.path.expandvars(r"%LOCALAPPDATA%\Programs\Ollama\ollama.exe"),
            r"C:\Program Files\Ollama\ollama.exe",
        )
        for path in candidates:
            if os.path.exists(path):
                return path
    return None


def _start_ollama_service() -> bool:
    """Запустить `ollama serve` фоновым процессом и дождаться ответа API."""
    exe = _find_ollama_binary()
    if not exe:
        return False
    kwargs: dict = {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL,
                    "stdin": subprocess.DEVNULL}
    if os.name == "nt":
        # без окна консоли и отдельной группой процессов, чтобы жил и после Flask
        kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        kwargs["start_new_session"] = True
    subprocess.Popen([exe, "serve"], **kwargs)
    for _ in range(40):  # ждём до ~10 секунд
        if ollama_running():
            return True
        time.sleep(0.25)
    return False


def _warm_model(timeout: float = 180.0, model: str | None = None) -> tuple[bool, str | None]:
    """Прогреть модель: пустой запрос грузит её в память без генерации.

    Возвращает (успех, сообщение об ошибке). Ошибка Ollama приходит в теле
    HTTP 4xx/5xx — разбираем его, чтобы показать «не хватило памяти» и т.п.
    keep_alive: -1 — после прогрева модель остаётся в памяти постоянно.
    """
    try:
        _http_json("/api/generate", timeout=timeout,
                   payload={"model": model or current_model(), "prompt": "",
                            "stream": False, "keep_alive": -1})
        return True, None
    except urllib.error.HTTPError as exc:
        try:
            msg = json.loads(exc.read().decode("utf-8")).get("error", "")
        except Exception:  # noqa: BLE001
            msg = ""
        return False, msg or f"HTTP {exc.code}"
    except Exception as exc:  # noqa: BLE001
        return False, str(exc)


@app.get("/api/status")
def api_status():
    running = ollama_running()
    model = current_model()
    return jsonify({
        "running": running,
        "model_loaded": model_loaded(model) if running else False,
        "model": model,
    })


@app.post("/api/start")
def api_start():
    """Поднять сервис Ollama (если не запущен) и прогреть модель."""
    model = current_model()
    if not ollama_running():
        if not _start_ollama_service():
            return jsonify({"error": "Ollama не найдена — установите Ollama или запустите вручную",
                            "running": False, "model": model}), 502
    warmed, warm_err = _warm_model(model=model)
    out: dict = {"running": True, "model_loaded": model_loaded(model),
                 "warmed": warmed, "model": model}
    if not warmed:
        # модель не влезла в память / файл битый — сообщаем, а не молчим
        out["error"] = "Модель не смогла загрузиться: " + (warm_err or "неизвестная ошибка")
    return jsonify(out)


@app.get("/api/models")
def api_models():
    """Список локально установленных моделей + какая сейчас активна."""
    try:
        models = installed_models()
    except Exception:  # noqa: BLE001 — Ollama недоступна
        return jsonify({"running": False, "models": [],
                        "current": current_model()}), 502
    return jsonify({"running": True, "models": models, "current": current_model()})


@app.post("/api/model")
def api_model_select():
    """Переключить активную модель: {model: "llama3.1:8b"} → прогреть в памяти."""
    global _current_model
    data = request.get_json(silent=True) or {}
    name = (data.get("model") or "").strip()
    if not name:
        return jsonify({"error": "не указана модель"}), 400
    try:
        installed = {m["name"]: m for m in installed_models()}
    except Exception:  # noqa: BLE001
        return jsonify({"error": "Ollama недоступна", "running": False}), 502
    # точное совпадение либо совпадение по базе (без тега)
    match = next((n for n in installed if n == name or n.split(":")[0] == name),
                 None)
    if not match:
        return jsonify({"error": f"модель «{name}» не установлена "
                                 f"(ollama pull {name})"}), 404
    with _lock:
        _current_model = match
    warmed, warm_err = _warm_model(model=match)
    out: dict = {"current": match, "loaded": model_loaded(match), "warmed": warmed}
    if not warmed:
        out["error"] = "Модель не смогла загрузиться: " + (warm_err or "неизвестная ошибка")
    return jsonify(out)


@app.get("/api/bench")
def api_bench():
    """Сырые записи бенчмарка из bench_results.json (JSONL)."""
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                        "bench_results.json")
    rows: list[dict] = []
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rows.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
    return jsonify({"rows": rows, "count": len(rows)})


# ---------------------------------------------------------------- LLM

def _history(sid: str) -> list[dict]:
    with _lock:
        return list(_sessions.get(sid, []))


def _append(sid: str, role: str, content: str) -> None:
    with _lock:
        _sessions.setdefault(sid, []).append({"role": role, "content": content})


def _rollback_last_user(sid: str, text: str) -> None:
    """Убрать из истории вопрос, на который так и не было ответа."""
    with _lock:
        msgs = _sessions.get(sid, [])
        for i in range(len(msgs) - 1, -1, -1):
            if msgs[i].get("role") == "user" and msgs[i].get("content") == text:
                del msgs[i]
                break


def _sse(event: str, data: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def _chat_worker(q: queue.Queue, model: str, messages: list[dict],
                 active: _ActiveGen, worker_done: threading.Event) -> None:
    """Тянет стрим из Ollama в отдельном потоке и складывает куски в очередь.

    Работает в фоне, чтобы главный генератор мог между кусками отправлять
    heartbeat и ловить отмену/тайм-аут, не блокируясь на чтении Ollama.
    """
    stream = None
    try:
        stream = client.chat.completions.create(
            model=model, messages=messages, stream=True,
            extra_body={"keep_alive": -1})
        with active.lock:
            active.closer = stream.close
        if active.event.is_set():
            return
        log.info("worker %s: stream открыт", model)
        for chunk in stream:
            if active.event.is_set():
                return
            if chunk.choices:
                piece = chunk.choices[0].delta.content
                if piece:
                    q.put(("delta", piece))
        q.put(("done", None))
    except Exception as exc:  # noqa: BLE001 — уйдёт в SSE-событие error
        q.put(("error", exc))
    finally:
        worker_done.set()
        q.put(("__end__", None))


def _chat_stream(sid: str, text: str, model: str, messages: list[dict],
                 active: _ActiveGen):
    """SSE-генератор: фазы → куски ответа → финал (done/stopped/error)."""
    q: queue.Queue = queue.Queue()
    worker_done = threading.Event()
    worker = threading.Thread(target=_chat_worker,
                              args=(q, model, messages, active, worker_done),
                              daemon=True)
    worker.start()

    started = time.monotonic()
    deadline = started + FIRST_TOKEN_TIMEOUT_S
    got_first = False
    ntok = 0
    content = ""
    final_sent = False  # терминальное событие (done/stopped/error) уже ушло клиенту
    with _lock:
        busy = any(k != sid for k in _active_gens)
    phase = "queued" if busy else ("prefill" if model_loaded(model) else "loading_model")

    try:
        yield _sse("start", {"model": model, "phase": phase,
                             "loaded": phase == "prefill"})
        while True:
            if active.event.is_set():  # Стоп / вытеснено новым запросом / ушёл клиент
                break
            try:
                kind, payload = q.get(timeout=HEARTBEAT_S)
            except queue.Empty:
                now = time.monotonic()
                if not got_first and now > deadline:
                    # молчание дольше лимита — отмена, а не бесконечное висение
                    active.cancel("timeout")
                    _rollback_last_user(sid, text)
                    yield _sse("error", {
                        "message": f"Модель не прислала ни одного токена за "
                                   f"{int(FIRST_TOKEN_TIMEOUT_S)} с — возможно, не смогла "
                                   f"загрузиться в память. Проверьте статус Ollama в шапке.",
                        "detail": f"first-token timeout {FIRST_TOKEN_TIMEOUT_S}s",
                        "partial": False})
                    final_sent = True
                    break
                # Ollama молчит (грузит модель / считает промпт) — говорим клиенту, что живы
                if phase == "queued":
                    with _lock:
                        still_busy = any(k != sid for k in _active_gens)
                    if not still_busy:
                        phase = "prefill" if model_loaded(model) else "loading_model"
                yield _sse("heartbeat", {"phase": phase,
                                         "elapsed": round(now - started, 1)})
                continue
            if active.event.is_set():
                # отмена произошла, пока мы ждали кусок: всё, что пришло после
                # отмены (включая следствие закрытия стрима — APIConnectionError),
                # не ошибка, а ожидаемый финал → выходим через ветку stopped
                break
            if kind == "delta":
                if not got_first:
                    got_first = True
                    phase = "generating"
                    log.info("sid=%s: первый токен через %.1f с", sid, time.monotonic() - started)
                    yield _sse("status", {"phase": phase,
                                          "elapsed": round(time.monotonic() - started, 1)})
                ntok += 1
                content += payload
                yield _sse("delta", {"t": payload})
            elif kind == "done":
                break
            elif kind == "error":
                msg, detail = _friendly_error(payload, model)
                if content:
                    # упала посреди ответа — частичный текст уже у клиента;
                    # сохраняем его с пометкой, чтобы история не врала
                    _append(sid, "assistant", content + " ⛔ _(генерация прервана ошибкой)_")
                else:
                    _rollback_last_user(sid, text)
                yield _sse("error", {"message": msg, "detail": detail,
                                     "partial": bool(content)})
                final_sent = True
                break
            elif kind == "__end__":
                break

        if not final_sent:
            if active.event.is_set():
                reason = active.reason or "stopped"
                log.info("sid=%s: остановлена (%s), частичных токенов: %d", sid, reason, ntok)
                if content:
                    _append(sid, "assistant", content + " ⏹ _(генерация остановлена)_")
                else:
                    _rollback_last_user(sid, text)
                yield _sse("stopped", {"reason": reason, "partial": bool(content)})
            else:
                log.info("sid=%s: done, токенов: %d, время: %.1f с",
                         sid, ntok, time.monotonic() - started)
                _append(sid, "assistant", content or "(пустой ответ)")
                yield _sse("done", {"tokens": ntok,
                                    "elapsed": round(time.monotonic() - started, 1)})
            final_sent = True
    finally:
        # срабатывает и при обычном завершении, и когда клиент закрыл страницу/
        # нажал «Стоп» — главное, чтобы Ollama не считала впустую
        worker.join(timeout=3.0)
        with _lock:
            if _active_gens.get(sid) is active:
                del _active_gens[sid]
        if not worker_done.is_set():
            log.info("sid=%s: клиент отключился — останавливаем Ollama", sid)
            active.cancel("disconnected")
        if not final_sent:
            # сюда попадаем только при обрыве клиента (закрыл вкладку, пропала сеть):
            # останавливаем Ollama и фиксируем частичный результат в истории
            log.info("sid=%s: обрыв без финала, токенов: %d", sid, ntok)
            if content:
                _append(sid, "assistant", content + " ⏹ _(генерация остановлена)_")
            else:
                _rollback_last_user(sid, text)


@app.post("/api/chat")
def api_chat():
    data = request.get_json(silent=True) or {}
    text = (data.get("message") or "").strip()
    sid = data.get("session_id") or "default"
    if not text:
        return jsonify({"error": "пустой запрос"}), 400

    model = current_model()
    _append(sid, "user", text)
    messages = [{"role": "system", "content": SYSTEM_PROMPT}] + _history(sid)

    active = _ActiveGen()
    with _lock:
        prev = _active_gens.get(sid)
        if prev is not None:
            # политика: второй запрос перебивает первый, а не стоит в очереди
            log.info("sid=%s: новый запрос перебивает текущую генерацию", sid)
            prev.cancel("superseded")
        _active_gens[sid] = active
    log.info("sid=%s: запрос принят, модель=%s, сообщений в истории: %d",
             sid, model, len(messages))

    resp = Response(_chat_stream(sid, text, model, messages, active),
                    mimetype="text/event-stream")
    resp.headers["Cache-Control"] = "no-cache"
    resp.headers["X-Accel-Buffering"] = "no"
    return resp


@app.post("/api/stop")
def api_stop():
    """Остановить активную генерацию сессии (кнопка «Стоп»)."""
    data = request.get_json(silent=True) or {}
    sid = data.get("session_id") or "default"
    with _lock:
        active = _active_gens.get(sid)
    if active is None:
        return jsonify({"stopped": False})
    active.cancel("stopped")
    return jsonify({"stopped": True})


@app.get("/api/session/<sid>")
def api_session_get(sid: str):
    return jsonify({"session_id": sid, "history": _history(sid)})


@app.delete("/api/session/<sid>")
def api_session_delete(sid: str):
    with _lock:
        _sessions.pop(sid, None)
    return jsonify({"ok": True})


HTML = r"""<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<title>Чат · llama3.2 (Ollama)</title>
<style>
  * { box-sizing: border-box; }
  body { margin:0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
         background: radial-gradient(1200px 600px at 20% -10%, #1e293b, #0b1120 60%);
         color:#e2e8f0; height:100vh; display:flex; }
  .main { width:100%; max-width:920px; margin:0 auto; display:flex; flex-direction:column; height:100%; }
  header { padding:14px 20px 12px; display:flex; flex-direction:column; gap:10px;
           border-bottom:1px solid rgba(255,255,255,.08); }
  .hdr-top { display:flex; align-items:center; gap:12px; min-width:0; }
  .hdr-top h1 { font-size:16px; margin:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .hdr-top .model { margin-left:auto; flex:none; }
  header .logo { width:30px; height:30px; border-radius:9px; display:grid; place-items:center;
                 background:linear-gradient(135deg,#2563eb,#7c3aed); }
  header .model { font-size:12px; color:#94a3b8; background:rgba(255,255,255,.06);
                  border:1px solid rgba(255,255,255,.1); padding:5px 12px; border-radius:999px; }
  .navbar { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
  .hdr-btn { display:inline-flex; align-items:center; gap:7px; padding:7px 13px; border-radius:999px;
             font-size:12px; cursor:pointer; color:#e2e8f0; background:rgba(255,255,255,.06);
             border:1px solid rgba(255,255,255,.1); transition:.15s; font-family:inherit; }
  .hdr-btn:hover { background:rgba(255,255,255,.12); }
  .dot { width:8px; height:8px; border-radius:50%; background:#64748b; display:inline-block; flex:none; }
  .dot.ok { background:#22c55e; box-shadow:0 0 6px rgba(34,197,94,.7); }
  .dot.err { background:#ef4444; box-shadow:0 0 6px rgba(239,68,68,.7); }
  #model-select { max-width:250px; cursor:pointer; }
  #model-select:disabled { opacity:.55; cursor:wait; }
  #model-select option { background:#0f172a; color:#e2e8f0; }
  .tab-btn.active { background:rgba(37,99,235,.28); border-color:rgba(37,99,235,.65); color:#fff; }
  #chat { flex:1; overflow-y:auto; padding:24px 20px; display:flex; flex-direction:column; gap:16px; }
  #chat::-webkit-scrollbar { width:8px; }
  #chat::-webkit-scrollbar-thumb { background:rgba(255,255,255,.12); border-radius:8px; }
  #chat::-webkit-scrollbar-thumb:hover { background:rgba(255,255,255,.22); }
  .row { display:flex; animation:pop .25s ease both; }
  .row.user { justify-content:flex-end; }
  .row.assistant { justify-content:flex-start; }
  @keyframes pop { from { opacity:0; transform:translateY(6px); } to { opacity:1; transform:none; } }
  .bubble { max-width:80%; padding:11px 15px; border-radius:16px; line-height:1.55;
            white-space:pre-wrap; word-wrap:break-word; font-size:14.5px;
            box-shadow:0 2px 10px rgba(0,0,0,.25); }
  .user .bubble { background:linear-gradient(135deg,#2563eb,#4f46e5); color:#fff; border-bottom-right-radius:5px; }
  .assistant .bubble { background:#0f172a; border:1px solid rgba(255,255,255,.07); border-bottom-left-radius:5px; }
  .error { background:rgba(239,68,68,.1)!important; color:#fca5a5!important; border-color:#ef4444!important; }
  .statusline { display:block; margin-top:7px; color:#94a3b8; font-size:12px; }
  .statusline.done { color:#64748b; }
  .statusline .s-dot { display:inline-block; width:7px; height:7px; border-radius:50%;
                       background:#94a3b8; margin-right:6px; animation:blink 1.2s infinite; }
  @keyframes blink2 { 0%,80%,100%{ opacity:.2; } 40%{ opacity:1; } }
  .statusline .s-dot { animation:blink2 1.2s infinite; }
  form { display:flex; gap:10px; padding:16px 20px 20px; border-top:1px solid rgba(255,255,255,.08); }
  #msg { flex:1; padding:13px 15px; border-radius:13px; border:1px solid rgba(255,255,255,.12);
         background:rgba(255,255,255,.05); color:#e2e8f0; font-size:14.5px; outline:none; transition:.15s; }
  #msg:focus { border-color:#2563eb; background:rgba(255,255,255,.07); }
  #send { padding:12px 24px; border-radius:13px; border:none; cursor:pointer; font-size:14.5px; font-weight:600;
          color:#fff; background:linear-gradient(135deg,#2563eb,#4f46e5);
          box-shadow:0 4px 14px rgba(37,99,235,.35); transition:.15s; }
  #send:hover { filter:brightness(1.08); }
  #send:disabled { opacity:.5; cursor:not-allowed; filter:none; }
  #stop { padding:12px 16px; border-radius:13px; cursor:pointer; font-size:14.5px;
          color:#fca5a5; background:rgba(239,68,68,.1); border:1px solid rgba(239,68,68,.4);
          transition:.15s; font-family:inherit; }
  #stop:hover { background:rgba(239,68,68,.22); color:#fff; }
  .hero { margin:auto; max-width:620px; text-align:center; border:1px solid rgba(255,255,255,.08);
          background:rgba(255,255,255,.03); border-radius:18px; padding:30px 32px; }
  .hero h2 { margin:0 0 10px; font-size:18px; color:#e2e8f0; }
  .hero p { margin:0; font-size:13px; color:#94a3b8; line-height:1.65; }
  .hero p b { color:#cbd5e1; font-weight:600; }
  .hero .chips { margin-top:18px; display:flex; flex-wrap:wrap; gap:9px; justify-content:center; }
  .chip { padding:8px 14px; border-radius:999px; font-size:12.5px; cursor:pointer; color:#bfdbfe;
          background:rgba(37,99,235,.1); border:1px solid rgba(37,99,235,.35); font-family:inherit;
          transition:.15s; }
  .chip:hover { background:rgba(37,99,235,.22); color:#fff; }
  /* ---- вкладка «Замеры» ---- */
  #bench { flex:1; overflow-y:auto; padding:22px 26px 46px; display:none; }
  #bench.active { display:block; }
  #bench::-webkit-scrollbar { width:8px; }
  #bench::-webkit-scrollbar-thumb { background:rgba(255,255,255,.12); border-radius:8px; }
  .bwrap { max-width:920px; margin:0 auto; }
  .bwrap h2 { font-size:15.5px; margin:28px 0 4px; color:#e2e8f0; }
  .bwrap h2:first-child { margin-top:0; }
  .bnote { font-size:12.5px; color:#94a3b8; margin:2px 0 10px; line-height:1.55; }
  table.bt { width:100%; border-collapse:collapse; margin:8px 0 8px; font-size:13px; }
  .bt th, .bt td { border:1px solid rgba(255,255,255,.09); padding:7px 10px; text-align:left; }
  .bt th { background:rgba(37,99,235,.16); color:#bfdbfe; font-weight:600; white-space:nowrap; }
  .bt td.n, .bt th.n { text-align:right; font-variant-numeric:tabular-nums; white-space:nowrap; }
  .bt tbody tr:hover td { background:rgba(255,255,255,.045); }
  .good { color:#4ade80; font-weight:600; }
  .warn { color:#fbbf24; font-weight:600; }
  .bad  { color:#f87171; font-weight:600; }
  ul.limits { font-size:13.5px; line-height:1.75; color:#cbd5e1; padding-left:22px; margin:8px 0; }
  ul.limits b { color:#e2e8f0; }
  .rawwrap { max-height:430px; overflow:auto; border:1px solid rgba(255,255,255,.09); border-radius:10px; }
  .rawwrap .bt { margin:0; }
  .sticky th { position:sticky; top:0; z-index:1; }
</style>
</head>
<body>
<div class="main">
<header>
  <div class="hdr-top">
    <span class="logo"><svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></span>
    <h1>Чат с локальной моделью</h1>
  </div>
  <nav class="navbar">
    <span class="hdr-btn" style="cursor:default" title="Состояние локального сервиса Ollama">
      <span class="dot" id="ollama-dot"></span><span id="ollama-text">Ollama</span>
    </span>
    <button id="start-btn" class="hdr-btn" type="button" style="display:none"
            title="Запустить сервис Ollama и загрузить модель в память">
      ▶ Запустить Ollama
    </button>
    <button id="tab-chat" class="hdr-btn tab-btn active" type="button" title="Диалог с моделью">💬 Чат</button>
    <button id="tab-bench" class="hdr-btn tab-btn" type="button" title="Результаты замеров локальных моделей">📊 Замеры</button>
    <select id="model-select" class="hdr-btn" title="Локальная модель, которая отвечает в чате"></select>
    <button id="newchat-btn" class="hdr-btn" type="button" title="Сбросить историю диалога">
      ＋ Новый диалог
    </button>
  </nav>
</header>
<div id="chat">
  <div class="hero">
    <h2>Локальный чат — Ollama llama3.2</h2>
    <p>Ответ приходит <b>по частям, прямо во время генерации</b>. Пока модель грузится
       в память — видно фазу и таймер. Генерацию можно <b>остановить кнопкой ⏹</b>,
       а если закрыть страницу — Ollama сама перестанет считать.</p>
    <div class="chips">
      <button class="chip" type="button" data-q="Расскажи коротко, что такое эмбеддинги">Что такое эмбеддинги?</button>
      <button class="chip" type="button" data-q="Напиши функцию на Python для проверки палиндрома">Функция-палиндром</button>
      <button class="chip" type="button" data-q="Напиши длинный рассказ из десяти абзацев о маяке">Длинный рассказ (для «Стоп»)</button>
    </div>
  </div>
</div>

<div id="bench">
  <div class="bwrap">
    <h2>📊 Бенчмарк локальных LLM (Ollama)</h2>
    <p class="bnote">Железо: Intel Core i5-9600KF — 6 ядер / 6 потоков, 3.7 ГГц · 32 ГБ ОЗУ ·
       NVIDIA GTX 1060 3 ГБ · Windows · Ollama 0.40.21.
       Замеры сделаны <code>bench.py</code> (сырые записи — таблица №8, API <code>/api/bench</code>).</p>

    <h2>1 · Размер моделей на диске</h2>
    <table class="bt">
      <thead><tr><th>Модель</th><th>Параметры</th><th>Квант</th><th class="n">На диске</th></tr></thead>
      <tbody>
        <tr><td>llama3.2:latest</td><td>3B</td><td>Q4_K_M</td><td class="n good">1.93 ГБ</td></tr>
        <tr><td>llama3.1:8b</td><td>8B</td><td>Q4_K_M</td><td class="n">4.69 ГБ</td></tr>
        <tr><td>qwen2.5:14b</td><td>14B</td><td>Q4_K_M</td><td class="n">8.57 ГБ</td></tr>
      </tbody>
    </table>

    <h2>2 · Три запроса разной сложности — llama3.2, тёплая, ctx 4096</h2>
    <table class="bt">
      <thead><tr><th>Запрос</th><th class="n">Время</th><th class="n">Промпт</th><th class="n">Ответ</th><th class="n">Скорость gen</th></tr></thead>
      <tbody>
        <tr><td>1. Простой: «17 × 23?»</td><td class="n">1.8 с</td><td class="n">42 tok</td><td class="n">3 tok</td><td class="n good">22.0 tok/с</td></tr>
        <tr><td>2. Средний: код-палиндром</td><td class="n">7.1 с</td><td class="n">60 tok</td><td class="n">93 tok</td><td class="n">15.7 tok/с</td></tr>
        <tr><td>3. Сложный: TCP vs UDP + код</td><td class="n">21.4 с</td><td class="n">71 tok</td><td class="n">300 tok</td><td class="n">14.9 tok/с</td></tr>
      </tbody>
    </table>
    <p class="bnote">Скорость генерации почти не зависит от сложности запроса — от неё зависит
       только длина ответа, а значит общее время.</p>

    <h2>3 · Загрузка модели в память — llama3.2</h2>
    <table class="bt">
      <thead><tr><th>Сценарий</th><th class="n">load (API)</th><th class="n">wall всего</th></tr></thead>
      <tbody>
        <tr><td>Холодный старт №1</td><td class="n">5.7 с</td><td class="n">7.2 с</td></tr>
        <tr><td>Холодный старт №2</td><td class="n">4.4 с</td><td class="n">5.8 с</td></tr>
        <tr><td>Тёплый запрос (модель в памяти)</td><td class="n good">0.01 с</td><td class="n">1.3 с</td></tr>
      </tbody>
    </table>
    <p class="bnote">Смена <code>num_ctx</code> пересоздаёт раннер — каждая загрузка с новым
       контекстом стоит ещё один холодный старт (5–12 с у 3B, до 20 с у 8B).</p>

    <h2>4 · Короткий vs длинный промпт — llama3.2, ctx 16384</h2>
    <table class="bt">
      <thead><tr><th>Промпт</th><th class="n">Префилл</th><th class="n">Генерация</th></tr></thead>
      <tbody>
        <tr><td>Короткий (~15 tok)</td><td class="n">174 tok/с</td><td class="n good">13.5 tok/с</td></tr>
        <tr><td>~1500 слов (4557 tok)</td><td class="n">437 tok/с</td><td class="n warn">4.7 tok/с</td></tr>
        <tr><td>~4000 слов (11 889 tok)</td><td class="n">386 tok/с</td><td class="n bad">1.7 tok/с</td></tr>
      </tbody>
    </table>
    <p class="bnote">Префилл быстрый и почти не падает (батчевые вычисления). Генерация
       деградирует с длиной истории: ×8 контекста ≈ ×8 медленнее.</p>

    <h2>5 · Развёртка по контексту — llama3.2 (промпт = 75% ctx)</h2>
    <table class="bt">
      <thead><tr><th class="n">num_ctx</th><th class="n">Префилл</th><th class="n">Генерация</th><th class="n">RAM (пик)</th><th>Вердикт</th></tr></thead>
      <tbody>
        <tr><td class="n">2048</td><td class="n">525 tok/с</td><td class="n good">12.4 tok/с</td><td class="n">3.55 ГБ</td><td>комфортно</td></tr>
        <tr><td class="n">4096</td><td class="n">516 tok/с</td><td class="n good">9.5 tok/с</td><td class="n">3.66 ГБ</td><td>комфортно (дефолт чата)</td></tr>
        <tr><td class="n">8192</td><td class="n">447 tok/с</td><td class="n good">4.9 tok/с</td><td class="n">4.10 ГБ</td><td>комфортно</td></tr>
        <tr><td class="n">16384</td><td class="n">327 tok/с</td><td class="n warn">2.5 tok/с</td><td class="n">4.97 ГБ</td><td>терпимо</td></tr>
        <tr><td class="n">32768</td><td class="n">235 tok/с</td><td class="n bad">1.3 tok/с</td><td class="n">6.85 ГБ</td><td>тормозит</td></tr>
        <tr><td class="n">65536</td><td class="n">161 tok/с</td><td class="n bad">0.6 tok/с</td><td class="n">10.64 ГБ</td><td>нельзя</td></tr>
        <tr><td class="n">131072 (max)</td><td class="n">88 tok/с</td><td class="n bad">0.3 tok/с</td><td class="n bad">18.2 ГБ</td><td>нельзя</td></tr>
      </tbody>
    </table>

    <h2>6 · Модели побольше</h2>
    <table class="bt">
      <thead><tr><th>Модель</th><th class="n">Холодный старт</th><th class="n">RAM (пик)</th><th class="n">Prefill</th><th class="n">Gen (короткий)</th><th class="n">Gen (~4.5k промпт)</th></tr></thead>
      <tbody>
        <tr><td>llama3.2 3B</td><td class="n">4.4–5.7 с</td><td class="n">3.6 ГБ</td><td class="n">~450 tok/с</td><td class="n good">15–22 tok/с</td><td class="n">4.7 tok/с (ctx 16k)</td></tr>
        <tr><td>llama3.1 8B</td><td class="n">5.1–6.3 с</td><td class="n">6.2–6.8 ГБ</td><td class="n">237 tok/с</td><td class="n">4.4–4.9 tok/с</td><td class="n warn">2.3 tok/с (ctx 8k)</td></tr>
        <tr><td>qwen2.5 14B</td><td class="n">9.2–13.3 с</td><td class="n">10.3–11.3 ГБ</td><td class="n">104 tok/с</td><td class="n warn">2.1–3.2 tok/с</td><td class="n bad">0.9 tok/с</td></tr>
      </tbody>
    </table>
    <p class="bnote">GPU-офлоад: у 3B в VRAM уходит ~1.4 ГБ из 2.9 (50/50 CPU/GPU),
       у 8B ~1.45 ГБ из 6.2, у 14B — ~0.3 ГБ: 3 ГБ VRAM GTX 1060 исчерпываются быстро,
       дальше всё считает CPU.</p>

    <h2>7 · Границы: где на этом железе работать уже нельзя</h2>
    <ul class="limits">
      <li><b>Контекст llama3.2</b> — комфортно до <b>8192</b>; 16 384 — терпимо;
          32 768+ — тормоза; <b>65 536+ — нельзя</b> (≤0.6 tok/с).</li>
      <li><b>llama3.1:8b</b> — ctx 65 536 стартует (RAM 15.8 ГБ); ctx 131 072 стартует,
          но съедает <b>22.7 ГБ из 32</b> — машине остаётся ~9 ГБ.</li>
      <li><b>qwen2.5:14b</b> — контекст больше <b>32 768 невозможен</b>: Ollama молча
          обрезает <code>num_ctx</code> до нативного лимита модели.</li>
      <li><b>Размер модели</b> — 14B последняя работоспособная (2 tok/с, RAM ~11 ГБ):
          короткие ответы ок, длинные диалоги — мучение. 30B+ (≥20 ГБ) — зона свопа;
          70B-класс (~40 ГБ) физически больше RAM — не загрузится.</li>
      <li><b>Оптимум железа</b> — 3B–8B в Q4_K_M с контекстом 4096–8192.</li>
    </ul>

    <h2>8 · Сырые данные замеров <span id="bench-count"></span>
      <button id="bench-refresh" class="hdr-btn" type="button" style="margin-left:8px">↻ Обновить</button></h2>
    <p class="bnote">Построчные записи <code>bench_results.json</code> — модель, тест,
       время, токены, tok/с, пик RAM. Кликните «↻ Обновить», чтобы перечитать файл.</p>
    <div class="rawwrap">
      <table class="bt sticky">
        <thead><tr>
          <th>Модель</th><th>Тест</th><th class="n">wall, с</th><th class="n">load, с</th>
          <th class="n">Промпт</th><th class="n">Prefill t/s</th><th class="n">Ответ</th>
          <th class="n">Gen t/s</th><th class="n">RAM, МБ</th>
        </tr></thead>
        <tbody id="raw-body"><tr><td colspan="9" style="color:#94a3b8">загрузка…</td></tr></tbody>
      </table>
    </div>
  </div>
</div>

<form id="form">
  <input id="msg" placeholder="Введите ваш запрос..." autocomplete="off">
  <button id="stop" type="button" title="Остановить генерацию" style="display:none">⏹ Стоп</button>
  <button id="send" type="submit">Отправить</button>
</form>
</div>

<script>
const input = document.getElementById('msg');
const chatEl = document.getElementById('chat');
const modelSelect = document.getElementById('model-select');
const heroEl = document.querySelector('.hero');
const ollamaDot = document.getElementById('ollama-dot');
const ollamaText = document.getElementById('ollama-text');
const startBtn = document.getElementById('start-btn');

function esc(s){
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function scroll(){ chatEl.scrollTop = chatEl.scrollHeight; }
function addRow(cls, text, isError){
  const row = document.createElement('div'); row.className = 'row ' + cls;
  const b = document.createElement('div'); b.className = 'bubble';
  if (isError) b.className = 'bubble error';
  b.textContent = text;
  row.appendChild(b); chatEl.appendChild(row); scroll();
  return b;
}
// ---------------------------------------------- Чат: SSE-стриминг с фазами и стопом

const stopBtn = document.getElementById('stop');
const activeControllers = new Set();  // активные fetch-и (обычно один)
let lastController = null;

function phaseLabel(phase){
  return { loading_model: 'Грузим модель в память (холодный старт ~5–15 с)',
           prefill:      'Модель в памяти — обрабатываем промпт',
           queued:       'Модель занята другой генерацией — ждём очереди',
           generating:   'Генерируем' }[phase] || 'Думаем';
}

function makeStatus(bubble){
  const el = document.createElement('span');
  el.className = 'statusline';
  el.innerHTML = '<span class="s-dot"></span><span class="s-text"></span>';
  bubble.appendChild(el);
  return el;
}

async function stopGeneration(){
  if (!activeControllers.size) return;
  try {
    await fetch('/api/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId })
    });
  } catch(e){}
  if (lastController) lastController.abort();
}

// ---------------------------------------------- Статус и запуск Ollama

function setDot(state){
  ollamaDot.className = 'dot' + (state === 'ok' ? ' ok' : state === 'err' ? ' err' : '');
}
function setStartBtn(visible, text){
  startBtn.style.display = visible ? '' : 'none';
  if (text !== undefined) startBtn.textContent = text;
}
function applyStatus(d){
  if (d.running){
    setDot('ok');
    ollamaText.textContent = 'Ollama · ' + (d.model_loaded ? 'модель в памяти' : 'модель не загружена');
    setStartBtn(false);
    setSelectValue(d.model);
  } else {
    setDot('err');
    ollamaText.textContent = 'Ollama не запущена';
    setStartBtn(true, '▶ Запустить Ollama');
  }
}
async function refreshStatus(){
  try { applyStatus(await (await fetch('/api/status')).json()); }
  catch(e){ setDot('err'); ollamaText.textContent = 'Flask: нет связи'; }
}
startBtn.addEventListener('click', async () => {
  startBtn.disabled = true;
  setStartBtn(true, '⏳ Запускаем сервис и грузим модель… это занимает до минуты');
  try {
    const d = await (await fetch('/api/start', { method: 'POST' })).json();
    if (d.error){
      setDot('err');
      ollamaText.textContent = d.error;
      if (!d.running) setStartBtn(true, '▶ Запустить Ollama');
    } else {
      applyStatus(d);
    }
  }
  catch(e){ setStartBtn(true, '▶ Не удалось запустить — попробуйте ещё раз'); }
  finally { startBtn.disabled = false; }
});
refreshStatus();
// статус устаревает (модель выгружают/загружают) — обновляем сами каждые 15 секунд
setInterval(refreshStatus, 15000);

// ---------------------------------------------- Выбор модели в вебе

function setSelectValue(name){
  if (!name) return;
  const opt = Array.from(modelSelect.options).find(o => o.value === name);
  if (opt) modelSelect.value = name;
}
async function loadModels(){
  try {
    const d = await (await fetch('/api/models')).json();
    modelSelect.innerHTML = '';
    (d.models || []).forEach(m => {
      const o = document.createElement('option');
      o.value = m.name;
      o.textContent = m.name + (m.size_gb ? ' · ' + m.size_gb + ' ГБ' : '');
      modelSelect.appendChild(o);
    });
    setSelectValue(d.current);
  } catch(e){ /* Ollama недоступна — селектор наполнится позже */ }
}
modelSelect.addEventListener('change', async () => {
  const name = modelSelect.value;
  if (!name) return;
  modelSelect.disabled = true;
  setDot('');
  ollamaText.textContent = '⏳ Загружаем ' + name + '… (холодный старт)';
  try {
    const d = await (await fetch('/api/model', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: name })
    })).json();
    if (d.error) {
      setDot('err');
      ollamaText.textContent = 'Ошибка: ' + d.error;
    } else {
      setDot('ok');
      ollamaText.textContent = 'Ollama · ' + (d.loaded ? 'модель в памяти' : 'модель не загружена');
    }
  } catch(e){
    setDot('err');
    ollamaText.textContent = 'Не удалось переключить модель';
  }
  modelSelect.disabled = false;
  refreshStatus();
});
loadModels();

// ---------------------------------------------- Вкладки: Чат / Замеры

const formEl = document.getElementById('form');
const tabChat = document.getElementById('tab-chat');
const tabBench = document.getElementById('tab-bench');
const viewBench = document.getElementById('bench');

function setView(v){
  const bench = v === 'bench';
  chatEl.style.display = bench ? 'none' : 'flex';
  viewBench.style.display = bench ? 'block' : 'none';
  formEl.style.display = bench ? 'none' : 'flex';
  tabChat.classList.toggle('active', !bench);
  tabBench.classList.toggle('active', bench);
  if (bench) loadRaw();
}
tabChat.addEventListener('click', () => setView('chat'));
tabBench.addEventListener('click', () => setView('bench'));

// ---------------------------------------------- Таблица сырых замеров

async function loadRaw(){
  const body = document.getElementById('raw-body');
  const count = document.getElementById('bench-count');
  try {
    const d = await (await fetch('/api/bench')).json();
    count.textContent = d.count ? '· ' + d.count + ' записей' : '';
    if (!d.rows || !d.rows.length){
      body.innerHTML = '<tr><td colspan="9" style="color:#94a3b8">нет данных — запустите python bench.py</td></tr>';
      return;
    }
    body.innerHTML = d.rows.map(r => {
      const open = r.ok ? '<tr>' : '<tr style="color:#f87171">';
      return open +
        '<td>' + esc(r.model || '') + '</td>' +
        '<td>' + esc(r.test || '') + '</td>' +
        '<td class="n">' + (r.wall_s ?? '—') + '</td>' +
        '<td class="n">' + (r.load_s ?? '—') + '</td>' +
        '<td class="n">' + (r.prompt_tokens || 0) + '</td>' +
        '<td class="n">' + (r.prompt_tps || 0) + '</td>' +
        '<td class="n">' + (r.gen_tokens || 0) + '</td>' +
        '<td class="n">' + (r.gen_tps || 0) + '</td>' +
        '<td class="n">' + (r.ram_max_mb || 0) + '</td></tr>';
    }).join('');
  } catch(e){
    body.innerHTML = '<tr><td colspan="9" style="color:#f87171">не удалось загрузить /api/bench</td></tr>';
  }
}
document.getElementById('bench-refresh').addEventListener('click', loadRaw);


async function run(){
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  addRow('user', text);

  // отправлять можно и во время генерации: сервер перебьёт текущий запрос
  const controller = new AbortController();
  activeControllers.add(controller);
  lastController = controller;
  stopBtn.style.display = '';
  const t0 = performance.now();
  const elapsedS = () => ((performance.now() - t0) / 1000).toFixed(0);

  const bubble = addRow('assistant', '');
  const statusEl = makeStatus(bubble);
  const statusText = statusEl.querySelector('.s-text');

  let content = '', ntok = 0, phase = 'loading_model', finished = false;

  const tick = () => {
    if (finished) return;
    statusText.textContent = phaseLabel(phase) + '… ' + elapsedS() + ' с' +
      (phase === 'generating' && ntok ? ' · ~' + ntok + ' ток.' : '');
  };
  const tickTimer = setInterval(tick, 300);
  tick();

  const finish = () => { finished = true; clearInterval(tickTimer); statusEl.classList.add('done'); };
  const showError = (msg, detail) => {
    finish();
    if (detail) console.error(detail);
    bubble.textContent = (content ? content + '\n\n' : '') + '⛔ ' + msg;
    bubble.classList.add('error');
    statusEl.remove();
  };

  const parseSSE = (raw) => {
    let ev = null, data = null;
    for (const line of raw.split('\n')){
      if (line.startsWith('event:')) ev = line.slice(6).trim();
      else if (line.startsWith('data:')) data = line.slice(5).trim();
    }
    return ev ? { ev, data: data ? JSON.parse(data) : {} } : null;
  };

  try {
    const r = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: text, session_id: sessionId }),
      signal: controller.signal
    });
    if (!r.ok || !r.body) throw new Error('HTTP ' + r.status);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true){
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0){
        const msg = parseSSE(buf.slice(0, i));
        buf = buf.slice(i + 2);
        if (!msg) continue;
        if (msg.ev === 'start' || msg.ev === 'status'){
          if (msg.data.phase) phase = msg.data.phase;
          if (msg.ev === 'start' && msg.data.model) setSelectValue(msg.data.model);
        } else if (msg.ev === 'delta'){
          content += msg.data.t;
          ntok++;
          bubble.textContent = content;
          bubble.appendChild(statusEl);
        } else if (msg.ev === 'done'){
          finish();
          bubble.textContent = content;
          bubble.appendChild(statusEl);
          statusEl.textContent = '~' + ntok + ' ток · ' + elapsedS() + ' с';
        } else if (msg.ev === 'stopped'){
          finish();
          const label = msg.data.reason === 'superseded'
            ? '⏹ заменено новым запросом' : '⏹ генерация остановлена';
          bubble.textContent = content;
          if (content){ bubble.appendChild(statusEl); statusEl.textContent = label; }
          else bubble.textContent = label;
        } else if (msg.ev === 'error'){
          showError(msg.data.message, msg.data.detail);
        }
        scroll();
      }
    }
    if (!finished) finish();
  } catch (err) {
    if (err && err.name === 'AbortError'){
      // «Стоп» или уход со страницы — сервер уже остановил генерацию в Ollama
      finish();
      bubble.textContent = content;
      bubble.appendChild(statusEl);
      statusEl.textContent = '⏹ генерация остановлена';
    } else {
      showError('Ошибка запроса: ' + err);
      refreshStatus();
    }
  } finally {
    clearInterval(tickTimer);
    activeControllers.delete(controller);
    if (!activeControllers.size) stopBtn.style.display = 'none';
    input.focus();
    scroll();
  }
}

document.getElementById('form').addEventListener('submit', (e) => { e.preventDefault(); run(); });
stopBtn.addEventListener('click', stopGeneration);
// закрытие/уход со страницы → рвём fetch, сервер останавливает генерацию в Ollama
window.addEventListener('pagehide', () => { for (const c of activeControllers) c.abort(); });

document.querySelectorAll('.chip').forEach(chip => chip.addEventListener('click', () => {
  input.value = chip.dataset.q || '';
  input.focus();
}));

// ---------------------------------------------- Память диалога (как в task-25)

const SESSION_KEY = 'chat_session_id';

function newSessionId(){
  return (crypto.randomUUID ? crypto.randomUUID()
    : 's' + Date.now() + Math.random().toString(16).slice(2)).replace(/[^A-Za-z0-9_-]/g, '');
}
function ensureSessionId(){
  let sid = localStorage.getItem(SESSION_KEY);
  if (!sid || !/^[A-Za-z0-9_-]{8,64}$/.test(sid)){
    sid = newSessionId();
    localStorage.setItem(SESSION_KEY, sid);
  }
  return sid;
}
const sessionId = ensureSessionId();

function showHero(show){ if (heroEl) heroEl.style.display = show ? '' : 'none'; }

async function restoreHistory(){
  try {
    const r = await fetch('/api/session/' + sessionId);
    if (!r.ok) return;
    const d = await r.json();
    const h = d.history || [];
    if (!h.length) return;
    showHero(false);
    h.forEach(m => addRow(m.role === 'user' ? 'user' : 'assistant', m.content));
  } catch(e){ /* истории нет — начинаем с заставки */ }
}

document.getElementById('newchat-btn').addEventListener('click', async () => {
  try { await fetch('/api/session/' + sessionId, { method: 'DELETE' }); } catch(e){}
  localStorage.setItem(SESSION_KEY, newSessionId());
  location.reload();
});

restoreHistory();
</script>
</body>
</html>
"""


@app.get("/")
def index():
    return render_template_string(HTML)


if __name__ == "__main__":
    app.run(debug=True)
