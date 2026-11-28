"""Детерминированный пайплайн «получил -> обработал -> сохранил» поверх
MCP-инструментов сервера rates-store.

Композиция выполняется кодом, а не моделью, поэтому поведение предсказуемо:

  шаг 1  fetch_rates    — получение данных (курсы ЦБ РФ);
  шаг 2  analyze_rates  — обработка (валидация, агрегаты, изменения);
  шаг 3  save_report    — сохранение результата обработки в SQLite;
  шаг 4  read_reports   — проверка сохранённого чтением (контроль корректной
                          передачи данных между инструментами, не часть цепочки).

Guard'ы после каждого шага: упавший MCP-вызов, не-JSON ответ, {"error": ...},
пустые данные (rates без значений). Любой guard останавливает цепочку:
следующий инструмент НЕ вызывается, а в трейсе остаётся, на каком шаге и
почему. Раннер ничего не придумывает: в результате только то, что вернули
инструменты. LLM-агент работает с теми же инструментами напрямую — контракт
«ошибка -> остановиться, не выдумывать» зашит в их docstring'ах.
"""
import json
import time
from datetime import datetime

TRACE_RESULT_LIMIT = 700   # сколько сырого ответа инструмента держать в трейсе
TRACE_PAYLOAD_LIMIT = 300  # сколько JSON-аргумента показывать в трейсе

# Шаги цепочки: номер -> (инструмент, роль). Роль попадает в сообщения об
# остановке, чтобы было понятно, на каком этапе (получение/обработка/сохранение)
# всё сломалось.
PIPELINE_STEPS: dict[int, tuple[str, str]] = {
    1: ("fetch_rates", "получение данных"),
    2: ("analyze_rates", "обработка"),
    3: ("save_report", "сохранение результата"),
}


