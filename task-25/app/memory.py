"""Память диалога (день 25, production-like).

Три задачи модуля:

1. Хранение истории диалога. Каждая сессия — JSON-файл в data/sessions/,
   история переживает перезапуск сервера. Сессию создаёт клиент (uuid в
   localStorage), сервер только читает/дополняет. Реплик храним не больше
   MAX_TURNS (окно памяти) — промпт не растёт бесконечно.

2. Восстановление полного вопроса из истории. В диалоге вопросы опираются
   на предыдущие реплики: «а как это настроить?», «а в проде так же?».
   Такой вопрос нельзя отправить в поиск как есть — искать не по чему.
   rewrite_with_history() восстанавливает самодостаточный вопрос, заменяя
   местоимения и опущения конкретикой из истории; если вопрос уже полный —
   возвращается как есть. При любой ошибке LLM возвращаем исходный вопрос:
   деградация до обычного поиска не должна ломать пайплайн.

3. Память задачи (рабочая память, WM — модель из task-15). Блок фактов
   текущей задачи: цель, ограничения, что уже уточнено. После каждой
   реплики пользователя update_task_facts() сливает новое сообщение в блок
   (новое значение факта заменяет прежнее); блок хранится в сессии рядом с
   историей и уходит в каждый запрос system-сообщением — поэтому цель
   диалога не теряется к 15-му сообщению, даже когда первые реплики уже
   вышли из окна истории.
"""
from __future__ import annotations

import json
import re
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path

from .config import MODEL
from .llm import chat

ROOT = Path(__file__).resolve().parents[1]
SESSION_DIR = ROOT / "data" / "sessions"

MAX_TURNS = 16            # окно памяти: столько последних реплик храним/отдаём
MAX_MESSAGE_CHARS = 8000  # страховка от гигантских реплик в истории
MAX_QUESTION_CHARS = 600  # ограничение длины восстановленного вопроса
MAX_FACTS = 20            # максимум фактов в памяти задачи
MAX_FACT_VALUE_CHARS = 500
SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")

_session_lock = threading.Lock()
_rewrite_lock = threading.Lock()

REWRITE_HISTORY_SYSTEM_PROMPT = (
    "Ты восстанавливаешь ПОЛНЫЙ самодостаточный вопрос пользователя из "
    "контекста диалога (база знаний — об инвестициях: облигации, фьючерсы, "
    "маржинальная торговля, криптовалюты, налоги, справка терминала).\n"
    "Правила:\n"
    "1. Если последний вопрос уже самодостаточен — верни его БЕЗ изменений, "
    "символ в символ.\n"
    "2. Если вопрос неполный («а как это настроить?», «а в проде так же?») — "
    "перепиши его: замени местоимения и опущения на конкретные сущности из "
    "истории диалога. Пример: диалог про амортизацию облигаций, вопрос "
    "«а как это настроить?» → «Как настроить отображение амортизации "
    "облигации в терминале?».\n"
    "3. Восстанови ТОЛЬКО вопрос — не отвечай на него и не добавляй фактов, "
    "которых нет в диалоге. Точные идентификаторы (коды ошибок, суммы, "
    "проценты) сохраняй дословно.\n"
    "4. Ответь только текстом восстановленного вопроса, без пояснений, "
    "кавычек и markdown."
)


# ------------------------------------------------------------ хранение сессий

def new_session_id() -> str:
    """Новый id сессии для клиента (uuid без дефисов)."""
    return uuid.uuid4().hex


def _session_path(session_id: str) -> Path | None:
    """Путь к файлу сессии; None — если id не прошёл валидацию (безопасность)."""
    if not session_id or not SESSION_ID_RE.fullmatch(session_id):
        return None
    return SESSION_DIR / f"{session_id}.json"


def normalize_history(history: list | None) -> list[dict]:
    """Оставить только {role, content} валидных сообщений, обрезать хвост."""
    if not isinstance(history, list):
        return []
    out: list[dict] = []
    for item in history:
        if not isinstance(item, dict):
            continue
        role = item.get("role")
        content = item.get("content")
        if role not in ("user", "assistant") or not isinstance(content, str):
            continue
        content = content.strip()[:MAX_MESSAGE_CHARS]
        if not content:
            continue
        out.append({"role": role, "content": content})
    return out[-MAX_TURNS:]


def load_history(session_id: str) -> list[dict]:
    """История сессии из data/sessions/ (пустой список — нет/битая сессия)."""
    return _read_session(session_id)["history"]


def load_task_facts(session_id: str) -> dict:
    """Память задачи сессии (цель, ограничения, уточнения) — {ключ: значение}."""
    return _read_session(session_id)["task_facts"]


def _read_session(session_id: str) -> dict:
    """Прочитать сессию целиком: {"history": [...], "task_facts": {...}}."""
    path = _session_path(session_id)
    if path is None or not path.is_file():
        return {"history": [], "task_facts": {}}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"history": [], "task_facts": {}}
    if not isinstance(data, dict):
        return {"history": [], "task_facts": {}}
    return {
        "history": normalize_history(data.get("history")),
        "task_facts": normalize_facts(data.get("task_facts")),
    }


