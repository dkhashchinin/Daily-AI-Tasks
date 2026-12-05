"""День 25: оценка памяти диалога — неполные вопросы и восстановление контекста.

Прогон по DIALOG_CASES (app/evalset.py). Каждый кейс — мини-диалог из двух
реплик: первый вопрос (полный) и follow-up, который опирается на первый
(«А если долг больше этой суммы?», «А по какому из них…»).

Что проверяем на follow-up:
  rewrite_changed  — LLM восстановил полный вопрос из истории (не вернул
                     follow-up как есть);
  raw_hit          — поиск по СЫРОМУ follow-up (как если бы памяти не было):
                     попадание «нужного чанка» в top-k. Ожидаемо промахи —
                     это и есть проблема, которую решает память;
  rewritten_hit    — поиск по ВОССТАНОВЛЕННОМУ вопросу: нужный чанк найден;
  смысл = ожиданию — судья-LLM сверяет итоговый ответ RAG (с историей)
                     с ожиданием для follow-up.

Отчёты сохраняются в data/reports/:
  rag_memory_<stamp>.json/.md  — прогон с меткой времени;
  rag_memory_latest.json/.md   — последний прогон (его читает веб-панель).

Запуск:  python -m app.eval_memory
"""
from __future__ import annotations

import json
import re
from datetime import datetime
from pathlib import Path

from . import memory, rag, rerank
from .config import MODEL
from .evalset import DIALOG_CASES

ROOT = Path(__file__).resolve().parents[1]
REPORT_DIR = ROOT / "data" / "reports"
RAG_MODE = "full"   # улучшенный пайплайн — как в веб-панели
TOPK = rag.RAG_TOPK

JUDGE_FOLLOWUP_SYSTEM_PROMPT = (
    "Ты — строгий судья системы «вопрос-ответ». Тебе даны: диалог из двух "
    "реплик (второй вопрос пользователя неполный и опирается на первый), "
    "ожидание (что должен содержать правильный ответ) и ответ модели.\n"
    "Проверь, отвечает ли модель на ВТОРОЙ вопрос с учётом контекста "
    "диалога:\n"
    "«да» — ответ по делу, содержит суть ожидания, ничего противоречащего;\n"
    "«частично» — ответ в тему, но неполный или с мелкими неточностями;\n"
    "«нет» — ответ не на тот вопрос, противоречит ожиданию или «не знаю» "
    "без причины.\n"
    "Ответь только JSON без markdown:\n"
    '{"verdict": "да|частично|нет", "reason": "..."}'
)

_JSON_RE = re.compile(r"\{.*\}", re.S)
VALID_VERDICTS = {"да", "частично", "нет"}


def _hit(chunks: list[dict], keywords: list[str]) -> tuple[bool, int | None, str | None]:
    """Есть ли в выдаче чанк, содержащий все keywords -> (hit, rank, chunk_id)."""
    for rank, chunk in enumerate(chunks, 1):
        text = chunk["text"].casefold()
        if all(kw.casefold() in text for kw in keywords):
            return True, rank, chunk["chunk_id"]
    return False, None, None