class _StepFailure(Exception):
    """Guard шага не пропустил результат: цепочка должна остановиться."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


def _short(text: str | None, limit: int = TRACE_RESULT_LIMIT) -> str | None:
    if text is None:
        return None
    return text if len(text) <= limit else text[:limit] + f"… (+{len(text) - limit} симв.)"


def _args_view(args: dict) -> dict:
    """Аргументы шага для трейса: currencies целиком, payload — обрезанно."""
    return {
        key: (value if key != "payload" else _short(value, TRACE_PAYLOAD_LIMIT))
        for key, value in args.items()
    }


def _non_empty_rates(value) -> str | None:
    """Guard «не пустые данные»: rates — непустой dict."""
    if not isinstance(value, dict) or not value:
        return "rates пуст — обрабатывать нечего"
    return None


def _run_tool(bridge, tool: str, args: dict, checks: list[tuple[str, object]]):
    """Вызвать MCP-инструмент и прогнать ответ через guard'ы.

    checks — список (описание, функция(parsed) -> str | None): вернулась
    строка — guard сработал, цепочка остановится с этой причиной.
    Возвращает (parsed, raw_text). Иначе бросает _StepFailure.
    """
    try:
        raw = bridge.call_tool(tool, args)
    except Exception as exc:
        raise _StepFailure(f"MCP-вызов упал: {exc}") from exc
    try:
        parsed = json.loads(raw)
    except (TypeError, json.JSONDecodeError) as exc:
        raise _StepFailure(f"ответ не JSON: {exc}; получено: {_short(raw)}") from exc
    if not isinstance(parsed, dict):
        raise _StepFailure(f"ответ не JSON-объект: {_short(raw)}")
    if parsed.get("error"):
        raise _StepFailure(f"инструмент вернул ошибку: {parsed['error']}")
    for description, check in checks:
        problem = check(parsed)
        if problem:
            raise _StepFailure(f"{description}: {problem}")
    return parsed, raw


def run_pipeline(bridge, currencies: str = "", verify: bool = True) -> dict:
    """Прогнать цепочку fetch_rates -> analyze_rates -> save_report.

    bridge — объект с методом call_tool(name, args) -> str (McpBridge или
    подстава в проверках). verify=True добавляет шаг 4: чтение сохранённого
    отчёта через read_reports и сверка с обработанными данными.

    Возвращает dict со статусом, трейсом шагов и причиной остановки.
    """
    from mcp_rates_store.rates import parse_currencies

    currencies = ", ".join(parse_currencies(currencies))
    started_at = datetime.now().astimezone().isoformat(timespec="seconds")
    t0 = time.perf_counter()
    steps: list[dict] = []
    result: dict = {
        "pipeline": "fetch_rates -> analyze_rates -> save_report",
        "currencies": currencies,
        "started_at": started_at,
        "status": "completed",
        "failed_step": None,
        "error": None,
        "steps": steps,
        "report_id": None,
    }

    def finish(status: str, failed_step: int | None = None, error: str | None = None) -> dict:
        result["status"] = status
        result["failed_step"] = failed_step
        result["error"] = error
        result["duration_ms"] = round((time.perf_counter() - t0) * 1000)
        result["finished_at"] = datetime.now().astimezone().isoformat(timespec="seconds")
        return result

    def record(step: int, tool: str, args: dict, ok: bool,
               duration_ms: int, summary: str | None = None,
               raw: str | None = None, error: str | None = None) -> None:
        steps.append({
            "step": step,
            "tool": tool,
            "role": PIPELINE_STEPS.get(step, ("", "проверка"))[1],
            "args": _args_view(args),
            "ok": ok,
            "duration_ms": duration_ms,
            "summary": summary,
            "result": _short(raw),
            "error": error,
        })

    # --- шаг 1: получение данных -------------------------------------------
    step, tool, role = 1, *PIPELINE_STEPS[1]
    args = {"currencies": currencies}
    t1 = time.perf_counter()
    try:
        fetched, raw = _run_tool(bridge, tool, args, [
            ("пустые данные", lambda p: _non_empty_rates(p.get("rates"))),
        ])
    except _StepFailure as exc:
        record(step, tool, args, ok=False,
               duration_ms=round((time.perf_counter() - t1) * 1000),
               raw=None, error=exc.reason)
        return finish("failed", step, f"шаг {step} ({tool} — {role}): {exc.reason}")
    rates = fetched["rates"]
    summary = ", ".join(f"{code}={value}" for code, value in rates.items())
    if fetched.get("unknown"):
        summary += f"; неизвестные коды пропущены: {', '.join(fetched['unknown'])}"
    record(step, tool, args, ok=True,
           duration_ms=round((time.perf_counter() - t1) * 1000),
           summary=summary, raw=raw)

    # --- шаг 2: обработка ----------------------------------------------------
    step, tool, role = 2, *PIPELINE_STEPS[2]
    args = {"payload": raw}
    t2 = time.perf_counter()
    try:
        report, raw2 = _run_tool(bridge, tool, args, [
            ("пустые данные", lambda p: _non_empty_rates(p.get("rates"))),
            ("некорректная обработка", lambda p: None if isinstance(p.get("stats"), dict)
             else "в ответе нет stats"),
        ])
    except _StepFailure as exc:
        record(step, tool, args, ok=False,
               duration_ms=round((time.perf_counter() - t2) * 1000),
               raw=None, error=exc.reason)
        return finish("failed", step, f"шаг {step} ({tool} — {role}): {exc.reason}")
    stats = report["stats"]
    summary2 = (
        f"{stats['count']} валют(ы), avg {stats['avg']}, "
        f"min {stats['min']} / max {stats['max']}"
    )
    changes = report.get("changes_vs_previous")
    summary2 += (
        f"; изменения к снимку #{changes['vs_snapshot_id']}"
        if changes else "; предыдущего снимка нет — без изменений"
    )
    record(step, tool, args, ok=True,
           duration_ms=round((time.perf_counter() - t2) * 1000),
           summary=summary2, raw=raw2)

    # --- шаг 3: сохранение результата ---------------------------------------
    step, tool, role = 3, *PIPELINE_STEPS[3]
    args = {"payload": raw2}
    t3 = time.perf_counter()
    try:
        saved, raw3 = _run_tool(bridge, tool, args, [
            ("сохранение не подтвердилось", lambda p: None
             if p.get("saved") is True and p.get("id") is not None
             else "в ответе нет saved=true и id"),
        ])
    except _StepFailure as exc:
        record(step, tool, args, ok=False,
               duration_ms=round((time.perf_counter() - t3) * 1000),
               raw=None, error=exc.reason)
        return finish("failed", step, f"шаг {step} ({tool} — {role}): {exc.reason}")
    result["report_id"] = saved["id"]
    record(step, tool, args, ok=True,
           duration_ms=round((time.perf_counter() - t3) * 1000),
           summary=f"отчёт #{saved['id']} сохранён ({saved.get('ts')})", raw=raw3)

    # --- шаг 4: проверка чтением (контроль передачи данных) ------------------
    if verify:
        step, tool, role = 4, "read_reports", "проверка чтением"
        args = {"limit": 1}
        t4 = time.perf_counter()
        try:
            readback, raw4 = _run_tool(bridge, tool, args, [
                ("данных нет", lambda p: None if (p.get("reports") or [])
                 else "read_reports вернул пустой список"),
                ("передача данных искажена", lambda p: None
                 if (p["reports"][0].get("rates") or {}) == rates
                 else "сохранённые rates не совпадают с обработанными"),
            ])
        except _StepFailure as exc:
            record(step, tool, args, ok=False,
                   duration_ms=round((time.perf_counter() - t4) * 1000),
                   raw=None, error=exc.reason)
            return finish("failed", step,
                          f"шаг {step} ({tool} — {role}): {exc.reason}")
        top = readback["reports"][0]
        record(step, tool, args, ok=True,
               duration_ms=round((time.perf_counter() - t4) * 1000),
               summary=f"отчёт #{top['id']} прочитан, rates совпадают с шагом 2",
               raw=raw4)

    return finish("completed")


def remaining_steps(failed_step: int | None) -> list[str]:
    """Инструменты после сбоя — их раннер НЕ вызывал (для сообщений и проверок)."""
    if failed_step is None:
        return []
    return [f"{tool} ({role})" for num, (tool, role) in PIPELINE_STEPS.items()
            if num > failed_step]


# ----------------------- мост-подстава и демо-сбои (веб-панель и проверки)

class ScriptedBridge:
    """Мост-подстава: отдаёт заготовленные ответы по имени инструмента.

    Используется кнопками «сломать шаг N» в веб-панели и проверками
    (verify_pipeline.py): живой MCP-сервер не запускается, БД не меняется.
    Журнал calls — какие инструменты реально вызывались и с какими аргументами;
    по нему видно, что на пустых данных следующий инструмент не вызывается.
    Ответ-функция получает словарь аргументов вызова ({"payload": ...}).
    """

    def __init__(self, script: dict):
        self.script = dict(script)
        self.calls: list[tuple[str, dict]] = []

    def call_tool(self, name: str, args: dict) -> str:
        self.calls.append((name, dict(args)))
        if name not in self.script:
            raise KeyError(f"нет заготовки для инструмента {name!r}")
        response = self.script[name]
        if isinstance(response, Exception):
            raise response
        if callable(response):
            return response(args)
        return response


def script_fetch(rates: dict, unknown: list | None = None) -> str:
    """Заготовка ответа fetch_rates (форма как у живого инструмента)."""
    return json.dumps({
        "fetched_at": "2026-11-27T12:00:00+03:00",
        "cbr_date": "2026-11-26",
        "rates": rates,
        "unknown": unknown or [],
    }, ensure_ascii=False)


def script_analyze(args: dict) -> str:
    """Заготовка analyze_rates: настоящая обработка (analysis.analyze)."""
    from mcp_rates_store import analysis

    try:
        report = analysis.analyze(json.loads(args["payload"]), None)
    except analysis.AnalysisError as exc:
        return json.dumps({"error": str(exc)}, ensure_ascii=False)
    return json.dumps(report, ensure_ascii=False)


def script_save(args: dict) -> str:
    """Заготовка save_report: подтверждение записи без записи в БД."""
    data = json.loads(args["payload"])
    return json.dumps({
        "id": 1, "ts": "2026-11-27 12:00:01",
        "saved": True, "rates": data["rates"],
    }, ensure_ascii=False)


# Демо-сбои для веб-панели: mode -> подпись.
DEMO_FAILURE_MODES: dict[str, str] = {
    "empty_step1": "шаг 1 (fetch_rates) вернул пустой результат",
    "error_step2": "шаг 2 (analyze_rates) вернул ошибку",
    "error_step3": "шаг 3 (save_report) вернул ошибку",
}


def build_scripted_bridge(mode: str) -> ScriptedBridge:
    """Мост с подстроенным сбоем: цепочка остановится на выбранном шаге."""
    if mode == "empty_step1":
        return ScriptedBridge({"fetch_rates": script_fetch({})})
    if mode == "error_step2":
        return ScriptedBridge({
            "fetch_rates": script_fetch({"USD": 81.23, "EUR": 93.45}),
            "analyze_rates": json.dumps(
                {"error": "analyze_rates: получен битый снимок (демо-сбой шага 2)"},
                ensure_ascii=False,
            ),
        })
    if mode == "error_step3":
        return ScriptedBridge({
            "fetch_rates": script_fetch({"USD": 81.23, "EUR": 93.45}),
            "analyze_rates": script_analyze,
            "save_report": json.dumps(
                {"error": "save_report: демо-сбой сохранения (БД недоступна)"},
                ensure_ascii=False,
            ),
        })
    raise ValueError(f"неизвестный демо-режим сбоя: {mode}")


def format_pipeline_result(result: dict) -> str:
    """Человекочитаемый отчёт по шагам: что прошло, что упало и почему."""
    lines = [
        f"Пайплайн: {result['pipeline']} (валюты: {result['currencies'] or 'по умолчанию'})",
    ]
    for step in result["steps"]:
        mark = "ok  " if step["ok"] else "СБОЙ"
        tail = step["summary"] or step["error"] or ""
        lines.append(
            f"  шаг {step['step']} {step['tool']} ({step['role']}) "
            f"{mark} {step['duration_ms']:>5} мс  {tail}"
        )
    if result["status"] == "completed":
        extra = f"; отчёт #{result['report_id']}" if result["report_id"] else ""
        lines.append(f"Итог: цепочка выполнена полностью за {result['duration_ms']} мс{extra}")
    else:
        lines.append(f"Цепочка остановлена: {result['error']}")
        rest = remaining_steps(result["failed_step"])
        if rest:
            lines.append("Шаги после сбоя не вызывались: " + ", ".join(rest))
    return "\n".join(lines)
