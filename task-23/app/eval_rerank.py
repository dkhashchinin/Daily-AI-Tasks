"""День 23: сравнение стратегий retrieval на 10 контрольных вопросах.

Прогон на каждом варианте:
  vector  — только векторный поиск (бейзлайн дня 21/22);
  filter  — вектор + порог отсечения по косинусной близости;
  rerank  — вектор-кандидаты + порог + эвристический реранкинг;
  hybrid  — вектор + лексический BM25, сплав RRF;
  rewrite — LLM переформулировка вопроса -> векторный поиск;
  full    — rewrite -> гибрид -> порог + реранкинг (всё вместе).

Каждый вариант считается на обоих индексах дня 21 (structural и fixed).

Метрики (по 10 вопросам):
  hit          — нужный чанк (из ожидаемого документа, с ключевым словом)
                 попал в топ-K выдачи;
  junk         — мусорный чанк в контексте: чанк не из ожидаемого документа
                 И без единого ключевого слова вопроса.

Дополнительно:
  - сравнение переформулировок: исходный вопрос vs переписанный LLM;
  - «тяжёлые» вопросы (HARD_QUESTIONS: имя функции, код ошибки, номер
    версии) — ранг нужного чанка у вектора vs BM25 vs гибрида;
  - вердикт, какая стратегия chunking (fixed/structural) выиграла.

Отчёты: data/reports/rag_v2_<stamp>.json/.md + rag_v2_latest.json/.md.
Запуск: python -m app.eval_rerank   (13 вызовов LLM на переформулировки)
"""
from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path

from . import rerank
from .config import MODEL
from .evalset import EVAL_QUESTIONS, HARD_QUESTIONS

ROOT = Path(__file__).resolve().parents[1]
REPORT_DIR = ROOT / "data" / "reports"
STRATEGIES = ("structural", "fixed")

VARIANTS = [
    ("vector", "только вектор"),
    ("filter", "вектор + порог отсечения"),
    ("rerank", "вектор + реранкинг + порог"),
    ("hybrid", "вектор + BM25 (RRF-гибрид)"),
    ("rewrite", "переформулировка -> вектор"),
    ("full", "rewrite -> гибрид -> реранкинг"),
]


def check_results(item: dict, results: list[dict]) -> dict:
    """Попадание нужного чанка и мусор в топ-K для готовой выдачи."""
    hits, junk = [], 0
    for rank, res in enumerate(results, 1):
        text = res["text"].casefold()
        matched = [kw for kw in item["keywords"] if kw.casefold() in text]
        from_source = Path(res["source"]).name == item["source"]
        if from_source and matched:
            hits.append({"rank": rank, "score": res["score"],
                         "chunk_id": res["chunk_id"]})
        elif not from_source and not matched:
            junk += 1
    return {
        "hit": bool(hits),
        "hit_rank": hits[0]["rank"] if hits else None,
        "hit_score": hits[0]["score"] if hits else None,
        "hit_chunk_id": hits[0]["chunk_id"] if hits else None,
        "junk": junk,
        "retrieved": [
            {"rank": r, "chunk_id": res["chunk_id"], "source": res["source"],
             "section": res["section"], "score": res["score"]}
            for r, res in enumerate(results, 1)
        ],
    }


def run_matrix(model: str | None = None, topk: int = 5) -> dict:
    """10 вопросов x 6 режимов x 2 индекса + переформулировки + hard-вопросы."""
    # 1. Переформулировки: по одному вызову LLM на вопрос, кеш на оба индекса.
    rewrites: dict[str, str] = {}
    for item in EVAL_QUESTIONS:
        rewrites[str(item["id"])] = rerank.rewrite_query(item["question"],
                                                         model=model)

    # 2. Матрица: вопрос x режим x индекс.
    matrix = []
    for item in EVAL_QUESTIONS:
        for mode, _label in VARIANTS:
            for strategy in STRATEGIES:
                result = rerank.retrieve_ex(item["question"], strategy=strategy,
                                            mode=mode, topk=topk, model=model)
                check = check_results(item, result["chunks"])
                matrix.append({
                    "question_id": item["id"],
                    "mode": mode,
                    "strategy": strategy,
                    "hit": check["hit"],
                    "hit_rank": check["hit_rank"],
                    "junk": check["junk"],
                    "hit_chunk_id": check["hit_chunk_id"],
                    "retrieved": check["retrieved"],
                    "dropped_by_threshold":
                        result["diagnostics"].get("dropped_by_threshold", 0),
                })

    # 3. «Тяжёлые» вопросы: вектор vs BM25 vs гибрид (structural + fixed).
    hard = []
    for item in HARD_QUESTIONS:
        row = {
            "id": item["id"],
            "question": item["question"],
            "source": item["source"],
            "expected": item["expected"],
            "ranks": {},
        }
        for strategy in STRATEGIES:
            vec = rerank.retrieve_ex(item["question"], strategy=strategy,
                                     mode="vector", topk=topk)
            hyb = rerank.retrieve_ex(item["question"], strategy=strategy,
                                     mode="hybrid", topk=topk)
            bm25 = rerank.bm25_search(strategy, item["question"], topk=topk)
            row["ranks"][strategy] = {
                "vector": check_results(item, vec["chunks"]),
                "bm25": check_results(item, bm25),
                "hybrid": check_results(item, hyb["chunks"]),
            }
        hard.append(row)
    return {"matrix": matrix, "rewrites": rewrites, "hard": hard, "topk": topk}


