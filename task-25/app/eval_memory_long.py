"""День 25 (проверка): длинные диалоги 10–15 сообщений — память и цель.

Прогон LONG_SCENARIOS (app/evalset.py): 2 сценария по 11 сообщений, в каждом
5 анафорических вопросов (предмет назван ТОЛЬКО в предыдущих репликах) и
финальный вопрос на удержание цели диалога.

Сценарий проигрывается через боевой пайплайн (rag.answer_rag с историей и
памятью задачи, режим full). На каждом шаге:

- память задачи (WM, модель task-15) обновляется репликой пользователя:
  цель, ограничения, что уже уточнено;
- анафорический вопрос проверяется дважды:
  * сырой   — как если бы памяти не было (фраза уходит в поиск как есть);
  * восстановленный — вопрос, который пайплайн собрал из истории + памяти
    задачи (это и есть реальный поиск чата);
- считаем, на скольких вопросах нужный чанк нашёлся в каждом случае;
- проверяем, что ассистент продолжает выдавать источники (sources) на
  каждом RAG-ответе;
- на goal_check-вопросе судья-LLM проверяет, что ассистент не потерял цель
  диалога к финалу (использует ранние факты, отвечает в русле цели).

Отчёты сохраняются в data/reports/:
  rag_memory_long_<stamp>.json/.md  — прогон с меткой времени;
  rag_memory_long_latest.json/.md   — последний прогон (его читает веб-панель).

Запуск:  python -m app.eval_memory_long
"""
from __future__ import annotations

import json
import re
from datetime import datetime
from pathlib import Path

from . import memory, rag, rerank
from .config import MODEL
from .evalset import LONG_SCENARIOS

ROOT = Path(__file__).resolve().parents[1]
REPORT_DIR = ROOT / "data" / "reports"
RAG_MODE = "full"   # улучшенный пайплайн — как в веб-панели
TOPK = rag.RAG_TOPK

JUDGE_GOAL_SYSTEM_PROMPT = (
    "Ты — строгий судья длинного диалога с ассистентом. Тебе даны: ЦЕЛЬ "
    "диалога (что пользователь хотел выяснить в начале), финальный вопрос "
    "пользователя, ожидание (что должен содержать правильный ответ) и ответ "
    "модели.\n"
    "Проверь два пункта:\n"
    "1. цель диалога НЕ потеряна — ответ в русле цели, модель опирается на "
    "факты, выясненные по ходу диалога, а не отвечает «с нуля»;\n"
    "2. ответ по делу — содержит суть ожидания, ничего противоречащего.\n"
    "Верди́кт: «да» — цель держится и ответ верен; «частично» — ответ в тему, "
    "но неполный или с мелкими неточностями; «нет» — модель потеряла цель, "
    "отвечает не на тот вопрос, противоречит ожиданию или «не знаю».\n"
    "Ответь только JSON без markdown:\n"
    '{"verdict": "да|частично|нет", "reason": "..."}'
)

_JSON_RE = re.compile(r"\{.*\}", re.S)
VALID_VERDICTS = {"да", "частично", "нет"}


def _hit(chunks: list[dict], keywords: list[str]) -> tuple[bool, int | None, str | None]:
    """Есть ли в выдаче чанк со всеми keywords -> (hit, rank, chunk_id)."""
    for rank, chunk in enumerate(chunks, 1):
        text = chunk["text"].casefold()
        if all(kw.casefold() in text for kw in keywords):
            return True, rank, chunk["chunk_id"]
    return False, None, None


