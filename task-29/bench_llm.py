# -*- coding: utf-8 -*-
"""Бенчмарк оптимизации локальной LLM (task-29): квантование, размер модели,
контекст, промпт-шаблон — на 10 контрольных вопросах.

Меряем для каждого варианта:
  correct   — сколько ответов верных (факты — по эталонным ключевым словам);
  ram       — память модели в RAM (рабочий набор процесса Ollama) и VRAM;
  gen_tps   — токенов в секунду на генерации;
  ttft_s    — время до первого токена (стрим, от отправки запроса);
  wall_s    — время на вопрос целиком (retrieval + контекст + все попытки).

Формат конфигурации: (метка, модель, num_ctx, промпт-шаблон).
  метка  3b-q4   = llama3.2:latest (3.2B, Q4_K_M)
  метка  3b-q8   = llama3.2:3b-instruct-q8_0
  метка  1b-q4   = llama3.2:1b-instruct-q4_K_M (1.2B, Q4_K_M)
  метка  8b-q4   = llama3.1:8b (8B, Q4_K_M)
Промпт-шаблоны: strict | fewshot | concise (см. rag/schema.py).

Запуск: python bench_llm.py [--configs A,B]  (по умолчанию все)
Результат: bench_results.json (полные записи + сводка).
"""
from __future__ import annotations

import argparse
import ctypes
import json
import statistics
import subprocess
import sys
import time
from ctypes import wintypes
from pathlib import Path

from questions import QUESTIONS, score_answer
from rag import llm, pipeline, schema

ROOT = Path(__file__).resolve().parent
RESULT_PATH = ROOT / "bench_results.json"

OLLAMA_EXE = r"C:\Users\Factory-1\AppData\Local\Programs\Ollama\ollama.exe"

# (метка, модель, num_ctx, template, пояснение)
CONFIGS: list[tuple[str, str, int, str, str]] = [
    ("3b-q4-4096-strict", "llama3.2:latest", 4096, "strict",
     "3.2B Q4_K_M, ctx 4096, шаблон strict — БАЗОВЫЙ (L5 из task-28)"),
    ("3b-q8-4096-strict", "llama3.2:3b-instruct-q8_0", 4096, "strict",
     "3.2B Q8_0, ctx 4096, strict — то же, но без грубого квантования"),
    ("1b-q4-4096-strict", "llama3.2:1b-instruct-q4_K_M", 4096, "strict",
     "1.2B Q4_K_M, ctx 4096, strict — МЕНЬШАЯ модель в том же квантовании"),
    ("3b-q4-8192-strict", "llama3.2:latest", 8192, "strict",
     "3.2B Q4_K_M, ctx 8192, strict — больше контекстное окно"),
    ("3b-q4-4096-fewshot", "llama3.2:latest", 4096, "fewshot",
     "3.2B Q4_K_M, ctx 4096, шаблон fewshot — примеры с настоящими типами"),
    ("3b-q4-4096-concise", "llama3.2:latest", 4096, "concise",
     "3.2B Q4_K_M, ctx 4096, шаблон concise — сухая короткая инструкция"),
    ("8b-q4-4096-strict", "llama3.1:8b", 4096, "strict",
     "8B Q4_K_M, ctx 4096, strict — БОЛЬШАЯ модель (справочник по памяти)"),
]


# ---------------------------------------------------------------- память/GPU

class MEMORYSTATUSEX(ctypes.Structure):
    _fields_ = [
        ("dwLength", wintypes.DWORD),
        ("dwMemoryLoad", wintypes.DWORD),
        ("ullTotalPhys", ctypes.c_ulonglong),
        ("ullAvailPhys", ctypes.c_ulonglong),
        ("ullTotalPageFile", ctypes.c_ulonglong),
        ("ullAvailPageFile", ctypes.c_ulonglong),
        ("ullTotalVirtual", ctypes.c_ulonglong),
        ("ullAvailVirtual", ctypes.c_ulonglong),
        ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
    ]


def system_mem() -> dict:
    ms = MEMORYSTATUSEX()
    ms.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
    ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(ms))
    gb = 1024 ** 3
    return {"total_gb": round(ms.ullTotalPhys / gb, 2),
            "avail_gb": round(ms.ullAvailPhys / gb, 2)}


def ollama_process_ws_mb() -> float:
    """Рабочий набор процесса ollama (единый: сервер + загруженные модели)."""
    try:
        out = subprocess.run(
            ["powershell", "-NoProfile", "-Command",
             "(Get-Process ollama -ErrorAction SilentlyContinue | "
             "Measure-Object WorkingSet64 -Sum).Sum"],
            capture_output=True, text=True, timeout=15).stdout.strip()
        return round(float(out) / (1024 ** 2), 1)
    except Exception:  # noqa: BLE001
        return 0.0


def gpu_mem() -> dict:
    """Использование VRAM через nvidia-smi: used/total в МБ."""
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=memory.used,memory.total",
                              "--format=csv,noheader,nounits"],
                             capture_output=True, text=True, timeout=15).stdout.strip()
        used, total = (int(x) for x in out.split(",")[:2])
        return {"used_mb": used, "total_mb": total}
    except Exception:  # noqa: BLE001
        return {"used_mb": 0, "total_mb": 0}