def summarize(matrix: list[dict], questions: list[dict], topk: int) -> list[dict]:
    """Агрегаты по (режим, индекс): попадания, мусор, разбор по вопросам."""
    by_q = {q["id"]: q for q in questions}
    variants = []
    for mode, label in VARIANTS:
        row = {"mode": mode, "label": label, "strategies": {}}
        for strategy in STRATEGIES:
            cells = [m for m in matrix
                     if m["mode"] == mode and m["strategy"] == strategy]
            hits = [m for m in cells if m["hit"]]
            junk_total = sum(m["junk"] for m in cells)
            row["strategies"][strategy] = {
                "hits": len(hits),
                "hit_ids": sorted(m["question_id"] for m in hits),
                "hit_ranks": {m["question_id"]: m["hit_rank"] for m in hits},
                "junk_total": junk_total,
                "junk_avg": round(junk_total / len(cells), 2) if cells else 0,
                "dropped_total": sum(m["dropped_by_threshold"] for m in cells),
            }
        variants.append(row)
    return variants


def chunking_verdict(variants: list[dict]) -> dict:
    """Какая стратегия chunking выиграла: больше попаданий, меньше мусора."""
    score = {s: 0 for s in STRATEGIES}
    detail = []
    for v in variants:
        a = v["strategies"]["structural"]["hits"]
        b = v["strategies"]["fixed"]["hits"]
        if a > b:
            score["structural"] += 1
            winner = "structural"
        elif b > a:
            score["fixed"] += 1
            winner = "fixed"
        else:
            ja = v["strategies"]["structural"]["junk_total"]
            jb = v["strategies"]["fixed"]["junk_total"]
            if jb < ja:
                score["fixed"] += 1
                winner = "fixed (меньше мусора при равных попаданиях)"
            elif ja < jb:
                score["structural"] += 1
                winner = "structural (меньше мусора при равных попаданиях)"
            else:
                winner = "ничья"
        detail.append({"mode": v["mode"], "winner": winner,
                       "structural_hits": a, "fixed_hits": b})
    total = {s: sum(v["strategies"][s]["hits"] for v in variants)
             for s in STRATEGIES}
    junk = {s: sum(v["strategies"][s]["junk_total"] for v in variants)
            for s in STRATEGIES}
    best = max(total, key=lambda s: (total[s], -junk[s]))
    return {"wins": score, "total_hits": total, "total_junk": junk,
            "best": best, "per_mode": detail}


def run_eval(model: str | None = None, topk: int = 5) -> dict:
    """Полный прогон дня 23 и сохранение отчёта."""
    data = run_matrix(model=model, topk=topk)
    variants = summarize(data["matrix"], EVAL_QUESTIONS, data["topk"])
    chunking = chunking_verdict(variants)
    report = {
        "built_at": datetime.now().isoformat(timespec="seconds"),
        "model": model or MODEL,
        "topk": data["topk"],
        "threshold": rerank.SIM_THRESHOLD,
        "candidate_k": rerank.CANDIDATE_K,
        "questions": [
            {"id": q["id"], "question": q["question"], "expected": q["expected"],
             "source": q["source"], "keywords": q["keywords"]}
            for q in EVAL_QUESTIONS
        ],
        "rewrites": data["rewrites"],
        "variants": variants,
        "chunking": chunking,
        "hard": data["hard"],
        "matrix": data["matrix"],
    }
    save_report(report)
    return report


def save_report(report: dict) -> None:
    """Сохранить отчёт: с меткой времени + «последний» (для веб-панели)."""
    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    stamp = report["built_at"].replace(":", "").replace("-", "")
    for suffix, text in (
        (".json", json.dumps(report, ensure_ascii=False, indent=2)),
        (".md", format_markdown(report)),
    ):
        (REPORT_DIR / f"rag_v2_{stamp}{suffix}").write_text(text, encoding="utf-8")
        (REPORT_DIR / f"rag_v2_latest{suffix}").write_text(text, encoding="utf-8")