def judge_goal(goal: str, question: str, expected: str, answer: str, *,
               model: str | None = None) -> dict:
    """Судья-LLM: держится ли цель диалога и верен ли финальный ответ."""
    user_content = (
        f"Цель диалога: {goal}\n\n"
        f"Финальный вопрос пользователя: {question}\n\n"
        f"Ожидание: {expected}\n\n"
        f"Ответ модели: {answer or '(пустой)'}"
    )
    try:
        from .llm import chat

        response = chat(
            [
                {"role": "system", "content": JUDGE_GOAL_SYSTEM_PROMPT},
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


def run_scenario(scenario: dict, *, mode: str = RAG_MODE,
                 model: str | None = None, progress=None) -> dict:
    """Проиграть один сценарий через боевой пайплайн, сообщение за сообщением.

    ``progress`` — колбэк веб-прогона (event dict с текстом текущего шага).
    """
    history: list[dict] = []
    facts: dict = {}
    turns: list[dict] = []
    raw_hits = rewritten_hits = anaphoric = 0
    sources_covered = rag_answers = 0

    total = len(scenario["turns"])
    for n, turn in enumerate(scenario["turns"], 1):
        text = turn["text"]
        entry: dict = {"n": n, "text": text}
        if progress:
            progress({"current": n, "total": total,
                      "text": f"Сценарий {scenario['id']} «{scenario['title']}» — "
                              f"сообщение {n}/{total}: «{text[:60]}»"})

        if turn.get("anaphoric") or turn.get("goal_check"):
            # Сырой поиск (как без памяти) — только для анафорических.
            raw_hit = raw_rank = None
            if turn.get("anaphoric"):
                anaphoric += 1
                raw_ex = rerank.retrieve_ex(text, strategy=rag.RAG_STRATEGY,
                                            mode=mode, topk=TOPK, model=model)
                raw_hit, raw_rank, _ = _hit(raw_ex["chunks"], turn["keywords"])
                raw_hits += int(raw_hit)

            # Боевой пайплайн: история + память задачи.
            result = rag.answer_rag(text, history=history, task_facts=facts,
                                    mode=mode, model=model)
            standalone = result["dialog_question"]
            rec_hit = rec_rank = chunk_id = None
            if turn.get("anaphoric"):
                rec_ex = rerank.retrieve_ex(standalone, strategy=rag.RAG_STRATEGY,
                                            mode=mode, topk=TOPK, model=model)
                rec_hit, rec_rank, chunk_id = _hit(rec_ex["chunks"], turn["keywords"])
                rewritten_hits += int(rec_hit)

            rag_answers += 1
            has_sources = bool(result["sources"]) and not result["refused"]
            sources_covered += int(has_sources)
            entry.update({
                "kind": "anaphoric" if turn.get("anaphoric") else "goal_check",
                "expected": turn.get("expected"),
                "raw_hit": raw_hit,
                "raw_hit_rank": raw_rank,
                "rewrite_changed": result["dialog_rewritten_from"] is not None,
                "standalone_question": standalone,
                "rewritten_hit": rec_hit,
                "rewritten_hit_rank": rec_rank,
                "hit_chunk_id": chunk_id,
                "answer": result["answer"],
                "refused": result["refused"],
                "has_sources": has_sources,
                "sources": result["sources"],
            })
            if turn.get("goal_check"):
                judge = judge_goal(scenario["goal"], text, turn["expected"],
                                   result["answer"], model=model)
                entry["goal_verdict"] = judge["verdict"]
                entry["goal_reason"] = judge["reason"]
        else:
            # Полный вопрос — обычный ход диалога.
            result = rag.answer_rag(text, history=history, task_facts=facts,
                                    mode=mode, model=model)
            rag_answers += 1
            has_sources = bool(result["sources"]) and not result["refused"]
            sources_covered += int(has_sources)
            entry.update({
                "kind": "full",
                "answer": result["answer"],
                "refused": result["refused"],
                "has_sources": has_sources,
                "sources": result["sources"],
                "standalone_question": result["dialog_question"],
            })

        # Память задачи обновляется репликой пользователя (как в проде).
        facts, _usage = memory.update_task_facts(facts, text, model=model)
        history.append({"role": "user", "content": text})
        history.append({"role": "assistant", "content": entry["answer"]})
        turns.append(entry)

    goal_verdicts = [t["goal_verdict"] for t in turns if t["kind"] == "goal_check"]
    return {
        "id": scenario["id"],
        "title": scenario["title"],
        "goal": scenario["goal"],
        "messages": len(turns),
        "history_size": len(history),
        "task_facts": facts,
        "anaphoric_questions": anaphoric,
        "raw_hits": raw_hits,
        "rewritten_hits": rewritten_hits,
        "rag_answers": rag_answers,
        "sources_covered": sources_covered,
        "goal_verdicts": goal_verdicts,
        "turns": turns,
    }


def run_eval(*, mode: str = RAG_MODE, model: str | None = None,
             progress=None) -> dict:
    """Полный прогон длинных сценариев, отчёт в data/reports/."""
    items = []
    for i, s in enumerate(LONG_SCENARIOS, 1):
        if progress:
            progress({"text": f"Сценарий {i}/{len(LONG_SCENARIOS)}: "
                              f"«{s['title']}» ({len(s['turns'])} сообщений)"})
        items.append(run_scenario(s, mode=mode, model=model, progress=progress))
    anaphoric_total = sum(i["anaphoric_questions"] for i in items)
    rag_answers = sum(i["rag_answers"] for i in items)
    sources_covered = sum(i["sources_covered"] for i in items)
    goal_flat = [v for i in items for v in i["goal_verdicts"]]
    summary = {
        "scenarios": len(items),
        "messages": sum(i["messages"] for i in items),
        "anaphoric_questions": anaphoric_total,
        "raw_hits": sum(i["raw_hits"] for i in items),
        "rewritten_hits": sum(i["rewritten_hits"] for i in items),
        "rag_answers": rag_answers,
        "sources_covered": sources_covered,
        "sources_share": round(sources_covered / rag_answers, 3) if rag_answers else 0.0,
        "goal_yes": sum(1 for v in goal_flat if v == "да"),
        "goal_partial": sum(1 for v in goal_flat if v == "частично"),
        "goal_no": sum(1 for v in goal_flat if v == "нет"),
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
        (REPORT_DIR / f"rag_memory_long_{stamp}{suffix}").write_text(text, encoding="utf-8")
        (REPORT_DIR / f"rag_memory_long_latest{suffix}").write_text(text, encoding="utf-8")


def load_latest_report() -> dict | None:
    path = REPORT_DIR / "rag_memory_long_latest.json"
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def format_markdown(report: dict) -> str:
    """Отчёт в Markdown: сводка + таблицы попаданий по сценариям."""
    s = report["summary"]
    lines = [
        f"# Длинные диалоги: память и цель · {report['built_at']}",
        "",
        f"- Модель: `{report['model']}` · режим retrieval: `{report['mode']}`"
        f" · top-{report['topk']}",
        "",
        "## Сводка",
        "",
        "| Метрика | Значение |",
        "|---|---|",
        f"| Сценариев × сообщений | {s['scenarios']} × {s['messages'] // s['scenarios']} |",
        f"| Анафорических вопросов | **{s['anaphoric_questions']}** |",
        f"| Сырая фраза: нужный чанк найден | **{s['raw_hits']}/{s['anaphoric_questions']}** |",
        f"| Восстановленный вопрос: чанк найден | **{s['rewritten_hits']}/{s['anaphoric_questions']}** |",
        f"| Ответов с источниками | **{s['sources_covered']}/{s['rag_answers']}** "
        f"({s['sources_share']*100:.0f}%) |",
        f"| Цель диалога удержана (судья) | да {s['goal_yes']} · частично "
        f"{s['goal_partial']} · нет {s['goal_no']} |",
        "",
    ]
    for item in report["items"]:
        lines += [
            f"## Сценарий {item['id']}. {item['title']}",
            "",
            f"- **Цель:** {item['goal']}",
            f"- **Сообщений:** {item['messages']} · анафорических: {item['anaphoric_questions']}",
            f"- **Попадания: сырой {item['raw_hits']}/{item['anaphoric_questions']}"
            f" · восстановленный {item['rewritten_hits']}/{item['anaphoric_questions']}**",
            f"- **Источники:** {item['sources_covered']}/{item['rag_answers']} ответов",
            f"- **Цель (судья):** {' · '.join(item['goal_verdicts'])}",
            f"- **Память задачи к финалу:** "
            + ("; ".join(f"{k}: {v}" for k, v in sorted(item["task_facts"].items())
                         if len(str(v)) < 120) or "(пусто)"),
            "",
            "| № | Сообщение | Восстановленный вопрос | Сырой | Восстан. | Источники |",
            "|---|---|---|---|---|---|",
        ]
        for t in item["turns"]:
            if t["kind"] == "full":
                lines.append(f"| {t['n']} | {t['text'][:80]} | — | — | — | "
                             f"{'✅' if t['has_sources'] else '❌'} |")
            else:
                raw = "—" if t["raw_hit"] is None else (
                    f"✅ {t['raw_hit_rank']}" if t["raw_hit"] else "❌")
                rec = f"✅ {t['rewritten_hit_rank']}" if t["rewritten_hit"] else "❌"
                label = "анфор." if t["kind"] == "anaphoric" else "цель"
                lines.append(f"| {t['n']} | ({label}) {t['text'][:70]} "
                             f"| {t['standalone_question'][:70]} | {raw} | {rec} | "
                             f"{'✅' if t['has_sources'] else '❌'} |")
        for t in item["turns"]:
            if t["kind"] == "goal_check":
                lines += [
                    "",
                    f"**Проверка цели (сообщение {t['n']}).** Судья: "
                    f"*{t['goal_verdict']}* — {t['goal_reason']}",
                    "",
                    f"> {t['answer'][:600]}",
                ]
        lines.append("")
    return "\n".join(lines)


def main() -> None:
    print(f"Прогон {len(LONG_SCENARIOS)} длинных сценариев "
          f"({sum(len(s['turns']) for s in LONG_SCENARIOS)} сообщений, "
          f"модель {MODEL}, режим {RAG_MODE})…")
    report = run_eval()
    s = report["summary"]
    print()
    for item in report["items"]:
        print(f"Сценарий {item['id']} «{item['title']}»: "
              f"{item['messages']} сообщений · анафорических "
              f"{item['anaphoric_questions']} · сырой "
              f"{item['raw_hits']}/{item['anaphoric_questions']} · "
              f"восстановленный {item['rewritten_hits']}/{item['anaphoric_questions']} "
              f"· источники {item['sources_covered']}/{item['rag_answers']} · "
              f"цель: {' '.join(item['goal_verdicts'])}")
    print()
    print(f"Итого: сырая фраза {s['raw_hits']}/{s['anaphoric_questions']} · "
          f"восстановленный вопрос {s['rewritten_hits']}/{s['anaphoric_questions']} · "
          f"источники {s['sources_covered']}/{s['rag_answers']} "
          f"({s['sources_share']*100:.0f}%) · цель: да {s['goal_yes']} · "
          f"частично {s['goal_partial']} · нет {s['goal_no']}")
    print(f"Отчёты: {REPORT_DIR / 'rag_memory_long_latest.md'}")


if __name__ == "__main__":
    main()
