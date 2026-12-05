"""Память диалога (день 25, production-like).

Две задачи модуля:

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
"""
from __future__ import annotations

import json
import re
import threading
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
SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")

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
    path = _session_path(session_id)
    if path is None or not path.is_file():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    return normalize_history(data.get("history") if isinstance(data, dict) else data)


def save_history(session_id: str, history: list[dict]) -> bool:
    """Сохранить историю сессии на диск. False — id не валиден."""
    path = _session_path(session_id)
    if path is None:
        return False
    history = normalize_history(history)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(
        json.dumps({
            "session_id": session_id,
            "updated_at": datetime.now().isoformat(timespec="seconds"),
            "history": history,
        }, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    tmp.replace(path)
    return True


def append_turn(session_id: str, role: str, content: str) -> list[dict]:
    """Дописать реплику в историю сессии и сохранить. Возвращает новую историю."""
    history = load_history(session_id)
    history.append({"role": role, "content": (content or "").strip()[:MAX_MESSAGE_CHARS]})
    save_history(session_id, history)
    return history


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


# ------------------------------------------- восстановление полного вопроса

def rewrite_with_history(history: list | None, question: str, *,
                         model: str | None = None) -> dict:
    """Восстановить полный вопрос из истории диалога.

    Возвращает {"question": str, "changed": bool, "error": str | None}.
    При ошибке LLM (или пустой истории) вопрос возвращается как есть:
    поиск по неполному вопросу лучше, чем упавший пайплайн.
    """
    history = normalize_history(history)
    if not history:
        return {"question": question, "changed": False, "error": None}
    user_content = (
        f"История диалога:\n\n{format_history_for_prompt(history)}\n\n"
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
