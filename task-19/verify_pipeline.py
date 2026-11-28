"""Проверка пайплайна из MCP-инструментов (Задание 19): python verify_pipeline.py.

Сценарии:

  A  happy path на живом сервере rates-store — цепочка fetch_rates ->
     analyze_rates -> save_report проходит полностью, данные доезжают без
     искажений (шаг 4 сверяет сохранённое с обработанным);
  B  сбой на шаге 1 (валюты, которых нет в ЦБ) — analyze_rates и save_report
     НЕ вызываются, причина в трейсе;
  C..I  скриптовые сценарии без сети (ScriptedBridge из app/pipeline.py):
     пустые данные на шаге 1, ошибка обработки на шаге 2, ошибка сохранения
     на шаге 3, не-JSON ответ, упавший MCP-вызов, искажение данных при
     проверке чтением, отказ analysis.analyze на мусорном входе.

Те же демо-сбои доступны в веб-панели «Пайплайн» (кнопки «сломать шаг»).
Каждый сценарий печатает ПАСС/ПРОВАЛ и детали; код возврата 0, если все
прошли. Нужен доступ к https://www.cbr-xml-daily.ru (сценарии A и B).
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.pipeline import (  # noqa: E402
    ScriptedBridge,
    build_scripted_bridge,
    script_analyze,
    script_fetch,
    script_save,
)

_GOOD_RATES = {"USD": 81.23, "EUR": 93.45}


class Checks:
    """Копилка проверок одного сценария."""

    def __init__(self, name: str):
        self.name = name
        self.failures: list[str] = []

    def check(self, condition: bool, ok: str, fail: str) -> None:
        if condition:
            print(f"    ok  {ok}")
        else:
            print(f"    ПРОВАЛ: {fail}")
            self.failures.append(fail)

    @property
    def passed(self) -> bool:
        return not self.failures


# ------------------------------------------------------------------ сценарии

def scenario_happy_path(bridge) -> Checks:
    """A: живая цепочка проходит, данные доезжают без искажений."""
    from app.pipeline import run_pipeline

    c = Checks("A. happy path (живой сервер rates-store)")
    result = run_pipeline(bridge, currencies="USD,EUR")
    steps = result["steps"]

    c.check(result["status"] == "completed",
            "статус completed",
            f"статус {result['status']!r}, error={result['error']!r}")
    c.check(all(s["ok"] for s in steps) and len(steps) == 4,
            "все 4 шага ok (3 шага цепочки + проверка чтением)",
            f"шагов {len(steps)}, ok={[s['ok'] for s in steps]}")
    c.check(isinstance(result["report_id"], int),
            f"отчёт сохранён #{result['report_id']}",
            f"report_id={result['report_id']!r}")
    c.check([s["tool"] for s in steps] ==
            ["fetch_rates", "analyze_rates", "save_report", "read_reports"],
            "цепочка вызывалась по порядку: fetch -> analyze -> save -> read",
            f"порядок инструментов: {[s['tool'] for s in steps]}")

    fetched = json.loads(steps[0]["result"])
    analyzed = json.loads(steps[1]["result"])
    c.check(analyzed["rates"] == fetched["rates"],
            "данные шага 1 -> шаг 2 дошли без искажений (rates совпадают)",
            f"rates шага 1 {fetched['rates']} != rates шага 2 {analyzed['rates']}")
    saved = json.loads(steps[2]["result"])
    c.check(saved["rates"] == analyzed["rates"],
            "данные шага 2 -> шаг 3 дошли без искажений",
            f"rates шага 2 != rates шага 3")
    readback = json.loads(steps[3]["result"])
    c.check(readback["reports"][0]["rates"] == analyzed["rates"],
            "прочитанное из SQLite совпадает с обработанным (сохранение корректно)",
            "read_reports вернул другие rates")
    return c


def scenario_fail_step1_live(bridge) -> Checks:
    """B: валюты, которых нет в ЦБ -> остановка на шаге 1, дальше не идём."""
    from app.pipeline import run_pipeline

    c = Checks("B. сбой на шаге 1: неизвестные валюты ZZZ,QQQ (живой сервер)")
    result = run_pipeline(bridge, currencies="ZZZ,QQQ", verify=False)

    c.check(result["status"] == "failed",
            "статус failed", f"статус {result['status']!r}")
    c.check(result["failed_step"] == 1,
            "цепочка остановлена на шаге 1",
            f"failed_step={result['failed_step']!r}")
    c.check(len(result["steps"]) == 1,
            "выполнен только шаг 1 — analyze_rates и save_report не вызывались",
            f"в трейсе шагов: {len(result['steps'])}")
    c.check(bool(result["error"]) and "ZZZ" in result["error"],
            "причина понятна из трейса",
            f"error={result['error']!r}")
    return c


def scenario_empty_step1() -> Checks:
    """C: пустые данные без ключа error — guard «не пустые данные»."""
    from app.pipeline import run_pipeline

    c = Checks("C. пустые данные на шаге 1 (rates пуст, без error)")
    bridge = build_scripted_bridge("empty_step1")
    result = run_pipeline(bridge, currencies="USD")

    c.check(result["failed_step"] == 1 and result["status"] == "failed",
            "остановка на шаге 1", f"{result['status']}, шаг {result['failed_step']}")
    c.check("пуст" in (result["error"] or ""),
            f"причина: {result['error']}", f"error={result['error']!r}")
    c.check([name for name, _ in bridge.calls] == ["fetch_rates"],
            "следующий инструмент не вызывался",
            f"вызовы: {[name for name, _ in bridge.calls]}")
    return c


def scenario_fail_step2() -> Checks:
    """D: fetch ok, но обработка вернула ошибку -> save_report не вызывается."""
    from app.pipeline import run_pipeline

    c = Checks("D. ошибка на шаге 2 (analyze_rates вернул error)")
    bridge = build_scripted_bridge("error_step2")
    result = run_pipeline(bridge, currencies="USD", verify=False)

    c.check(result["failed_step"] == 2 and result["status"] == "failed",
            "остановка на шаге 2 (обработка)",
            f"{result['status']}, шаг {result['failed_step']}")
    c.check("инструмент вернул ошибку" in (result["error"] or ""),
            f"причина: {result['error']}", f"error={result['error']!r}")
    called = [name for name, _ in bridge.calls]
    c.check(called == ["fetch_rates", "analyze_rates"],
            "save_report не вызывался после сбоя обработки",
            f"вызовы: {called}")
    return c


def scenario_fail_step3() -> Checks:
    """E: обработка ok, сохранение упало -> проверка чтением не запускается."""
    from app.pipeline import run_pipeline

    c = Checks("E. ошибка на шаге 3 (save_report вернул error)")
    bridge = build_scripted_bridge("error_step3")
    result = run_pipeline(bridge, currencies="USD")

    c.check(result["failed_step"] == 3 and result["status"] == "failed",
            "остановка на шаге 3 (сохранение)",
            f"{result['status']}, шаг {result['failed_step']}")
    c.check("save_report" in (result["error"] or ""),
            f"причина: {result['error']}", f"error={result['error']!r}")
    called = [name for name, _ in bridge.calls]
    c.check(called == ["fetch_rates", "analyze_rates", "save_report"],
            "read_reports после сбоя сохранения не вызывался",
            f"вызовы: {called}")
    c.check(result["report_id"] is None,
            "результат не сохранён — report_id не выдуман",
            f"report_id={result['report_id']!r}")
    return c


def scenario_not_json() -> Checks:
    """F: инструмент вернул не-JSON — цепочка не должна ломаться молча."""
    from app.pipeline import run_pipeline

    c = Checks("F. не-JSON ответ на шаге 1")
    bridge = ScriptedBridge({"fetch_rates": "<html>Bad Gateway</html>"})
    result = run_pipeline(bridge, currencies="USD", verify=False)

    c.check(result["failed_step"] == 1 and result["status"] == "failed",
            "остановка на шаге 1", f"{result['status']}, шаг {result['failed_step']}")
    c.check("не JSON" in (result["error"] or ""),
            f"причина: {result['error']}", f"error={result['error']!r}")
    c.check("Bad Gateway" in (result["error"] or ""),
            "фрагмент сырого ответа виден в причине",
            "сырой ответ потерян")
    return c


def scenario_transport_error() -> Checks:
    """G: MCP-вызов упал целиком (сервер недоступен) — та же дисциплина."""
    from app.pipeline import run_pipeline

    c = Checks("G. транспортная ошибка на шаге 1")
    bridge = ScriptedBridge({"fetch_rates": RuntimeError("server process died")})
    result = run_pipeline(bridge, currencies="USD", verify=False)

    c.check(result["failed_step"] == 1 and result["status"] == "failed",
            "остановка на шаге 1", f"{result['status']}, шаг {result['failed_step']}")
    c.check("MCP-вызов упал" in (result["error"] or ""),
            f"причина: {result['error']}", f"error={result['error']!r}")
    return c


def scenario_distortion() -> Checks:
    """H: сохранение соврало (вернуло одно, записало другое) — ловим чтением."""
    from app.pipeline import run_pipeline

    c = Checks("H. искажение данных между шагами 3 и 4")
    bridge = ScriptedBridge({
        "fetch_rates": script_fetch(_GOOD_RATES),
        "analyze_rates": script_analyze,
        "save_report": script_save,
        "read_reports": json.dumps({
            "count": 1, "total": 1,
            "reports": [{"id": 1, "ts": "2026-11-27 12:00:01",
                         "rates": {"USD": 999.99, "EUR": 999.99}}],
        }, ensure_ascii=False),
    })
    result = run_pipeline(bridge, currencies="USD")

    c.check(result["failed_step"] == 4 and result["status"] == "failed",
            "остановка на шаге 4 (проверка чтением)",
            f"{result['status']}, шаг {result['failed_step']}")
    c.check("не совпадают" in (result["error"] or ""),
            f"причина: {result['error']}", f"error={result['error']!r}")
    return c


def scenario_analysis_rejects_garbage() -> Checks:
    """I: analysis.analyze отбраковывает мусор — инструмент не придумает данных."""
    from mcp_rates_store import analysis

    c = Checks("I. analysis.analyze отбраковывает мусорный вход")
    cases = [
        ("не объект", "текст", "JSON-объектом"),
        ("нет rates", {"fetched_at": "x"}, "нет поля rates"),
        ("rates пустой", {"rates": {}}, "пуст"),
        ("курс не число", {"rates": {"USD": "дорого"}}, "должен быть числом"),
        ("курс булев", {"rates": {"USD": True}}, "должен быть числом"),
        ("курс отрицательный", {"rates": {"USD": -5}}, "положительным"),
        ("курс NaN", {"rates": {"USD": float("nan")}}, "положительным"),
    ]
    for label, payload, expected in cases:
        try:
            analysis.analyze(payload)
            c.check(False, f"{label}: отбраковано", f"{label}: НЕ отбраковано!")
        except analysis.AnalysisError as exc:
            c.check(expected in str(exc),
                    f"{label}: AnalysisError({exc})",
                    f"{label}: текст не про {expected}: {exc}")
    return c


# ---------------------------------------------------------------------- прогон

def main() -> None:
    if sys.platform == "win32":
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    from app.mcp_bridge import McpBridge, _server_command

    print("Проверка пайплайна fetch_rates -> analyze_rates -> save_report\n")

    results: list[Checks] = []
    bridge = McpBridge(_server_command("mcp_rates_store"))
    try:
        print("[1/2] Живой сервер rates-store")
        results.append(scenario_happy_path(bridge))
        results.append(scenario_fail_step1_live(bridge))
    finally:
        bridge.close()

    print("\n[2/2] Скриптовые сценарии (ScriptedBridge, без сети)")
    for scenario in (
        scenario_empty_step1, scenario_fail_step2, scenario_fail_step3,
        scenario_not_json, scenario_transport_error, scenario_distortion,
        scenario_analysis_rejects_garbage,
    ):
        results.append(scenario())

    passed = sum(1 for c in results if c.passed)
    print("\n" + "=" * 64)
    for c in results:
        print(f"  {'ПАСС ' if c.passed else 'ПРОВАЛ'}  {c.name}")
    print("=" * 64)
    print(f"Итого: {passed}/{len(results)} сценариев прошли")
    if passed < len(results):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
