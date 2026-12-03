"""FastMCP-сервер rates-store: шесть инструментов — пайплайн и хранилище.

Пайплайн «получил -> обработал -> сохранил» (композиция MCP-инструментов):

  шаг 1  fetch_rates(payload)          — получение данных: курсы ЦБ РФ;
  шаг 2  analyze_rates(payload)        — обработка: валидация + агрегаты
                                         + изменения к последнему снимку;
  шаг 3  save_report(payload)          — сохранение результата обработки
                                         в таблицу reports (SQLite).

Вспомогательные инструменты чтения:

  read_snapshots(hours)                — сырые снимки планировщика;
  read_reports(limit)                  — сохранённые отчёты обработки;
  save_snapshot(payload)               — сырой снимок (использует планировщик).

Контракт композиции (одинаков и для кода-раннера, и для LLM-агента):
инструмент возвращает JSON-строку; при проблеме — {"error": "..."} и НИКАКИХ
придуманных данных. Получив {"error"} или пустые данные, следующий инструмент
цепочки не вызывается — цепочка останавливается с понятной причиной.

Схемы инструментов FastMCP строит сам из сигнатур и docstring'ов.
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from dotenv import load_dotenv

from mcp.server.fastmcp import FastMCP

from . import analysis, store
from .rates import RatesError, fetch_latest_rates

load_dotenv(ROOT / ".env")

mcp = FastMCP("rates-store")


def _dumps(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, indent=2)


def _parse_json_arg(payload: str, tool: str) -> tuple[dict | None, str | None]:
    """Разобрать строковый аргумент payload -> (dict, None) или (None, error)."""
    try:
        data = json.loads(payload)
    except (TypeError, json.JSONDecodeError) as exc:
        return None, f"{tool}: payload должен быть JSON-строкой с объектом: {exc}"
    if not isinstance(data, dict):
        return None, f"{tool}: payload должен быть JSON-объектом, а не массивом/скаляром"
    return data, None


def _previous_snapshot() -> dict | None:
    """Последний сохранённый снимок в виде {'id', 'ts', 'rates': {...}}."""
    rows = store.read_recent(1)
    if not rows:
        return None
    row = rows[0]
    rates = {
        str(key).upper(): value
        for key, value in row.items()
        if key not in ("id", "ts") and isinstance(value, (int, float))
    }
    return {"id": row["id"], "ts": row["ts"], "rates": rates}


# -------------------------------------------------------- шаг 1: получение данных

@mcp.tool()
def fetch_rates(currencies: str = "USD,EUR,CNY,GBP") -> str:
    """ШАГ 1 пайплайна: получить актуальные курсы ЦБ РФ по выбранным валютам.

    Args:
        currencies: коды валют ЦБ через запятую, до 8 штук,
            например "USD,EUR" или "USD,JPY,KZT". Пусто — USD, EUR, CNY, GBP.
            Коды, которых нет в справочнике ЦБ, вернутся в поле unknown.

    Возвращает JSON с полем rates ({код: курс}) — его нужно передать как
    payload в analyze_rates (шаг 2). Если в ответе есть {"error": ...} или
    rates пуст — цепочку нужно ОСТАНОВИТЬ и сообщить ошибку: не выдумывайте
    курсы и не вызывайте analyze_rates.
    """
    try:
        return _dumps(fetch_latest_rates(currencies))
    except RatesError as exc:
        return _dumps({"error": str(exc)})


# ---------------------------------------------------------- шаг 2: обработка

@mcp.tool()
def analyze_rates(payload: str) -> str:
    """ШАГ 2 пайплайна: обработать вывод fetch_rates и посчитать агрегаты.

    Args:
        payload: JSON-строка — результат fetch_rates
            ({"fetched_at": ..., "rates": {"USD": ..., ...}, "unknown": [...]}).

    Проверяет данные (rates непустой, все курсы — положительные числа) и
    возвращает отчёт обработки: rates, stats (count/min/max/avg/spread_pct),
    changes_vs_previous (дельты к последнему сохранённому снимку, если он
    есть) и source-поля. Ничего не придумывает: на некорректных или пустых
    данных возвращает {"error": "..."} — тогда НЕ вызывайте save_report,
    остановитесь и сообщите причину.
    """
    data, error = _parse_json_arg(payload, "analyze_rates")
    if error:
        return _dumps({"error": error})
    try:
        report = analysis.analyze(data, _previous_snapshot())
    except analysis.AnalysisError as exc:
        return _dumps({"error": str(exc)})
    return _dumps(report)


# --------------------------------------------------- шаг 3: сохранение результата

@mcp.tool()
def save_report(payload: str) -> str:
    """ШАГ 3 пайплайна: сохранить результат обработки в SQLite (reports).

    Args:
        payload: JSON-строка — результат analyze_rates
            ({"rates": {...}, "stats": {...}, ...}).

    Принимает только отчёт обработки: payload обязан содержать непустой
    rates и stats — сырой вывод fetch_rates будет отклонён с {"error"},
    чтобы между шагами цепочки не потерялся контракт. Возвращает
    {"saved": true, "id", "ts", "rates"}.
    """
    data, error = _parse_json_arg(payload, "save_report")
    if error:
        return _dumps({"error": error})
    if "error" in data and "rates" not in data:
        return _dumps({
            "error": "save_report: получен ответ с ошибкой, а не отчёт обработки "
                     f"({data.get('error')}) — сохранять нечего"
        })
    rates = data.get("rates")
    if not isinstance(rates, dict) or not rates:
        return _dumps({"error": "save_report: в payload нет непустого rates — "
                                "ожидался вывод analyze_rates, а не сырые данные"})
    if not isinstance(data.get("stats"), dict):
        return _dumps({"error": "save_report: в payload нет stats — ожидался "
                                "вывод analyze_rates (сначала вызовите analyze_rates)"})
    saved = store.save_report(data)
    saved["saved"] = True
    saved["rates"] = rates
    return _dumps(saved)


# --------------------------------------------------------------- чтение накопленного

@mcp.tool()
def read_reports(limit: int = 10) -> str:
    """Прочитать сохранённые отчёты обработки (новые сверху) JSON-списком.

    Args:
        limit: сколько последних отчётов вернуть, 1..500 (по умолчанию 10).

    Используется для проверки пайплайна чтением: сохранённые rates должны
    совпадать с обработанными. Если отчётов нет — вернётся пустой список,
    а не придуманные данные.
    """
    rows = store.read_reports(limit)
    return _dumps({
        "count": len(rows),
        "total": store.count_reports(),
        "reports": rows,
    })


@mcp.tool()
def save_snapshot(payload: str) -> str:
    """Сохранить сырой снимок курсов в SQLite (один запуск планировщика = одна строка).

    Args:
        payload: JSON-строка, обычно результат fetch_rates
            ({"fetched_at": ..., "rates": {"USD": ..., "EUR": ...}}).
            Поля rates.USD/EUR/CNY/GBP раскладываются по колонкам,
            весь payload целиком сохраняется в колонке payload.
    """
    data, error = _parse_json_arg(payload, "save_snapshot")
    if error:
        return _dumps({"error": error})
    saved = store.save_snapshot(data)
    saved["saved"] = True
    # В подтверждении возвращаем все валюты из payload, а не только
    # фиксированные колонки: набор может меняться от запуска к запуску.
    saved["rates"] = data.get("rates") or {}
    return _dumps(saved)


@mcp.tool()
def read_snapshots(hours: float = 24.0) -> str:
    """Прочитать накопленные снимки за период и вернуть их JSON-списком.

    Args:
        hours: глубина периода в часах; 0 — вся накопленная история.
            Возвращаются снимки от старых к новым: id, ts, usd, eur, cny, gbp.
    """
    rows = store.read_snapshots(hours)
    return _dumps({"period_hours": hours, "count": len(rows), "snapshots": rows})


def main() -> None:
    store.init_db()
    mcp.run()
