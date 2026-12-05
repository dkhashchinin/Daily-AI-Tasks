"""Прогон 10 контрольных вопросов и разбор ошибок RAG.

Для каждого вопроса из app/evalset.py:
  1. поиск: попал ли «нужный чанк» (чанк из ожидаемого документа, содержащий
     ключевое слово) в top-k выдачи;
  2. генерация: ответ модели без RAG и с RAG;
  3. судья (та же LLM): верно / частично / неверно для обоих ответов —
     сверяет ответ с зафиксированным ожиданием;
  4. класс ошибки при неверном ответе с RAG:
       «промах поиска»   — нужный чанк вообще не попал в выдачу;
       «промах генерации» — чанк в контексте был, но модель ответила неверно.

Отчёты сохраняются в data/reports/:
  rag_eval_<timestamp>.json / .md   — прогон с меткой времени;
  rag_eval_latest.json    / .md     — последний прогон (его читает веб-панель).

Запуск:  python -m app.eval_rag
"""
from __future__ import annotations

import json
import re
from datetime import datetime
from pathlib import Path

from . import rag
from .config import MODEL
from .evalset import EVAL_QUESTIONS

ROOT = Path(__file__).resolve().parents[1]
REPORT_DIR = ROOT / "data" / "reports"

JUDGE_SYSTEM_PROMPT = (
    "Ты — строгий судья системы «вопрос-ответ». Тебе даны: вопрос, ожидание "
    "(что должно быть в правильном ответе) и два ответа модели — без RAG и с RAG.\n"
    "Оцени каждый ответ отдельно: содержит ли он информацию из ожидания.\n"
    "Шкала: «верно» — ожидание раскрыто полностью и без фактических ошибок; "
    "«частично» — по сути, но неполно или с неточностями; «неверно» — ответа "
    "по сути нет, ожиданию противоречит или содержит выдуманные факты.\n"
    "Ответь только JSON без markdown:\n"
    '{"without_rag": {"verdict": "верно|частично|неверно", "reason": "..."}, '
    '"with_rag": {"verdict": "верно|частично|неверно", "reason": "..."}}'
)

_JSON_RE = re.compile(r"\{.*\}", re.S)
VALID_VERDICTS = {"верно", "частично", "неверно"}


def judge_answers(question: str, expected: str, plain_answer: str,
                  rag_answer: str, *, model: str | None = None) -> dict:
    """Один вызов LLM-судьи на оба ответа (экономит половину запросов)."""
    user_content = (
        f"Вопрос: {question}\n\n"
        f"Ожидание: {expected}\n\n"
        f"Ответ БЕЗ RAG: {plain_answer or '(пустой)'}\n\n"
        f"Ответ С RAG: {rag_answer or '(пустой)'}"
    )
    try:
        from .llm import chat

        response = chat(
            [
                {"role": "system", "content": JUDGE_SYSTEM_PROMPT},
                {"role": "user", "content": user_content},
            ],
            model=model or MODEL,
            temperature=0.0,
        )
        raw = (response.choices[0].message.content or "").strip()
        match = _JSON_RE.search(raw)
        data = json.loads(match.group(0)) if match else {}
    except Exception as exc:  # судья не должен ронять весь прогон
        data = {"error": str(exc)}
    result = {}
    for key in ("without_rag", "with_rag"):
        part = data.get(key) if isinstance(data, dict) else None
        verdict = str(part.get("verdict", "")).strip().lower() if isinstance(part, dict) else ""
        if verdict not in VALID_VERDICTS:
            verdict = "неверно"
        result[key] = {
            "verdict": verdict,
            "reason": str(part.get("reason", ""))[:500] if isinstance(part, dict) else
                      (f"судья не ответил: {data.get('error')}" if isinstance(data, dict) else "судья не ответил"),
        }
    return result


