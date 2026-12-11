"""Прогон 10 контрольных вопросов через локальный RAG и сравнение с облаком.

Конфигурации (каждая — 10 вопросов, температура 0):

  L1-full-4096   llama3.2, ctx 4096, топ-5 чанков ЦЕЛИКОМ, без схемы
                 — «что отвалилось» в наивном RAG;
  L2-budget-4096 llama3.2, ctx 4096, бюджет 6000 симв., без схемы
                 — чанки урезаны, чтобы влезли;
  L3-bigctx-8192 llama3.2, ctx 8192, топ-4 чанков целиком, без схемы
                 — эталон «если бы контекст был большим» (тот же модель!);
  L4-schema      llama3.2, ctx 4096, сжатие контекста + строгая JSON-схема
                 в промпте + валидация с ретраем — сколько ретраев жрёт 3B;
  L5-schema-native llama3.2, то же + нативный structured output Ollama
                 (схема на уровне грамматики) — финальный локальный RAG;
  L6-schema-8b   llama3.1:8b, как L5 — «та же схема на модели побольше»;
  C1-schema      deepseek-v4-flash (GPUStack), тот же сжатый контекст и схема
                 — облачный бенчмарк для сравнения.

Запуск:
    python eval.py                 # все конфигурации
    python eval.py --quick         # только L4-schema + C1-schema
    python eval.py --configs L1-full-4096,L4-schema
    python eval.py --model llama3.1:8b   # другая локальная модель

Результат дописывается в rag_results.json (полные записи + сводка).
"""
from __future__ import annotations

import argparse
import json
import statistics
import sys
import time
from pathlib import Path

from questions import QUESTIONS, score_answer
from rag import llm, pipeline

ROOT = Path(__file__).resolve().parent
RESULTS_PATH = ROOT / "rag_results.json"

LOCAL_MODEL_DEFAULT = "llama3.2:latest"

CONFIGS: dict[str, dict] = {
    "L1-full-4096": dict(provider="local", num_ctx=4096, topk=5,
                         strategy="full", with_schema=False, max_retries=0),
    "L2-budget-4096": dict(provider="local", num_ctx=4096, topk=5,
                           strategy="budget", with_schema=False, max_retries=0),
    "L3-bigctx-8192": dict(provider="local", num_ctx=8192, topk=4,
                           strategy="full", with_schema=False, max_retries=0),
    "L4-schema": dict(provider="local", num_ctx=4096, topk=5,
                      strategy="compress", with_schema=True, max_retries=2),
    "L5-schema-native": dict(provider="local", num_ctx=4096, topk=5,
                             strategy="compress", with_schema=True, max_retries=2,
                             native_format=True),
    "L6-schema-8b": dict(provider="local", model="llama3.1:8b", num_ctx=4096,
                         topk=5, strategy="compress", with_schema=True,
                         max_retries=2, native_format=True),
    "C1-schema": dict(provider="cloud", num_ctx=None, topk=5,
                      strategy="compress", with_schema=True, max_retries=2),
}

QUICK = ["L5-schema-native", "C1-schema"]

CONFIG_LABELS = {
    "L1-full-4096": "наивно: чанки целиком, ctx 4096 (Ollama режет промпт)",
    "L2-budget-4096": "бюджет 6000 симв., без схемы",
    "L3-bigctx-8192": "чанки целиком в ctx 8192 (всё влезает)",
    "L4-schema": "сжатие + схема в промпте + ретраи",
    "L5-schema-native": "сжатие + схема грамматикой Ollama + ретраи",
    "L6-schema-8b": "как L5, но llama3.1:8b",
    "C1-schema": "облако deepseek-v4-flash, тот же пайплайн",
}


# ------------------------------------------------------------------ scoring

def quote_stats(raw: str, context_text: str) -> dict:
    """Для наивного режима: сколько цитат в ответе и сколько из них реально
    есть в контексте (доля сочинённых)."""
    import re
    from rag.schema import _norm
    quotes = re.findall(r"«([^»]{15,})»|\"([^\"]{15,})\"", raw or "")
    quotes = [a or b for a, b in quotes]
    norm_ctx = _norm(context_text)
    verified = sum(1 for q in quotes if _norm(q) in norm_ctx)
    return {"quotes": len(quotes), "verified": verified,
            "fabricated": len(quotes) - verified}