def _write_session(session_id: str, history: list[dict], task_facts: dict) -> bool:
    path = _session_path(session_id)
    if path is None:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(
        json.dumps({
            "session_id": session_id,
            "updated_at": datetime.now().isoformat(timespec="seconds"),
            "history": normalize_history(history),
            "task_facts": normalize_facts(task_facts),
        }, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    # Windows: os.replace падает с PermissionError, если файл в этот момент
    # открыт читателем (параллельный запрос, антивирус) — короткий ретрай.
    for attempt in range(3):
        try:
            tmp.replace(path)
            return True
        except PermissionError:
            if attempt == 2:
                raise
            time.sleep(0.05)
    return False


def save_history(session_id: str, history: list[dict]) -> bool:
    """Сохранить историю сессии на диск (память задачи не трогается)."""
    with _session_lock:
        facts = _read_session(session_id)["task_facts"]
        return _write_session(session_id, history, facts)


def append_turn(session_id: str, role: str, content: str) -> list[dict]:
    """Дописать реплику в историю сессии и сохранить. Возвращает новую историю."""
    with _session_lock:
        session = _read_session(session_id)
        history = session["history"]
        history.append({"role": role, "content": (content or "").strip()[:MAX_MESSAGE_CHARS]})
        _write_session(session_id, history, session["task_facts"])
        return history


def update_session_task_facts(session_id: str, user_text: str, *,
                              model: str | None = None) -> dict:
    """Обновить память задачи сессии новым сообщением пользователя.

    Вызывается после каждой реплики пользователя (как в task-15):
    цель/ограничения/уточнения сливаются в блок фактов. При ошибке LLM
    прежний блок сохраняется.
    """
    with _session_lock:
        session = _read_session(session_id)
        facts, _usage = update_task_facts(session["task_facts"], user_text,
                                          model=model)
        _write_session(session_id, session["history"], facts)
        return facts


def set_session_task_facts(session_id: str, facts: dict) -> dict:
    """Перезаписать память задачи сессии готовым блоком фактов.

    Используется при переносе фактов в долговременную память (ltm.promote):
    перенесённые ключи удаляются из WM, остальные остаются.
    """
    normalized = normalize_facts(facts)
    with _session_lock:
        session = _read_session(session_id)
        _write_session(session_id, session["history"], normalized)
        return normalized


def clear_history(session_id: str) -> bool:
    """Удалить сессию (кнопка «Новый диалог»). True — файл был и удалён."""
    path = _session_path(session_id)
    if path is None or not path.is_file():
        return False
    path.unlink()
    return True


def build_history_messages(history: list | None, limit: int = MAX_TURNS) -> list[dict]:
    """История -> сообщения для промпта (последние limit реплик)."""
    return [dict(m) for m in normalize_history(history)[-limit:]]


def format_history_for_prompt(history: list | None, limit: int = 6) -> str:
    """История в текстовом виде (для промпта восстановления вопроса)."""
    lines = []
    for m in normalize_history(history)[-limit:]:
        who = "Пользователь" if m["role"] == "user" else "Ассистент"
        text = m["content"]
        if len(text) > 500:
            text = text[:500] + "…"
        lines.append(f"{who}: {text}")
    return "\n\n".join(lines) if lines else "(диалог пуст)"


# --------------------------------------------------- память задачи (WM)

FACTS_SYSTEM = (
    "Ты ведёшь блок «память задачи» диалога в формате JSON (ключ -> значение). "
    "Храни только важное для текущей задачи: цель диалога, ограничения, "
    "предпочтения, принятые решения и что уже уточнено (имена, числа, даты). "
    "Блок ОБНОВЛЯЕТСЯ, а не только пополняется: новое значение факта (цель "
    "уточнена, требование изменилось, срок сдвинулся) заменяет прежнее на том "
    "же ключе, отменённое — удаляется. Ничего не выдумывай, не отвечай на "
    "сообщение. В ответе — только JSON без пояснений."
)


def normalize_facts(facts) -> dict:
    """Оставить только строковые ключ/значение, обрезать длину и количество."""
    if not isinstance(facts, dict):
        return {}
    out: dict[str, str] = {}
    for key, value in list(facts.items())[:MAX_FACTS * 2]:
        if value is None:
            continue
        key = str(key).strip()[:100]
        value = str(value).strip()[:MAX_FACT_VALUE_CHARS]
        if key and value:
            out[key] = value
        if len(out) >= MAX_FACTS:
            break
    return out


def update_task_facts(facts: dict, user_text: str, *,
                      model: str | None = None) -> tuple[dict, dict | None]:
    """Слить новое сообщение пользователя в блок фактов задачи.

    Модель task-15: блок обновляется после каждой реплики пользователя,
    новое значение факта заменяет прежнее, отменённое — удаляется.
    Возвращает (новые_факты, usage | None); при любой ошибке прежний блок
    сохраняется — обновление памяти не должно ломать чат.
    """
    facts = normalize_facts(facts)
    user_text = (user_text or "").strip()[:MAX_MESSAGE_CHARS]
    if not user_text:
        return facts, None
    parts = [
        "Текущий блок памяти задачи (JSON; может быть пустым):",
        json.dumps(facts, ensure_ascii=False) if facts else "{}",
        "Новое сообщение пользователя:",
        user_text,
        "Верни обновлённый блок памяти задачи в формате JSON. Правила: если "
        "сообщение меняет значение факта (цель уточнена, требование изменилось, "
        "выбран другой вариант) — запиши НОВОЕ значение на место старого; "
        "отменённые факты удаляй; ключи — короткие («цель», «ограничение: "
        "сумма», «уточнено: тариф»); ничего не выдумывай.",
    ]
    try:
        response = chat(
            [
                {"role": "system", "content": FACTS_SYSTEM},
                {"role": "user", "content": "\n\n".join(parts)},
            ],
            model=model or MODEL,
            temperature=0.0,
        )
        raw = (response.choices[0].message.content or "").strip()
    except Exception:
        return facts, None
    match = re.search(r"\{.*\}", raw, re.S)
    if not match:
        return facts, None
    try:
        new_facts = json.loads(match.group(0))
    except ValueError:
        return facts, None
    if not isinstance(new_facts, dict):
        return facts, None
    return normalize_facts(new_facts), getattr(response, "usage", None)


def render_task_facts(facts: dict | None) -> str:
    """Память задачи -> system-сообщение (в каждый запрос, как WM в task-15)."""
    facts = normalize_facts(facts)
    if not facts:
        return ""
    lines = [
        "ПАМЯТЬ ЗАДАЧИ (цель, ограничения, что уже уточнено):",
        "Держи цель диалога на протяжении всего разговора и отвечай в её "
        "русле; если сообщение пользователя меняет факт — используй новое "
        "значение.",
    ]
    for key in sorted(facts):
        lines.append(f"- {key}: {facts[key]}")
    return "\n".join(lines)


def task_facts_messages(facts: dict | None) -> list[dict]:
    """Блок памяти задачи как system-сообщения (пустой список, если фактов нет)."""
    text = render_task_facts(facts)
    return [{"role": "system", "content": text}] if text else []


def context_system_messages(facts: dict | None) -> list[dict]:
    """Слои памяти в порядке промпта: LTM (долговременная) -> WM (задача).

    Как в task-15: сначала долговременная память (профиль, решения, знания —
    переживает диалоги), затем факты текущей задачи.
    """
    from . import ltm

    messages: list[dict] = []
    ltm_text = ltm.render()
    if ltm_text:
        messages.append({"role": "system", "content": ltm_text})
    messages.extend(task_facts_messages(facts))
    return messages


# ------------------------------------------- восстановление полного вопроса

def rewrite_with_history(history: list | None, question: str, *,
                         task_facts: dict | None = None,
                         model: str | None = None) -> dict:
    """Восстановить полный вопрос из истории диалога.

    task_facts — память задачи (цель, уточнения): помогает восстановить
    предмет вопроса, когда он назван только в ранних репликах, уже вышедших
    из окна истории. Долговременная память (профиль, знания — ltm.py)
    подмешивается тоже: «а мне так можно?» получает смысл от профиля
    («у меня ИИС»), сохранённого в прошлых диалогах.

    Возвращает {"question": str, "changed": bool, "error": str | None}.
    При ошибке LLM (или пустой истории) вопрос возвращается как есть:
    поиск по неполному вопросу лучше, чем упавший пайплайн.
    """
    history = normalize_history(history)
    facts_block = ""
    facts = normalize_facts(task_facts)
    if facts:
        facts_block = ("\nДанные задачи (цель, что уже уточнено):\n"
                       + "\n".join(f"- {k}: {v}" for k, v in sorted(facts.items()))
                       + "\n")
    from . import ltm
    ltm_block = ltm.render()
    if not history and not facts and not ltm_block:
        return {"question": question, "changed": False, "error": None}
    user_content = (
        f"История диалога:\n\n{format_history_for_prompt(history)}\n"
        f"{facts_block}\n"
        f"{ltm_block}\n"
        f"Последний вопрос пользователя: «{question}»\n\n"
        "Восстанови полный самодостаточный вопрос (или верни исходный, "
        "если он уже полный). Ответь только текстом вопроса."
    )
    with _rewrite_lock:
        try:
            response = chat(
                [
                    {"role": "system", "content": REWRITE_HISTORY_SYSTEM_PROMPT},
                    {"role": "user", "content": user_content},
                ],
                model=model or MODEL,
                temperature=0.0,
            )
        except Exception as exc:
            return {"question": question, "changed": False, "error": str(exc)}
    rewritten = (response.choices[0].message.content or "").strip()
    rewritten = rewritten.strip("\"'`«» ").strip()
    if not rewritten or len(rewritten) > MAX_QUESTION_CHARS * 4:
        return {"question": question, "changed": False, "error": None}
    rewritten = rewritten[:MAX_QUESTION_CHARS]
    return {"question": rewritten, "changed": rewritten != question, "error": None}
