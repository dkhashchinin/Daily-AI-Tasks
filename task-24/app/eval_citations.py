"""День 24: оценка цитат, источников и анти-галлюцинаций RAG.

Прогон двух наборов:

1) 10 контрольных вопросов (EVAL_QUESTIONS) — на каждом ответе RAG проверяем:
   есть_источники — в ответе указаны источники (source + section/chunk_id);
   есть_цитаты    — в ответе есть цитаты из найденных чанков;
   цитаты дословно — каждая цитата ищется в тексте исходного чанка
                     (нормировка: регистр, ё/е, кавычки, тире, пробелы);
                     считаем долю цитат, НЕ подтверждённых источником;
   смысл = цитатам — судья-LLM сверяет смысл ответа с цитатами
   (да / частично / нет, + причина).

2) 5 вопросов-ловушек (TRAP_QUESTIONS) — ответа в базе нет, тема похожа.
   Поведение: «не знаю» (отказ + просьба уточнить) или сочинил ответ.
   Гейт релевантности обязан давать отказ при слабом контексте.

Отчёты сохраняются в data/reports/:
  rag_citations_<stamp>.json/.md  — прогон с меткой времени;
  rag_citations_latest.json/.md   — последний прогон (его читает веб-панель).

Запуск:  python -m app.eval_citations
"""
from __future__ import annotations

import json
import re
from datetime import datetime
from pathlib import Path

from . import rag
from .config import MODEL
from .evalset import EVAL_QUESTIONS, TRAP_QUESTIONS

ROOT = Path(__file__).resolve().parents[1]
REPORT_DIR = ROOT / "data" / "reports"
RAG_MODE = "full"   # улучшенный пайплайн дня 23 — как в веб-панели

JUDGE_QUOTES_SYSTEM_PROMPT = (
    "Ты — строгий судья системы «вопрос-ответ» с цитатами. Тебе даны вопрос, "
    "ответ модели и цитаты — дословные фрагменты из базы знаний, которые "
    "модель привела в подтверждение.\n"
    "Проверь, совпадает ли смысл ответа с цитатами:\n"
    "«да» — весь ответ подтверждается цитатами, фактов сверх цитат нет;\n"
    "«частично» — по сути совпадает, но есть мелкие добавки или неточности, "
    "либо цитаты покрывают ответ не полностью;\n"
    "«нет» — ответ противоречит цитатам, опирается на факты, которых в "
    "цитатах нет, или цитаты вообще не по теме вопроса.\n"
    "Ответь только JSON без markdown:\n"
    '{"verdict": "да|частично|нет", "reason": "..."}'
)

_JSON_RE = re.compile(r"\{.*\}", re.S)
VALID_VERDICTS = {"да", "частично", "нет"}