def score_row(q: dict, res: dict) -> dict:
    """Дособрать запись результата: вердикты по вопросам задания."""
    if res["with_schema"]:
        a = res.get("answer") or {}
        answer_text = a.get("answer", "")
        refused = res["ok"] and a.get("enough_context") is False
        format_ok = res["ok"]  # схема+валидация пройдены = формат выдержан
        quote_info = {"quotes": len(a.get("sources", [])),
                      "verified": len(a.get("sources", [])),
                      "fabricated": 0}
        if res["ok"]:
            # перепроверка цитат независимо от валидатора (та же fuzzy-логика)
            from rag.schema import _norm, _quote_in_text
            ctx_norm = _norm(res["context"]["text"])
            src = a.get("sources", [])
            ok_quotes = sum(1 for s in src
                            if _quote_in_text(_norm(s.get("quote", "")), ctx_norm))
            quote_info = {"quotes": len(src), "verified": ok_quotes,
                          "fabricated": len(src) - ok_quotes}
            format_ok = quote_info["fabricated"] == 0
    else:
        answer_text = res.get("raw_final", "") or ""
        fmt = res.get("format") or {}
        refused = bool(fmt.get("refused"))
        if q["type"] == "trap":
            format_ok = refused
        else:
            format_ok = bool(fmt.get("has_source")) and bool(fmt.get("has_quote"))
        quote_info = quote_stats(answer_text, res["context"]["text"])

    sc = score_answer(q, answer_text, refused)
    return {
        **{k: res[k] for k in ("question", "provider", "model", "num_ctx",
                               "strategy", "with_schema")},
        "q_id": q["id"], "q_type": q["type"], "topic": q["topic"],
        "note": q["note"],
        "answer_text": answer_text[:600],
        "raw": (res.get("raw_final") or "")[:1500],
        "correct": sc["correct"],
        "refused": sc["refused"],
        "missed": sc["missed"],
        "hallucinated": (q["type"] == "trap" and not refused),
        "format_ok": format_ok,
        "quote_info": quote_info,
        "retries": res["retries"],
        "n_attempts": len(res["attempts"]),
        "validation_errors": [e for at in res["attempts"] for e in at["errors"]],
        "truncated": res["truncated"],
        "ctx_strategy": res["strategy"],
        "ctx_chars": res["context"]["chars_after"],
        "ctx_est_tokens": res["context"]["est_tokens"],
        "ctx_dropped": res["context"]["dropped"],
        "ctx_truncated_chunks": res["context"]["truncated"],
        "prompt_tokens": max((at["gen"]["prompt_tokens"] for at in res["attempts"]),
                             default=0),
        "gen_tokens": sum(at["gen"]["gen_tokens"] for at in res["attempts"]),
        "gen_wall_s": res["gen_wall_s"],
        "wall_s": res["wall_s"],
        "gen_tps": (res["attempts"][-1]["gen"]["gen_tps"] if res["attempts"] else 0),
        "retrieval_ms": res["retrieval"]["ms"],
        "chunks": [c["chunk_id"] + " " + c["title"] for c in res["retrieval"]["chunks"]],
        "sources": (res["answer"] or {}).get("sources", []) if res["with_schema"] else [],
    }


# ------------------------------------------------------------------- output

def load_rows() -> list[dict]:
    if RESULTS_PATH.is_file():
        try:
            data = json.loads(RESULTS_PATH.read_text(encoding="utf-8"))
            return data.get("rows", [])
        except (json.JSONDecodeError, ValueError):
            return []
    return []


