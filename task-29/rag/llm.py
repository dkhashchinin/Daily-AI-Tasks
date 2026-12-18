"""Генерация ответа: Ollama (локальная модель) или GPUStack (облачная).

Единый интерфейс `chat(messages, ...)` -> GenResult: текст + честные метрики
(время, токены промпта/генерации). Для Ollama используется нативный /api/chat
(stdlib): только он возвращает prompt_eval_count и num_ctx — по ним видно,
обрезал ли Ollama промпт, который не влез в контекст.
"""
from __future__ import annotations

import json
import os
import subprocess
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OLLAMA = "http://localhost:11434"

try:
    from dotenv import load_dotenv
    load_dotenv(ROOT / ".env")
except ImportError:
    pass

CLOUD_API_KEY = os.getenv("GPUSTACK_API_KEY", "")
CLOUD_BASE_URL = os.getenv("GPUSTACK_BASE_URL", "https://gpustack.data.lmru.tech/v1")
CLOUD_MODEL = os.getenv("GPUSTACK_MODEL", "deepseek-v4-flash")


# Русский текст у llama-токенайзера ≈ 3.2–3.6 символа на токен; оценка до запроса.
CHARS_PER_TOKEN = 3.2


@dataclass
class GenResult:
    text: str = ""
    ok: bool = True
    error: str = ""
    wall_s: float = 0.0
    prompt_tokens: int = 0
    gen_tokens: int = 0
    prompt_tps: float = 0.0
    gen_tps: float = 0.0
    truncated: bool = False   # Ollama обрезал промпт (не влез в num_ctx)
    ttft_s: float = 0.0       # время до первого токена (стreaming), сек
    detail: dict = field(default_factory=dict)


# ------------------------------------------------------------------ Ollama

def _http_json(path: str, payload: dict | None = None, timeout: float = 300.0) -> dict:
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        OLLAMA + path, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def ollama_running() -> bool:
    try:
        _http_json("/api/tags", timeout=3)
        return True
    except Exception:  # noqa: BLE001 — недоступен = не запущен
        return False


def installed_models() -> list[str]:
    try:
        tags = _http_json("/api/tags", timeout=5)
        return sorted(m.get("name", "") for m in tags.get("models", []))
    except Exception:  # noqa: BLE001
        return []


def _find_ollama_binary() -> str | None:
    exe = "ollama.exe" if os.name == "nt" else "ollama"
    from shutil import which
    found = which(exe)
    if found:
        return found
    if os.name == "nt":
        for path in (os.path.expandvars(r"%LOCALAPPDATA%\Programs\Ollama\ollama.exe"),
                     r"C:\Program Files\Ollama\ollama.exe"):
            if os.path.exists(path):
                return path
    return None


def ensure_ollama() -> bool:
    """Поднять ollama serve, если не запущен; True — сервис отвечает."""
    if ollama_running():
        return True
    exe = _find_ollama_binary()
    if not exe:
        return False
    kwargs: dict = {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL,
                    "stdin": subprocess.DEVNULL}
    if os.name == "nt":
        kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        kwargs["start_new_session"] = True
    subprocess.Popen([exe, "serve"], **kwargs)
    for _ in range(40):
        if ollama_running():
            return True
        time.sleep(0.25)
    return False


def warm(model: str, num_ctx: int | None = None) -> bool:
    """Прогреть модель (пустой запрос), keep_alive=-1 — не выгружать."""
    options = {"num_ctx": num_ctx} if num_ctx else {}
    try:
        _http_json("/api/generate", {"model": model, "prompt": "", "stream": False,
                                     "keep_alive": -1, "options": options}, timeout=600)
        return True
    except Exception:  # noqa: BLE001
        return False