def check_retrieval(item: dict, *, strategy: str, topk: int) -> dict:
    """Проверка поиска: попал ли нужный чанк в top-k выдачи.

    Нужный чанк = чанк из ожидаемого документа, в тексте которого есть хотя бы
    одно ключевое слово из контрольного вопроса.
    """
    results = rag.retrieve(item["question"], strategy=strategy, topk=topk)
    hits = []
    for rank, res in enumerate(results, 1):
        text = res["text"].casefold()
        matched = [kw for kw in item["keywords"] if kw.casefold() in text]
        # В индексе source — путь (data/uploads/облиги.txt), в evalset — имя файла.
        if Path(res["source"]).name == item["source"] and matched:
            hits.append({
                "rank": rank,
                "score": res["score"],
                "chunk_id": res["chunk_id"],
                "matched_keywords": matched,
            })
    return {
        "hit": bool(hits),
        "hit_rank": hits[0]["rank"] if hits else None,
        "hit_score": hits[0]["score"] if hits else None,
        "hit_chunk_id": hits[0]["chunk_id"] if hits else None,
        "retrieved": [
            {"rank": r, "chunk_id": res["chunk_id"], "source": res["source"],
             "section": res["section"], "score": res["score"]}
            for r, res in enumerate(results, 1)
        ],
    }


def classify_error(hit: bool, rag_verdict: str) -> str:
    """ок / промах поиска / промах генерации."""
    if rag_verdict == "верно":
        return "ок"
    return "промах поиска" if not hit else "промах генерации"