def judge_followup(dialog: str, expected: str, answer: str, *,
                   model: str | None = None) -> dict:
    """Судья-LLM: отвечает ли ответ на follow-up с учётом диалога."""
    user_content = (
        f"Диалог:\n{dialog}\n\n"
        f"Ожидание: {expected}\n\n"
        f"Ответ модели: {answer or '(пустой)'}"
    )
    try:
        from .llm import chat

        response = chat(
            [
                {"role": "system", "content": JUDGE_FOLLOWUP_SYSTEM_PROMPT},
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
    verdict = str(data.get("verdict", "")).strip().lower() if isinstance(data, dict) else ""
    if verdict not in VALID_VERDICTS:
        verdict = "нет"
    reason = str(data.get("reason", ""))[:500] if isinstance(data, dict) else (
        f"судья не ответил: {data.get('error')}" if isinstance(data, dict) else "судья не ответил")
    return {"verdict": verdict, "reason": reason}


def eval_case(case: dict, *, mode: str = RAG_MODE,
              model: str | None = None, progress=None) -> dict:
    """Один диалог: первый вопрос -> follow-up с проверками памяти.

    ``progress`` — колбэк веб-прогона (event dict: step / current / total);
    в CLI остаётся None и шаги не репортятся.
    """
    def _p(step: str) -> None:
        if progress:
            progress({"step": step})

    # Реплика 1: полный вопрос, обычный RAG — из него собирается история.
    _p("ответ на первый вопрос (RAG)")
    first = rag.answer_rag(case["first_question"], mode=mode, model=model)
    history = [
        {"role": "user", "content": case["first_question"]},
        {"role": "assistant", "content": first["answer"]},
    ]
    dialog_text = (
        f"Пользователь: {case['first_question']}\n"
        f"Ассистент: {first['answer'][:600]}\n"
        f"Пользователь: {case['followup']}"
    )

    # Проблема (сырой follow-up в поиск без памяти): попадает ли нужный чанк?
    _p("сырой follow-up в поиск (без памяти)")
    raw_ex = rerank.retrieve_ex(case["followup"], strategy=rag.RAG_STRATEGY,
                                mode=mode, topk=TOPK, model=model)
    raw_hit, raw_rank, _ = _hit(raw_ex["chunks"], case["keywords"])

    # Решение (день 25): восстановить вопрос из истории и ответить с памятью.
    _p("восстановление вопроса из истории (LLM)")
    result = rag.answer_rag(case["followup"], history=history, mode=mode,
                            model=model)
    _p("поиск по восстановленному вопросу")
    rewritten_ex = rerank.retrieve_ex(result["dialog_question"],
                                      strategy=rag.RAG_STRATEGY,
                                      mode=mode, topk=TOPK, model=model)
    rewritten_hit, rewritten_rank, hit_chunk_id = _hit(rewritten_ex["chunks"],
                                                       case["keywords"])

    _p("судья-LLM сверяет ответ с ожиданием")
    judge = judge_followup(dialog_text, case["expected"], result["answer"],
                           model=model)
    return {
        "id": case["id"],
        "first_question": case["first_question"],
        "followup": case["followup"],
        "expected": case["expected"],
        "source": case["source"],
        "rewrite_changed": result["dialog_rewritten_from"] is not None,
        "standalone_question": result["dialog_question"],
        "raw_hit": raw_hit,
        "raw_hit_rank": raw_rank,
        "raw_query_used": raw_ex["query"],
        "rewritten_hit": rewritten_hit,
        "rewritten_hit_rank": rewritten_rank,
        "hit_chunk_id": hit_chunk_id,
        "answer": result["answer"],
        "refused": result["refused"],
        "sources": result["sources"],
        "judge_verdict": judge["verdict"],
        "judge_reason": judge["reason"],
    }


def run_eval(*, mode: str = RAG_MODE, model: str | None = None,
             progress=None) -> dict:
    """Полный прогон диалоговых кейсов, отчёт в data/reports/.

    ``progress`` — колбэк (dict-событие) для веб-прогона: позиция в очереди
    (dialog/total) и текущий шаг; в CLI не используется.
    """
    items = []
    total = len(DIALOG_CASES)
    for i, case in enumerate(DIALOG_CASES, 1):
        def _p(ev: dict, _i=i, _t=total, _case=case) -> None:
            if progress:
                progress({"current": _i, "total": _t,
                          "text": f"Диалог {_i}/{_t}: «{_case['followup']}» — {ev['step']}"})
        items.append(eval_case(case, mode=mode, model=model, progress=_p))
    summary = {
        "dialogs": len(items),
        "rewrite_changed": sum(1 for i in items if i["rewrite_changed"]),
        "raw_hits": sum(1 for i in items if i["raw_hit"]),
        "rewritten_hits": sum(1 for i in items if i["rewritten_hit"]),
        "judge_yes": sum(1 for i in items if i["judge_verdict"] == "да"),
        "judge_partial": sum(1 for i in items if i["judge_verdict"] == "частично"),
        "judge_no": sum(1 for i in items if i["judge_verdict"] == "нет"),
    }
    report = {
        "built_at": datetime.now().isoformat(timespec="seconds"),
        "model": model or MODEL,
        "mode": mode,
        "topk": TOPK,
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
        (REPORT_DIR / f"rag_memory_{stamp}{suffix}").write_text(text, encoding="utf-8")
        (REPORT_DIR / f"rag_memory_latest{suffix}").write_text(text, encoding="utf-8")


def load_latest_report() -> dict | None:
    path = REPORT_DIR / "rag_memory_latest.json"
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def format_markdown(report: dict) -> str:
    """Отчёт в Markdown: сводка + детали по диалогам."""
    s = report["summary"]
    lines = [
        f"# Память диалога · {report['built_at']}",
        "",
        f"- Модель: `{report['model']}` · режим retrieval: `{report['mode']}`"
        f" · top-{report['topk']}",
        "",
        "## Сводка",
        "",
        "| Метрика | Значение |",
        "|---|---|",
        f"| Follow-up-вопросов | **{s['dialogs']}** |",
        f"| Вопрос восстановлен из истории | **{s['rewrite_changed']}/{s['dialogs']}** |",
        f"| Сырой follow-up: нужный чанк найден | {s['raw_hits']}/{s['dialogs']} |",
        f"| Восстановленный: нужный чанк найден | **{s['rewritten_hits']}/{s['dialogs']}** |",
        f"| Судья: смысл = ожиданию | да {s['judge_yes']} · частично "
        f"{s['judge_partial']} · нет {s['judge_no']} |",
        "",
        "## Детали по диалогам",
        "",
    ]
    for item in report["items"]:
        lines += [
            f"### D{item['id']}. «{item['followup']}»",
            "",
            f"- **Реплика 1:** {item['first_question']}",
            f"- **Follow-up:** {item['followup']}",
            f"- **Восстановлено:** "
            f"{'✅ «' + item['standalone_question'] + '»' if item['rewrite_changed'] else '— вопрос не менялся'}",
            f"- **Сырой follow-up:** "
            f"{'✅ rank ' + str(item['raw_hit_rank']) if item['raw_hit'] else '❌ нужный чанк не найден'}",
            f"- **Восстановленный:** "
            f"{'✅ rank ' + str(item['rewritten_hit_rank']) + f' → `{item["hit_chunk_id"]}`' if item['rewritten_hit'] else '❌ нужный чанк не найден'}",
            f"- **Судья:** {item['judge_verdict']} — {item['judge_reason']}",
            "",
            f"> **Ответ:** {item['answer']}",
            "",
        ]
    return "\n".join(lines)


def main() -> None:
    print(f"Прогон {len(DIALOG_CASES)} диалогов "
          f"(модель {MODEL}, режим {RAG_MODE})…")
    report = run_eval()
    s = report["summary"]
    print()
    print(f"{'ID':<5}{'Восстановлен':<14}{'Сырой':<8}{'Восстан.':<10}"
          f"{'Судья':<11}Follow-up")
    for item in report["items"]:
        print(f"D{item['id']:<4}"
              f"{'✓' if item['rewrite_changed'] else '—':<14}"
              f"{'✓' if item['raw_hit'] else '✗':<8}"
              f"{'✓' if item['rewritten_hit'] else '✗':<10}"
              f"{item['judge_verdict']:<11}"
              f"«{item['followup']}»")
    print()
    print(f"Восстановлено из истории: {s['rewrite_changed']}/{s['dialogs']} · "
          f"сырой follow-up: попали {s['raw_hits']}/{s['dialogs']} · "
          f"восстановленный: попали {s['rewritten_hits']}/{s['dialogs']}")
    print(f"Судья: да {s['judge_yes']} · частично {s['judge_partial']} · "
          f"нет {s['judge_no']}")
    print(f"Отчёты: {REPORT_DIR / 'rag_memory_latest.md'}")


if __name__ == "__main__":
    main()