def _stream_chat(messages: list[dict], body: dict, *, timeout: float) -> dict:
    """Стриминговый /api/chat (NDJSON). Собирает текст и метрики как не-стрим,
    плюс честное время до первого токена (ttft_s) — замер от отправки запроса
    до первой строки ответа (первый токен после префилла)."""
    req = urllib.request.Request(
        OLLAMA + "/api/chat", data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"})
    t0 = time.monotonic()
    ttft: float | None = None
    parts: list[str] = []
    last: dict = {}
    with urllib.request.urlopen(req, timeout=timeout) as r:
        for raw in r:
            line = raw.decode("utf-8").strip()
            if not line:
                continue
            try:
                chunk = json.loads(line)
            except json.JSONDecodeError:
                continue
            if ttft is None:
                ttft = time.monotonic() - t0
            msg = chunk.get("message") or {}
            if msg.get("content"):
                parts.append(msg["content"])
            last = chunk
    resp = dict(last)
    resp["content"] = "".join(parts)
    resp["_ttft_s"] = round(ttft or 0.0, 3)
    return resp


def ollama_chat(messages: list[dict], *, model: str, num_ctx: int = 4096,
                temperature: float = 0.0, max_tokens: int | None = None,
                json_schema: dict | None = None,
                timeout: float = 600.0, measure_ttft: bool = False) -> GenResult:
    options: dict = {"temperature": temperature, "num_ctx": num_ctx}
    if max_tokens:
        options["num_predict"] = max_tokens
    stream = measure_ttft
    body: dict = {"model": model, "messages": messages, "stream": stream,
                  "keep_alive": -1, "options": options}
    if json_schema:
        # нативный структурированный вывод Ollama: JSON-схема на уровне
        # грамматики — модель физически не может выдать невалидный JSON
        body["format"] = json_schema
    t0 = time.monotonic()
    try:
        if stream:
            resp = _stream_chat(messages, body, timeout=timeout)
        else:
            resp = _http_json("/api/chat", body, timeout=timeout)
    except urllib.error.HTTPError as exc:
        try:
            msg = json.loads(exc.read().decode("utf-8")).get("error", "")
        except Exception:  # noqa: BLE001
            msg = f"HTTP {exc.code}"
        return GenResult(ok=False, error=f"Ollama: {msg}", wall_s=time.monotonic() - t0)
    except Exception as exc:  # noqa: BLE001
        return GenResult(ok=False, error=f"Ollama недоступна: {exc}",
                         wall_s=time.monotonic() - t0)

    wall = time.monotonic() - t0
    p_tok = resp.get("prompt_eval_count") or 0
    g_tok = resp.get("eval_count") or 0
    p_dur = (resp.get("prompt_eval_duration") or 0) / 1e9
    g_dur = (resp.get("eval_duration") or 0) / 1e9
    # Ollama молча обрезает промпт, не влезший в num_ctx (в 0.40 — до ~половины
    # контекста, даже system-промпт режется). Точное число ушедших токенов
    # знать нельзя, поэтому сравним оценку по символам с реально обработанной.
    est = round(sum(len(m.get("content") or "") for m in messages) / CHARS_PER_TOKEN)
    truncated = bool(p_tok and est > p_tok * 1.25)
    return GenResult(
        text=resp.get("content") or (resp.get("message") or {}).get("content", "") or "",
        ok=True, wall_s=wall, prompt_tokens=p_tok, gen_tokens=g_tok,
        prompt_tps=round(p_tok / p_dur, 1) if p_dur > 0 else 0.0,
        gen_tps=round(g_tok / g_dur, 1) if g_dur > 0 else 0.0,
        truncated=truncated,
        ttft_s=resp.get("_ttft_s", 0.0),
        detail={"load_s": round((resp.get("load_duration") or 0) / 1e9, 2),
                "num_ctx": num_ctx, "prompt_est_tokens": est})


# ------------------------------------------------------------------ Cloud

def cloud_available() -> bool:
    return bool(CLOUD_API_KEY)


def cloud_chat(messages: list[dict], *, model: str | None = None,
               temperature: float = 0.0, max_tokens: int | None = None,
               timeout: float = 120.0) -> GenResult:
    if not cloud_available():
        return GenResult(ok=False, error="GPUSTACK_API_KEY не задан (.env)")
    from openai import OpenAI
    client = OpenAI(base_url=CLOUD_BASE_URL, api_key=CLOUD_API_KEY,
                    timeout=timeout, max_retries=0)
    t0 = time.monotonic()
    try:
        kwargs: dict = {"model": model or CLOUD_MODEL, "messages": messages,
                        "temperature": temperature}
        if max_tokens:
            kwargs["max_tokens"] = max_tokens
        r = client.chat.completions.create(**kwargs)
    except Exception as exc:  # noqa: BLE001
        return GenResult(ok=False, error=f"Cloud: {type(exc).__name__}: {exc}",
                         wall_s=time.monotonic() - t0)
    wall = time.monotonic() - t0
    p_tok = r.usage.prompt_tokens if r.usage else 0
    g_tok = r.usage.completion_tokens if r.usage else 0
    return GenResult(
        text=(r.choices[0].message.content or "") if r.choices else "",
        ok=True, wall_s=wall, prompt_tokens=p_tok, gen_tokens=g_tok,
        prompt_tps=round(p_tok / wall, 1) if wall > 0 else 0.0,
        gen_tps=round(g_tok / wall, 1) if wall > 0 else 0.0)


def chat(messages: list[dict], *, provider: str = "local", model: str = "",
         num_ctx: int = 4096, temperature: float = 0.0,
         max_tokens: int | None = None,
         json_schema: dict | None = None,
         measure_ttft: bool = False) -> GenResult:
    """Диспетчер: provider='local' -> Ollama, 'cloud' -> GPUStack."""
    if provider == "cloud":
        return cloud_chat(messages, model=model or None, temperature=temperature,
                          max_tokens=max_tokens)
    return ollama_chat(messages, model=model or "llama3.2:latest", num_ctx=num_ctx,
                       temperature=temperature, max_tokens=max_tokens,
                       json_schema=json_schema, measure_ttft=measure_ttft)