def load_latest_report() -> dict | None:
    path = REPORT_DIR / "rag_v2_latest.json"
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def format_markdown(report: dict) -> str:
    """Отчёт дня 23 в Markdown: сводная таблица, chunking, rewrite, hard."""
    lines = [
        f"# Сравнение retrieval-стратегий · {report['built_at']}",
        "",
        f"- Модель: `{report['model']}` · top-k: {report['topk']} · "
        f"порог близости: {report['threshold']} · кандидатов: {report['candidate_k']}",
        "- Мусорный чанк = чанк не из ожидаемого документа И без ключевых слов вопроса.",
        "",
        "## Сводная таблица (10 контрольных вопросов, оба индекса дня 21)",
        "",
        "| Режим | Индекс | Нужный чанк найден | Мусорных чанков | Мусор/вопрос | Отсёк порог |",
        "|---|---|---|---|---|---|",
    ]
    for v in report["variants"]:
        for s in STRATEGIES:
            st = v["strategies"][s]
            lines.append(
                f"| {v['label']} | {s} | **{st['hits']}/10** | "
                f"{st['junk_total']} | {st['junk_avg']} | {st['dropped_total']} |"
            )
    ch = report["chunking"]
    lines += [
        "",
        "## Какая стратегия chunking выиграла",
        "",
        f"- Попадания по всем режимам: **structural {ch['total_hits']['structural']}/{len(report['variants']) * 10}** · "
        f"**fixed {ch['total_hits']['fixed']}/{len(report['variants']) * 10}**",
        f"- Мусор по всем режимам: structural {ch['total_junk']['structural']} · fixed {ch['total_junk']['fixed']}",
        f"- Победитель режимов: " + ", ".join(
            f"{d['mode']} → {d['winner']} ({d['structural_hits']}:{d['fixed_hits']})"
            for d in ch["per_mode"]),
        f"- **Итог: выиграл `{ch['best']}`**",
        "",
        "## Переформулировка запроса (исходный вопрос vs поисковый запрос LLM)",
        "",
        "| Q | Исходный вопрос | Переписанный запрос |",
        "|---|---|---|",
    ]
    for q in report["questions"]:
        lines.append(f"| Q{q['id']} | {q['question']} | {report['rewrites'][str(q['id'])]} |")
    lines += [
        "",
        "## Вопросы на точное совпадение (вектор промахивается)",
        "",
        "Ранг нужного чанка в выдаче: вектор vs BM25 vs гибрид (RRF).",
        "",
        "| Q | Вопрос | Индекс | вектор | BM25 | гибрид |",
        "|---|---|---|---|---|---|",
    ]
    for h in report["hard"]:
        for s in STRATEGIES:
            ranks = h["ranks"][s]

            def fmt(check: dict) -> str:
                if check["hit"]:
                    return f"✓ rank {check['hit_rank']}"
                return "✗ мимо"

            lines.append(
                f"| Q{h['id']} | {h['question']} | {s} | "
                f"{fmt(ranks['vector'])} | {fmt(ranks['bm25'])} | "
                f"{fmt(ranks['hybrid'])} |"
            )
    lines += [
        "",
        "Гибрид на structural иногда уступает чистому BM25: в маленьком индексе "
        "(17 чанков) векторный top-20 накрывает почти весь индекс, и RRF "
        "поднимает чанки, найденные обоими способами; точный идентификатор "
        "спасает чистый лексический поиск и режим full (реранкинг с BM25-фичей).",
        "",
        "## Попадания по вопросам (mode × question)",
        "",
        "| Q | " + " | ".join(v["label"] for v in report["variants"]) + " |",
        "|---|" + "---|" * len(report["variants"]),
    ]
    hit_ids = {v["mode"]: {s: set(v["strategies"][s]["hit_ids"])
                           for s in STRATEGIES} for v in report["variants"]}
    for q in report["questions"]:
        cells = []
        for mode, _ in VARIANTS:
            a = "✓" if q["id"] in hit_ids[mode]["structural"] else "✗"
            b = "✓" if q["id"] in hit_ids[mode]["fixed"] else "✗"
            cells.append(f"{a}/{b}")
        lines.append(f"| Q{q['id']} | " + " | ".join(cells) + " |")
    lines += ["",
              "*В каждой ячейке: structural/fixed.*", ""]
    return "\n".join(lines)


def main() -> None:
    print(f"Прогон {len(EVAL_QUESTIONS)} вопросов x {len(VARIANTS)} режимов x "
          f"{len(STRATEGIES)} индекса (модель {MODEL})…")
    report = run_eval()
    print()
    print(f"{'Режим':<34}{'structural':<26}{'fixed':<26}")
    for v in report["variants"]:
        cells = []
        for s in STRATEGIES:
            st = v["strategies"][s]
            cells.append(f"{st['hits']}/10 hit · мусор {st['junk_total']}")
        print(f"{v['label']:<34}{cells[0]:<26}{cells[1]:<26}")
    print()
    print(f"Chunking: {report['chunking']['best']} "
          f"(structural {report['chunking']['total_hits']['structural']} vs "
          f"fixed {report['chunking']['total_hits']['fixed']} попаданий)")
    print(f"Отчёт: {REPORT_DIR / 'rag_v2_latest.md'}")


if __name__ == "__main__":
    main()