def save_rows(rows: list[dict]) -> None:
    RESULTS_PATH.write_text(
        json.dumps({"saved_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "rows": rows}, ensure_ascii=False, indent=1),
        encoding="utf-8")


def config_summary(rows: list[dict], name: str) -> dict:
    rs = [r for r in rows if r.get("config") == name]
    if not rs:
        return {}
    factual = [r for r in rs if r["q_type"] == "factual"]
    traps = [r for r in rs if r["q_type"] == "trap"]
    walls = [r["wall_s"] for r in rs]
    prompts = [r["prompt_tokens"] for r in rs]
    return {
        "config": name,
        "n": len(rs),
        "correct": sum(1 for r in rs if r["correct"]),
        "correct_factual": sum(1 for r in factual if r["correct"]),
        "n_factual": len(factual),
        "traps_refused": sum(1 for r in traps if r["refused"]),
        "n_traps": len(traps),
        "hallucinated": sum(1 for r in traps if r["hallucinated"]),
        "format_ok": sum(1 for r in rs if r["format_ok"]),
        "retries": sum(r["retries"] for r in rs),
        "retried_answers": sum(1 for r in rs if r["retries"] > 0),
        "truncated_events": sum(1 for r in rs if r["truncated"]),
        "avg_wall_s": round(statistics.mean(walls), 1) if walls else 0,
        "median_wall_s": round(statistics.median(walls), 1) if walls else 0,
        "avg_prompt_tokens": round(statistics.mean(prompts), 0) if prompts else 0,
        "avg_gen_tps": round(statistics.mean([r["gen_tps"] for r in rs]), 1),
        "quotes_total": sum(r["quote_info"]["quotes"] for r in rs),
        "quotes_fabricated": sum(r["quote_info"]["fabricated"] for r in rs),
    }


def print_summary_table(rows: list[dict], configs: list[str]) -> None:
    print("\n" + "=" * 100)
    print("СВОДКА: локальный RAG vs облачная модель (10 контрольных вопросов)")
    print("=" * 100)
    headers = (["конфигурация", "верных", "факт/7", "ловушки", "сочинил",
                "формат", "ретраи", "обрезок", "ср.время", "ср.промпт", "tok/с"])
    print(f"{headers[0]:<16}{headers[1]:>8}{headers[2]:>8}{headers[3]:>9}{headers[4]:>9}"
          f"{headers[5]:>8}{headers[6]:>7}{headers[7]:>9}{headers[8]:>10}{headers[9]:>11}{headers[10]:>7}")
    print("-" * 100)
    for name in configs:
        s = config_summary(rows, name)
        if not s:
            continue
        print(f"{name:<16}{s['correct']:>6}/10{s['correct_factual']:>5}/7"
              f"{s['traps_refused']:>5}/3{s['hallucinated']:>9}"
              f"{s['format_ok']:>5}/10{s['retries']:>7}"
              f"{s['truncated_events']:>9}"
              f"{s['avg_wall_s']:>8.1f} с{s['avg_prompt_tokens']:>9.0f}"
              f"{s['avg_gen_tps']:>8.1f}")
    print("-" * 100)


def print_lost_analysis(rows: list[dict]) -> None:
    """Сколько правильных ответов потерялось из-за урезанного контекста:
    сравнение L2 (бюджет 4096) против L3 (тот же llama3.2, ctx 8192, чанки целиком)."""
    big = {r["q_id"]: r for r in rows if r.get("config") == "L3-bigctx-8192"}
    bud = {r["q_id"]: r for r in rows if r.get("config") == "L2-budget-4096"}
    fin = {r["q_id"]: r for r in rows if r.get("config") == "L4-schema"}
    print("\nПОТЕРИ ОТ УРЕЗАННОГО КОНТЕКСТА (тот же llama3.2, меняется только контекст)")
    if big and bud:
        lost = [qid for qid in big if big[qid]["correct"] and not bud.get(qid, {}).get("correct")]
        gained = [qid for qid in bud if bud[qid]["correct"] and not big.get(qid, {}).get("correct")]
        print(f"  ctx 8192, чанки целиком  : верных {sum(1 for r in big.values() if r['correct'])}/10")
        print(f"  ctx 4096, бюджет 6000 сим: верных {sum(1 for r in bud.values() if r['correct'])}/10")
        print(f"  потеряно из-за урезания  : {len(lost)} -> вопросы {lost if lost else '—'}")
        if gained:
            print(f"  неожиданно спаслось      : {len(gained)} -> вопросы {gained} "
                  f"(короткий контекст = меньше шума)")
    if fin and big:
        saved = [qid for qid in big if not big[qid]["correct"] and fin.get(qid, {}).get("correct")]
        print(f"  схема+сжатие вернуло     : {len(saved)} -> вопросы {saved if saved else '—'}")


# -------------------------------------------------------------------- main

def run_config(name: str, cfg: dict, local_model: str, rows: list[dict]) -> None:
    model = cfg.get("model", local_model) if cfg["provider"] == "local" else ""
    label = model or llm.CLOUD_MODEL
    print(f"\n=== {name} "
          f"({'локально ' if cfg['provider'] == 'local' else 'облако '}"
          f"{label}, ctx {cfg['num_ctx']}, стратегия '{cfg['strategy']}', "
          f"схема {'вкл' if cfg['with_schema'] else 'выкл'}"
          f"{', native format' if cfg.get('native_format') else ''}) ===")
    for q in QUESTIONS:
        res = pipeline.run_rag(q["q"], provider=cfg["provider"],
                               model=model,
                               num_ctx=cfg["num_ctx"] or 4096,
                               topk=cfg["topk"], strategy=cfg["strategy"],
                               with_schema=cfg["with_schema"],
                               native_format=cfg.get("native_format", False),
                               max_retries=cfg["max_retries"])
        row = score_row(q, res)
        row["config"] = name
        row["ts"] = time.strftime("%H:%M:%S")
        rows[:] = [r for r in rows if not (r.get("config") == name and r.get("q_id") == q["id"])]
        rows.append(row)
        save_rows(rows)

        flags = []
        if row["truncated"] and cfg["provider"] == "local":
            flags.append("ОБРЕЗАН")
        if row["hallucinated"]:
            flags.append("СОЧИНИЛ")
        if not row["format_ok"]:
            flags.append("ФОРМАТ!")
        if row["retries"]:
            flags.append(f"ретраи×{row['retries']}")
        verdict = ("верно" if row["correct"]
                   else ("отказ ✓" if row["refused"] and q["type"] == "trap"
                         else "неверно"))
        ans = (row["answer_text"] or "").replace("\n", " ")[:80]
        print(f"  [{q['id']:>2}] {verdict:<9} {row['wall_s']:>6.1f} с  "
              f"промпт {row['prompt_tokens']:>5} tok  {' '.join(flags):<24} {ans}")
    s = config_summary(rows, name)
    print(f"  итог {name}: верных {s['correct']}/10 (факт {s['correct_factual']}/7, "
          f"ловушки {s['traps_refused']}/3, сочинил {s['hallucinated']}), "
          f"формат {s['format_ok']}/10, ретраев {s['retries']}, "
          f"ср. время {s['avg_wall_s']} с")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--configs", default="",
                    help="запятая-список конфигураций (по умолчанию все)")
    ap.add_argument("--quick", action="store_true",
                    help="только финальный локальный (L4-schema) и облачный (C1-schema)")
    ap.add_argument("--model", default=LOCAL_MODEL_DEFAULT,
                    help=f"локальная модель (по умолчанию {LOCAL_MODEL_DEFAULT})")
    args = ap.parse_args()

    names = ([n.strip() for n in args.configs.split(",") if n.strip()]
             if args.configs else list(CONFIGS))
    if args.quick:
        names = QUICK
    bad = [n for n in names if n not in CONFIGS]
    if bad:
        sys.exit(f"неизвестные конфигурации: {bad}; доступно: {', '.join(CONFIGS)}")

    # окружение: ollama подъём + прогрев нужных моделей и контекстов
    local_cfgs = [CONFIGS[n] for n in names if CONFIGS[n]["provider"] == "local"]
    if local_cfgs:
        if not llm.ensure_ollama():
            sys.exit("Ollama недоступна: запустите ollama serve или установите Ollama")
        warmups = sorted({(c.get("model", args.model), c["num_ctx"])
                          for c in local_cfgs if c["num_ctx"]})
        print("Прогрев: " + ", ".join(f"{m} (ctx {c})" for m, c in warmups) + "…")
        for m, c in warmups:
            ok = llm.warm(m, num_ctx=c)
            print(f"  {m} num_ctx={c}: {'ok' if ok else 'НЕ удалось загрузить'}")
        installed = llm.installed_models()
        missing = [m for m in {w[0] for w in warmups} if installed and m not in installed]
        if missing:
            sys.exit(f"модели не установлены: {', '.join(missing)}; есть: {', '.join(installed)}")
    else:
        print("Локальные конфигурации не запрошены — Ollama не нужна")

    cloud_needed = [n for n in names if CONFIGS[n]["provider"] == "cloud"]
    if cloud_needed and not llm.cloud_available():
        sys.exit("Для облачной конфигурации нужен GPUSTACK_API_KEY в .env")

    rows = load_rows()
    for name in names:
        run_config(name, CONFIGS[name], args.model, rows)

    print_summary_table(rows, names)
    print_lost_analysis(rows)
    print(f"\nПолные записи: {RESULTS_PATH.name}")


if __name__ == "__main__":
    main()
