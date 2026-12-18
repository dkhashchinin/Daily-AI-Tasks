"""Проверка доступности облака (сети) — вход маршрутизатора.

Правило переключения должно знать про сеть до запроса: если облако/сеть
недоступны — работает только локальная часть. Здесь честная проба TCP-соединения
до хоста облачного API (из GPUSTACK_BASE_URL) с коротким таймаутом и TTL-кэшем,
чтобы не долбить сеть на каждом вопросе.

- cloud_reachable()      — последняя известная доступность (кэш TTL);
- probe()                — живая проба прямо сейчас (обновляет кэш);
- set_override(True/False) — принудительный режим для теста «сети нет»
  (имитирует отключённую сеть без доступа к настройкам машины);
- report_failure()       — облачный вызов упал по сети: пометить облако вниз.
"""
from __future__ import annotations

import os
import socket
import threading
import time
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

try:
    from dotenv import load_dotenv
    load_dotenv(ROOT / ".env")
except ImportError:
    pass

PROBE_TIMEOUT_S = 2.5   # живая проба не должна тормозить запрос
TTL_S = 30.0            # сколько секунд доверяем последней пробе

_lock = threading.Lock()
_state = {"ok": None, "ts": 0.0}          # ok=None — ещё не проверяли
_override: bool | None = None             # тестовый принудительный режим


def _cloud_host_port() -> tuple[str, int]:
    url = os.getenv("GPUSTACK_BASE_URL", "https://gpustack.data.lmru.tech/v1")
    p = urllib.parse.urlparse(url)
    host = p.hostname or "gpustack.data.lmru.tech"
    port = p.port or (443 if p.scheme == "https" else 80)
    return host, port


def probe() -> bool:
    """Живая TCP-проба до облачного хоста. Обновляет кэш."""
    host, port = _cloud_host_port()
    t0 = time.monotonic()
    ok = False
    try:
        with socket.create_connection((host, port), timeout=PROBE_TIMEOUT_S):
            ok = True
    except OSError:
        ok = False
    wall = time.monotonic() - t0
    with _lock:
        _state["ok"] = ok
        _state["ts"] = time.monotonic()
    if not ok:
        import logging
        logging.getLogger("netcheck").info(
            "облако недостижимо: %s:%s (%.2f с) — офлайн-режим", host, port, wall)
    return ok


def cloud_reachable(force: bool = False) -> bool:
    """Доступно ли облако: override > кэш TTL > живая проба."""
    global _override
    if _override is not None:
        return _override
    with _lock:
        fresh = _state["ok"] is not None and (time.monotonic() - _state["ts"]) < TTL_S
        cached = _state["ok"]
    if fresh:
        return bool(cached)
    return probe()


def report_failure() -> None:
    """Облачный вызов упал по сети — считать облако недоступным и перезапустить TTL."""
    with _lock:
        _state["ok"] = False
        _state["ts"] = time.monotonic()


def set_override(value: bool | None) -> None:
    """Принудительно задать доступность облака (None — вернуть обычный режим)."""
    global _override
    _override = value


def status() -> dict:
    """Снимок состояния для /api/env и отчёта."""
    with _lock:
        ok, ts = _state["ok"], _state["ts"]
    host, port = _cloud_host_port()
    return {
        "reachable": cloud_reachable(),
        "override": _override,
        "last_probe_ok": ok,
        "last_probe_age_s": round(time.monotonic() - ts, 1) if ts else None,
        "host": host,
        "port": port,
    }
