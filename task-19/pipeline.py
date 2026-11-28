"""CLI пайплайна (Задание 19): python pipeline.py [--currencies USD,EUR].

Один прогон цепочки fetch_rates -> analyze_rates -> save_report через
MCP-сервер rates-store с печатью трейса по шагам и проверкой чтением.
Код возврата 0 — цепочка выполнена полностью, 1 — остановлена (причина
в выводе, понятно, на каком шаге и почему).

Если в проекте есть .venv, скрипт автоматически перезапускается её питоном —
команда `python pipeline.py` работает независимо от того, какой python
лежит на PATH. Подробности — в app/pipeline.py.
"""
import argparse
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def _rerun_with_venv() -> None:
    """Перезапуск через venv-интерпретатор, если текущий — не он."""
    venv_python = ROOT / ".venv" / "Scripts" / "python.exe"
    if not venv_python.exists():
        return
    try:
        same = Path(sys.executable).resolve() == venv_python.resolve()
    except OSError:
        return
    if not same:
        os.execv(str(venv_python), [str(venv_python), "pipeline.py", *sys.argv[1:]])


def main(argv: list[str] | None = None) -> None:
    if os.name == "nt":
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    parser = argparse.ArgumentParser(
        description="Пайплайн из MCP-инструментов: fetch_rates -> analyze_rates -> save_report"
    )
    parser.add_argument(
        "--currencies", default="",
        help="валюты ЦБ через запятую, до 8 (по умолчанию USD, EUR, CNY, GBP)",
    )
    parser.add_argument(
        "--no-verify", action="store_true",
        help="не делать контрольный шаг чтения read_reports после сохранения",
    )
    args = parser.parse_args(argv)

    from app.mcp_bridge import McpBridge, _server_command
    from app.pipeline import format_pipeline_result, run_pipeline

    bridge = McpBridge(_server_command("mcp_rates_store"))
    try:
        result = run_pipeline(
            bridge, currencies=args.currencies, verify=not args.no_verify
        )
    finally:
        bridge.close()
    print(format_pipeline_result(result))
    raise SystemExit(0 if result["status"] == "completed" else 1)


if __name__ == "__main__":
    _rerun_with_venv()
    main()