def run_eval(*, strategy: str = rag.RAG_STRATEGY, topk: int = rag.RAG_TOPK,
             model: str | None = None) -> dict:
    """Полный прогон: 10 вопросов x (поиск + ответ без RAG + ответ с RAG + судья)."""
    items = []
    for item in EVAL_QUESTIONS:
        retr = check_retrieval(item, strategy=strategy, topk=topk)
        plain_answer = rag.answer_plain(item["question"], model=model)
        rag_result = rag.answer_rag(item["question"], strategy=strategy,
                                    topk=topk, model=model)
        verdicts = judge_answers(item["question"], item["expected"],
                                 plain_answer, rag_result["answer"], model=model)
        plain_verdict = verdicts["without_rag"]["verdict"]
        rag_verdict = verdicts["with_rag"]["verdict"]
        items.append({
            "id": item["id"],
            "question": item["question"],
            "expected": item["expected"],
            "source": item["source"],
            "retrieval": {
                "hit": retr["hit"],
                "hit_rank": retr["hit_rank"],
                "hit_score": retr["hit_score"],
                "hit_chunk_id": retr["hit_chunk_id"],
                "retrieved": retr["retrieved"],
            },
            "plain_answer": plain_answer,
            "plain_verdict": plain_verdict,
            "plain_reason": verdicts["without_rag"]["reason"],
            "rag_answer": rag_result["answer"],
            "rag_verdict": rag_verdict,
            "rag_reason": verdicts["with_rag"]["reason"],
            "rag_sources": rag_result["sources"],
            "error_class": classify_error(retr["hit"], rag_verdict),
        })

    summary = {
        "questions": len(items),
        "rag_correct": sum(1 for i in items if i["rag_verdict"] == "верно"),
        "rag_partial": sum(1 for i in items if i["rag_verdict"] == "частично"),
        "plain_correct": sum(1 for i in items if i["plain_verdict"] == "верно"),
        "plain_partial": sum(1 for i in items if i["plain_verdict"] == "частично"),
        "retrieval_hits": sum(1 for i in items if i["retrieval"]["hit"]),
        "retrieval_misses": sum(1 for i in items if not i["retrieval"]["hit"]),
        "search_misses": [i["id"] for i in items if i["error_class"] == "промах поиска"],
        "generation_misses": [i["id"] for i in items
                              if i["error_class"] == "промах генерации"],
    }
    report = {
        "built_at": datetime.now().isoformat(timespec="seconds"),
        "model": model or MODEL,
        "strategy": strategy,
        "topk": topk,
        "summary": summary,
        "items": items,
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
        (REPORT_DIR / f"rag_eval_{stamp}{suffix}").write_text(text, encoding="utf-8")
        (REPORT_DIR / f"rag_eval_latest{suffix}").write_text(text, encoding="utf-8")


def load_latest_report() -> dict | None:
    path = REPORT_DIR / "rag_eval_latest.json"
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def format_markdown(report: dict) -> str:
    """Отчёт прогона в Markdown: сводка + детальный разбор по вопросам."""
    s = report["summary"]
    lines = [
        f"# Оценка RAG · {report['built_at']}",
        "",
        f"- Модель: `{report['model']}` · индекс: `{report['strategy']}` · top-k: {report['topk']}",
        "",
        "## Сводка",
        "",
        "| Метрика | Значение |",
        "|---|---|",
        f"| RAG ответил верно | **{s['rag_correct']}/{s['questions']}**"
        f" (частично: {s['rag_partial']}) |",
        f"| Без RAG верно | {s['plain_correct']}/{s['questions']}"
        f" (частично: {s['plain_partial']}) |",
        f"| Нужный чанк найден поиском | {s['retrieval_hits']}/{s['questions']} |",
        f"| Промах поиска (чанка нет в top-k) | {len(s['search_misses'])}"
        f"{' → Q' + ', Q'.join(map(str, s['search_misses'])) if s['search_misses'] else ''} |",
        f"| Промах генерации (чанк найден, ответ неверный) | {len(s['generation_misses'])}"
        f"{' → Q' + ', Q'.join(map(str, s['generation_misses'])) if s['generation_misses'] else ''} |",
        "",
        "## Детали по вопросам",
        "",
    ]
    for item in report["items"]:
        retr = item["retrieval"]
        mark = "✅" if retr["hit"] else "❌"
        lines += [
            f"### Q{item['id']}. {item['question']}",
            "",
            f"- **Ожидание:** {item['expected']}",
            f"- **Документ с ответом:** {item['source']}",
            f"- **Поиск:** {mark} "
            + (f"чанк `{retr['hit_chunk_id']}` (rank {retr['hit_rank']}, score {retr['hit_score']})"
               if retr["hit"] else "нужный чанк НЕ попал в выдачу"),
            f"- **Без RAG:** {item['plain_verdict']} — {item['plain_reason']}",
            f"- **С RAG:** {item['rag_verdict']} — {item['rag_reason']}",
            f"- **Класс ошибки:** {item['error_class']}",
            "",
            "<details><summary>Ответ без RAG</summary>",
            "",
            item["plain_answer"] or "(пустой)",
            "",
            "</details>",
            "",
            "<details><summary>Ответ с RAG</summary>",
            "",
            item["rag_answer"] or "(пустой)",
            "",
            "</details>",
            "",
        ]
    return "\n".join(lines)


def main() -> None:
    print(f"Прогон {len(EVAL_QUESTIONS)} вопросов "
          f"(модель {MODEL}, индекс {rag.RAG_STRATEGY}, top-{rag.RAG_TOPK})…")
    report = run_eval()
    s = report["summary"]
    print()
    print(f"{'ID':<4}{'Поиск':<8}{'Без RAG':<12}{'С RAG':<12}{'Ошибка'}")
    for item in report["items"]:
        print(f"{item['id']:<4}"
              f"{'✓' if item['retrieval']['hit'] else '✗':<8}"
              f"{item['plain_verdict']:<12}{item['rag_verdict']:<12}"
              f"{item['error_class']}")
    print()
    print(f"RAG верно: {s['rag_correct']}/{s['questions']} · "
          f"без RAG верно: {s['plain_correct']}/{s['questions']} · "
          f"чанк найден: {s['retrieval_hits']}/{s['questions']}")
    print(f"Промахи поиска: {s['search_misses'] or 'нет'} · "
          f"промахи генерации: {s['generation_misses'] or 'нет'}")
    print(f"Отчёты: {REPORT_DIR / 'rag_eval_latest.md'}")


if __name__ == "__main__":
    main()