def unload_all() -> None:
    """Выгрузить все загруженные модели (keep_alive=0)."""
    try:
        ps = llm._http_json("/api/ps")
    except Exception:  # noqa: BLE001
        return
    for m in ps.get("models", []):
        try:
            llm._http_json("/api/generate",
                           {"model": m.get("model", m.get("name")),
                            "prompt": "", "stream": False, "keep_alive": 0},
                           timeout=30)
        except Exception:  # noqa: BLE001
            pass
    time.sleep(2.0)


def measure_footprint(model: str, num_ctx: int) -> dict:
    """Нагрузка на память при одиночном запуске модели.

    На этой машине модель держится в VRAM (лимит 3 ГБ), а сверх неё — в RAM
    через mmap. Меряем честно и воспроизводимо:
      weights_gb — размер весов на диске (что обязано быть в памяти полностью);
      vram_mb    — прирост занятой VRAM по nvidia-smi (узкое место здесь);
      ram_mb     — прирост занятой системной RAM (avail до/после загрузки);
      ws_mb      — рабочий набор процесса Ollama (справочно, нерепрезентативен).
    """
    unload_all()
    base_os = system_mem()
    base_ws = ollama_process_ws_mb()
    base_gpu = gpu_mem()
    llm.warm(model, num_ctx=num_ctx)
    time.sleep(1.5)
    ws = ollama_process_ws_mb()
    gpu = gpu_mem()
    os_after = system_mem()
    return {
        "weights_gb": round(llm_installed_size(model), 2),
        "vram_mb": max(0, gpu["used_mb"] - base_gpu["used_mb"]),
        "vram_used_mb": gpu["used_mb"],
        "vram_total_mb": gpu["total_mb"],
        "ram_mb": max(0, round((base_os["avail_gb"] - os_after["avail_gb"]) * 1024, 0)),
        "avail_ram_gb": os_after["avail_gb"],
        "ws_mb": ws,
        "ws_delta_mb": round(ws - base_ws, 1),
    }


def llm_installed_size(model: str) -> float:
    try:
        tags = llm._http_json("/api/tags")
        for m in tags.get("models", []):
            if m.get("name") == model:
                return m.get("size", 0) / (1024 ** 3)
    except Exception:  # noqa: BLE001
        pass
    return 0.0


# ------------------------------------------------------------------ прогон

def score_row(q: dict, res: dict) -> dict:
    if res["with_schema"]:
        a = res.get("answer") or {}
        answer_text = a.get("answer", "")
        refused = res["ok"] and a.get("enough_context") is False
    else:
        answer_text = res.get("raw_final", "") or ""
        refused = bool((res.get("format") or {}).get("refused"))
    sc = score_answer(q, answer_text, refused)
    att = res["attempts"]
    return {
        "q_id": q["id"], "q_type": q["type"], "topic": q["topic"],
        "answer_text": answer_text[:600],
        "correct": sc["correct"], "refused": sc["refused"],
        "missed": sc["missed"],
        "hallucinated": (q["type"] == "trap" and not refused),
        "retries": res["retries"], "n_attempts": len(att),
        "truncated": res["truncated"],
        "prompt_tokens": max((a["gen"]["prompt_tokens"] for a in att), default=0),
        "gen_tokens": sum(a["gen"]["gen_tokens"] for a in att),
        "ttft_s": (att[0]["gen"]["ttft_s"] if att else 0.0),
        "gen_tps": (att[-1]["gen"]["gen_tps"] if att else 0.0),
        "wall_s": res["wall_s"],
        "gen_wall_s": res["gen_wall_s"],
        "ctx_chars": res["context"]["chars_after"],
        "ctx_tokens": res["context"]["est_tokens"],
        "prompt_len": len(res["attempts"][0]["raw"]) if res["attempts"] else 0,
    }


def aggregate(label: str, rows: list[dict], footprint: dict, desc: str) -> dict:
    rs = rows
    factual = [r for r in rs if r["q_type"] == "factual"]
    traps = [r for r in rs if r["q_type"] == "trap"]
    return {
        "config": label, "desc": desc,
        "correct": sum(1 for r in rs if r["correct"]),
        "correct_factual": sum(1 for r in factual if r["correct"]),
        "n_factual": len(factual),
        "traps_refused": sum(1 for r in traps if r["refused"]),
        "n_traps": len(traps),
        "hallucinated": sum(1 for r in traps if r["hallucinated"]),
        "retries": sum(r["retries"] for r in rs),
        "truncated_events": sum(1 for r in rs if r["truncated"]),
        "avg_wall_s": round(statistics.mean([r["wall_s"] for r in rs]), 1),
        "avg_prompt_tokens": round(statistics.mean([r["prompt_tokens"] for r in rs]), 0),
        "avg_gen_tokens": round(statistics.mean([r["gen_tokens"] for r in rs]), 0),
        "avg_gen_tps": round(statistics.mean([r["gen_tps"] for r in rs]), 1),
        "avg_ttft_s": round(statistics.mean([r["ttft_s"] for r in rs]), 2),
        "median_ttft_s": round(statistics.median([r["ttft_s"] for r in rs]), 2),
        "avg_ctx_tokens": round(statistics.mean([r["ctx_tokens"] for r in rs]), 0),
        **footprint,
    }