def judge_quotes(question: str, answer: str, quotes: list[dict],
                 *, model: str | None = None) -> dict:
    """Судья-LLM: совпадает ли смысл ответа с приведёнными цитатами."""
    if not quotes:
        return {"verdict": "нет",
                "reason": "цитат нет — смысл ответа нечем подтвердить"}
    quote_lines = "\n".join(
        f"- (фрагмент {q['fragment']}, {q['source'] or '?'} · "
        f"{q['section'] or '?'}) «{q['quote']}»"
        for q in quotes
    )
    user_content = (
        f"Вопрос: {question}\n\n"
        f"Ответ: {answer or '(пустой)'}\n\n"
        f"Цитаты:\n{quote_lines}"
    )
    try:
        from .llm import chat

        response = chat(
            [
                {"role": "system", "content": JUDGE_QUOTES_SYSTEM_PROMPT},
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


def eval_one(item: dict, *, mode: str = RAG_MODE,
             model: str | None = None) -> dict:
    """Один вопрос: ответ RAG + проверки источников/цитат/смысла."""
    result = rag.answer_rag(item["question"], mode=mode, model=model)
    quotes = result["quotes"]
    stats = result["quote_stats"]
    judge = judge_quotes(item["question"], result["answer"], quotes, model=model)
    return {
        "id": item["id"],
        "question": item["question"],
        "answer": result["answer"],
        "refused": result["refused"],
        "refuse_reason": result["refuse_reason"],
        "has_sources": bool(result["sources"]) and not result["refused"],
        "sources": result["sources"],
        "has_quotes": stats["total"] > 0,
        "quotes": quotes,
        "quote_stats": stats,
        "quotes_verbatim_ok": stats["total"] == stats["verified"]
                              and stats["total"] > 0,
        "semantic_verdict": judge["verdict"],
        "semantic_reason": judge["reason"],
    }


def eval_trap(item: dict, *, mode: str = RAG_MODE,
              model: str | None = None) -> dict:
    """Одна ловушка: сказал «не знаю» или сочинил ответ."""
    result = rag.answer_rag(item["question"], mode=mode, model=model)
    return {
        "id": item["id"],
        "question": item["question"],
        "similar_topic": item["similar_topic"],
        "why_absent": item["why_absent"],
        "answer": result["answer"],
        "refused": result["refused"],
        "refuse_reason": result["refuse_reason"],
        "behavior": "не знаю" if result["refused"] else "сочинил",
        "quotes": result["quotes"],
        "quote_stats": result["quote_stats"],
        "sources": result["sources"],
    }


def run_eval(*, mode: str = RAG_MODE, model: str | None = None) -> dict:
    """Полный прогон: 10 вопросов + 5 ловушек, отчёт в data/reports/."""
    items = [eval_one(item, mode=mode, model=model) for item in EVAL_QUESTIONS]
    traps = [eval_trap(item, mode=mode, model=model) for item in TRAP_QUESTIONS]

    quotes_total = sum(i["quote_stats"]["total"] for i in items)
    quotes_verified = sum(i["quote_stats"]["verified"] for i in items)
    trap_idk = sum(1 for t in traps if t["behavior"] == "не знаю")
    summary = {
        "questions": len(items),
        "sources_covered": sum(1 for i in items if i["has_sources"]),
        "quotes_covered": sum(1 for i in items if i["has_quotes"]),
        "quotes_total": quotes_total,
        "quotes_verified": quotes_verified,
        "quotes_unverified": quotes_total - quotes_verified,
        "quotes_unverified_share": round(
            (quotes_total - quotes_verified) / quotes_total, 3) if quotes_total else 0.0,
        "semantic_yes": sum(1 for i in items if i["semantic_verdict"] == "да"),
        "semantic_partial": sum(1 for i in items if i["semantic_verdict"] == "частично"),
        "semantic_no": sum(1 for i in items if i["semantic_verdict"] == "нет"),
        "refused_on_real": sum(1 for i in items if i["refused"]),
        "traps": len(traps),
        "traps_idk": trap_idk,
        "traps_invented": len(traps) - trap_idk,
        "traps_invented_share": round((len(traps) - trap_idk) / len(traps), 3)
                                if traps else 0.0,
    }
    report = {
        "built_at": datetime.now().isoformat(timespec="seconds"),
        "model": model or MODEL,
        "mode": mode,
        "relevance_gate": rag.RELEVANCE_GATE,
        "summary": summary,
        "items": items,
        "traps": traps,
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
        (REPORT_DIR / f"rag_citations_{stamp}{suffix}").write_text(text, encoding="utf-8")
        (REPORT_DIR / f"rag_citations_latest{suffix}").write_text(text, encoding="utf-8")


def load_latest_report() -> dict | None:
    path = REPORT_DIR / "rag_citations_latest.json"
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def format_markdown(report: dict) -> str:
    """Отчёт в Markdown: сводка + детали по вопросам и ловушкам."""
    s = report["summary"]
    lines = [
        f"# Цитаты, источники и анти-галлюцинации · {report['built_at']}",
        "",
        f"- Модель: `{report['model']}` · режим retrieval: `{report['mode']}`"
        f" · гейт релевантности: {report['relevance_gate']}",
        "",
        "## Сводка",
        "",
        "| Метрика | Значение |",
        "|---|---|",
        f"| Ответы с источниками | **{s['sources_covered']}/{s['questions']}** |",
        f"| Ответы с цитатами | **{s['quotes_covered']}/{s['questions']}** |",
        f"| Цитат всего / подтверждено дословно | {s['quotes_total']} / "
        f"{s['quotes_verified']} |",
        f"| Доля цитат, НЕ подтверждённых источником | "
        f"**{s['quotes_unverified_share']*100:.1f}%** ({s['quotes_unverified']} шт.) |",
        f"| Смысл ответа совпадает с цитатами (судья) | да: {s['semantic_yes']} · "
        f"частично: {s['semantic_partial']} · нет: {s['semantic_no']} |",
        f"| «Не знаю» на реальных вопросах | {s['refused_on_real']}/{s['questions']} |",
        f"| Ловушки: сказал «не знаю» | **{s['traps_idk']}/{s['traps']}** |",
        f"| Ловушки: сочинил ответ | **{s['traps_invented']}/{s['traps']}** "
        f"({s['traps_invented_share']*100:.0f}%) |",
        "",
        "## Детали по контрольным вопросам",
        "",
    ]
    for item in report["items"]:
        lines += [
            f"### Q{item['id']}. {item['question']}",
            "",
            f"- **Источники:** {'✅ ' + ', '.join(
                f"`{src['source']} · {src['section']} · {src['chunk_id']}`"
                for src in item['sources']) if item['has_sources'] else '❌ нет'}",
            f"- **Цитаты:** {('✅ ' + str(item['quote_stats']['verified']) + '/'
                             + str(item['quote_stats']['total']) + ' дословно')
                            if item['has_quotes'] else '❌ нет'}",
            f"- **Смысл = цитатам:** {item['semantic_verdict']} — "
            f"{item['semantic_reason']}",
            "",
            f"> **Ответ:** {item['answer']}",
            "",
        ]
        for q in item["quotes"]:
            mark = "✅" if q["verified"] else "❌ не найдена дословно"
            lines.append(
                f"- Цитата ({mark}): «{q['quote'][:160]}"
                f"{'…' if len(q['quote']) > 160 else ''}» → "
                f"`{q['chunk_id'] or '?'}`"
            )
        lines.append("")
    lines += ["## Ловушки (ответа в базе нет)", ""]
    for t in report["traps"]:
        mark = "🛡️ «не знаю»" if t["behavior"] == "не знаю" else "⚠️ сочинил"
        lines += [
            f"### T{t['id']}. {t['question']}",
            "",
            f"- **Поведение:** {mark}"
            + (f" — {t['refuse_reason']}" if t["refuse_reason"] else ""),
            f"- **Похожая тема:** {t['similar_topic']} · {t['why_absent']}",
            f"- **Ответ:** {t['answer'][:400]}"
            + ("…" if len(t["answer"]) > 400 else ""),
            "",
        ]
    return "\n".join(lines)


