"""Обработка данных (шаг 2 пайплайна): валидация вывода fetch_rates и агрегаты.

Чистые функции без сетевых вызовов: MCP-инструмент analyze_rates передаёт им
вывод fetch_rates и (опционально) последний сохранённый снимок, получает отчёт
обработки. Инструмент не выдумывает данные: любая проблема входа —
AnalysisError, которую сервер превращает в {"error": ...}, а пайплайн на этом
останавливается и не вызывает следующий шаг.
"""
import math
from datetime import datetime


class AnalysisError(ValueError):
    """Входные данные не годятся для обработки."""


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def clean_rates(rates) -> dict[str, float]:
    """Проверить курсы: dict непустой, значения — конечные положительные числа.

    Коды приводятся к верхнему регистру, значения округляются до 4 знаков —
    как в fetch_rates. Булевы отбраковываются (bool — подкласс int).
    """
    if not isinstance(rates, dict):
        raise AnalysisError(
            f"rates должен быть JSON-объектом, получено: {type(rates).__name__}"
        )
    if not rates:
        raise AnalysisError("rates пуст: обрабатывать нечего")
    clean: dict[str, float] = {}
    for code, value in rates.items():
        key = str(code).strip().upper()
        if not key:
            raise AnalysisError("в rates есть пустой код валюты")
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise AnalysisError(f"курс {key} должен быть числом, получено: {value!r}")
        number = float(value)
        if not math.isfinite(number) or number <= 0:
            raise AnalysisError(
                f"курс {key} должен быть конечным положительным числом, получено: {value!r}"
            )
        clean[key] = round(number, 4)
    return clean


def compute_stats(rates: dict[str, float]) -> dict:
    """Агрегаты по набору валют: min/max/avg и разброс в процентах."""
    values = list(rates.values())
    low, high = min(values), max(values)
    return {
        "count": len(values),
        "min": low,
        "max": high,
        "avg": round(sum(values) / len(values), 4),
        "spread_pct": round((high - low) / low * 100, 2) if low else 0.0,
    }


def compute_changes(rates: dict[str, float], previous: dict | None) -> dict | None:
    """Изменения относительно последнего сохранённого снимка (если он есть).

    previous — словарь вида {"id": ..., "ts": ..., "rates": {"USD": ...}}.
    Валюты, которых нет в предыдущем снимке, в дельты не попадают; если не
    совпала ни одна — возвращается None (предсказуемый «нет данных»).
    """
    if not previous:
        return None
    prev_rates = previous.get("rates") or {}
    deltas: dict[str, dict] = {}
    for code, value in rates.items():
        base = prev_rates.get(code)
        if isinstance(base, (int, float)) and not isinstance(base, bool) and base:
            change = value - base
            deltas[code] = {
                "previous": round(float(base), 4),
                "change": round(change, 4),
                "change_pct": round(change / base * 100, 2),
            }
    if not deltas:
        return None
    return {
        "vs_snapshot_id": previous.get("id"),
        "vs_ts": previous.get("ts"),
        "rates": deltas,
    }


def analyze(payload, previous: dict | None = None) -> dict:
    """Обработать вывод fetch_rates -> отчёт обработки.

    Бросает AnalysisError, если данные не годятся: не объект, нет rates,
    rates пуст или содержит не-числа. Никогда не возвращает частично
    придуманных данных: отчёт строится только из проверенных значений.
    """
    if not isinstance(payload, dict):
        raise AnalysisError(
            f"payload должен быть JSON-объектом, получено: {type(payload).__name__}"
        )
    if "rates" not in payload:
        raise AnalysisError("в payload нет поля rates — ожидался вывод fetch_rates")
    rates = clean_rates(payload.get("rates"))
    unknown = payload.get("unknown")
    return {
        "processed_at": _now_iso(),
        "source_fetched_at": payload.get("fetched_at") or "",
        "rates": rates,
        "stats": compute_stats(rates),
        "changes_vs_previous": compute_changes(rates, previous),
        "unknown_in_source": unknown if isinstance(unknown, list) else [],
    }