def run_config(label: str, model: str, num_ctx: int, template: str, desc: str) -> dict:
    print(f"\n=== {label}: {desc} ===")
    # для шаблонов/контекста модель уже, скорее всего, прогрета — прогреем точно
    # чтобы KV-кэш под num_ctx был выделен до замера памяти
    footprint = measure_footprint(model, num_ctx)
    print(f"    footprint: weights {footprint['weights_gb']} GB → "
          f"VRAM {footprint['vram_mb']} MB, RAM {footprint['ram_mb']} MB, "
          f"(процесс ~{footprint['ws_mb']} MB)")
    rows: list[dict] = []
    for q in QUESTIONS:
        res = pipeline.run_rag(q["q"], provider="local", model=model,
                               num_ctx=num_ctx, topk=5, strategy="compress",
                               with_schema=True, native_format=True,
                               max_retries=2, template=template,
                               measure_ttft=True)
        row = score_row(q, res)
        rows.append(row)
        verdict = "верно" if row["correct"] else "неверно"
        ans = (row["answer_text"] or "").replace("\n", " ")[:70]
        print(f"    [{q['id']:>2}] {verdict:<8} "
              f"время {row['wall_s']:>5.1f} с | ttft {row['ttft_s']:>5.2f} с | "
              f"tok/с {row['gen_tps']:>6.1f} | {ans}")
    res_dir = {"config": label, "desc": desc, "model": model, "num_ctx": num_ctx,
               "template": template, "footprint": footprint, "rows": rows,
               "summary": aggregate(label, rows, footprint, desc)}
    return res_dir


def main() -> None:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:  # noqa: BLE001
        pass
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--configs", default="",
                    help="запятая-список меток (по умолчанию все)")
    args = ap.parse_args()

    labels = [c[0] for c in CONFIGS]
    wanted = ([x.strip() for x in args.configs.split(",") if x.strip()]
              if args.configs else labels)
    cfgs = [c for c in CONFIGS if c[0] in wanted]

    if not llm.ensure_ollama():
        raise SystemExit("Ollama недоступна")

    print("Разогрев моделей…")
    for m in sorted({c[1] for c in cfgs}):
        llm.warm(m, num_ctx=4096)
        print(f"  {m}: ok")

    # начинаем с уже сохранённых результатов (накопление между запусками)
    out: dict = {"saved_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                 "summary": [], "configs": [], "rows": [],
                 "machine": {"cpu": 6, "ram_gb": system_mem()["total_gb"]}}
    if RESULT_PATH.is_file():
        try:
            old = json.loads(RESULT_PATH.read_text(encoding="utf-8"))
            out["summary"] = old.get("summary", [])
            out["configs"] = old.get("configs", [])
            out["rows"] = old.get("rows", [])
        except (json.JSONDecodeError, ValueError):
            pass

    seen = {s["config"] for s in out["summary"]}
    for label, model, num_ctx, template, desc in cfgs:
        if label in seen:
            print(f"\n=== {label}: уже есть, пропускаю (для перезапуска удалите bench_results.json) ===")
            continue
        res_dir = run_config(label, model, num_ctx, template, desc)
        # заменить запись этого конфига (если была) и дозаписать
        out["summary"] = [s for s in out["summary"] if s["config"] != label] + [res_dir["summary"]]
        out["configs"] = [c for c in out["configs"] if c["config"] != label] + [res_dir]
        out["rows"] = [r for r in out["rows"] if r["config"] != label] + [
            {**r, "config": label, "model": model,
             "num_ctx": num_ctx, "template": template} for r in res_dir["rows"]]
        RESULT_PATH.write_text(json.dumps(out, ensure_ascii=False, indent=1),
                               encoding="utf-8")

    print_summary(out["summary"])


def print_summary(configs: list[dict]) -> None:
    print("\n" + "=" * 112)
    print("СВОДКА: вариант → верных/10 | память(weights/VRAM/RAM) | tok/с | TTFT | ср.время")
    print("=" * 112)
    print(f"{'вариант':<24}{'верных':>8}{'memo_GB':>9}{'VRAM_MB':>9}{'RAM_MB':>8}"
          f"{'tok/с':>8}{'TTFT_с':>8}{'ср.с':>8}{'рет':>5}")
    print("-" * 112)
    for s in configs:
        if "correct" not in s:
            continue
        print(f"{s['config']:<24}{s['correct']:>5}/10{s['weights_gb']:>9.2f}"
              f"{s['vram_mb']:>9.0f}{s['ram_mb']:>8.0f}{s['avg_gen_tps']:>8.1f}"
              f"{s['avg_ttft_s']:>8.2f}{s['avg_wall_s']:>8.1f}{s['retries']:>5}")
    print("-" * 112)


if __name__ == "__main__":
    main()