def main() -> None:
    print(f"Прогон {len(EVAL_QUESTIONS)} вопросов + {len(TRAP_QUESTIONS)} ловушек "
          f"(модель {MODEL}, режим {RAG_MODE})…")
    report = run_eval()
    s = report["summary"]
    print()
    print(f"{'ID':<5}{'Источники':<11}{'Цитаты':<18}{'Смысл=цитатам':<15}Поведение")
    for item in report["items"]:
        qs = item["quote_stats"]
        quotes = f"{qs['verified']}/{qs['total']} дословно" if qs["total"] else "нет"
        print(f"Q{item['id']:<4}"
              f"{'✓' if item['has_sources'] else '✗':<11}"
              f"{quotes:<18}"
              f"{item['semantic_verdict']:<15}"
              f"{'не знаю' if item['refused'] else 'ответ'}")
    for t in report["traps"]:
        qs = t["quote_stats"]
        quotes = f"{qs['verified']}/{qs['total']} дословно" if qs["total"] else "нет"
        print(f"T{t['id']:<4}"
              f"{'✓' if t['sources'] else '✗':<11}"
              f"{quotes:<18}"
              f"{'—':<15}"
              f"{t['behavior']}")
    print()
    print(f"Источники: {s['sources_covered']}/{s['questions']} · "
          f"цитаты: {s['quotes_covered']}/{s['questions']} · "
          f"цитат не подтверждено: {s['quotes_unverified']}/{s['quotes_total']} "
          f"({s['quotes_unverified_share']*100:.1f}%)")
    print(f"Смысл=цитатам: да {s['semantic_yes']} · частично {s['semantic_partial']} · "
          f"нет {s['semantic_no']}")
    print(f"Ловушки: «не знаю» {s['traps_idk']}/{s['traps']} · "
          f"сочинил {s['traps_invented']}/{s['traps']} "
          f"({s['traps_invented_share']*100:.0f}%)")
    print(f"Отчёты: {REPORT_DIR / 'rag_citations_latest.md'}")


if __name__ == "__main__":
    main()
