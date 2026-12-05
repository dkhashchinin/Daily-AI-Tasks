"""Долговременная память (LTM) — перенос из task-15.

Знания и предпочтения, которые ПЕРЕЖИВАЮТ диалог: профиль пользователя,
принятые решения, знания. Хранится глобально (data/ltm.json), переживает
«Новый диалог» и перезапуск сервера; в промпт уходит system-сообщением
перед памятью задачи.

Модель обновления — как в task-15, память обновляется, а не только
пополняется. У каждой записи есть политика (policy):

- **latest** «перезапись» — новое значение ЗАМЕНЯЕТ старое (срок, статус,
  выбранный подход, предпочтение); хранится ровно одно актуальное значение;
- **append** «список» — новое значение дописывается к датированному списку
  (принятые решения, история изменений);
- **ttl** «до конца задачи» — запись удаляется, когда пользователь начинает
  новый диалог (кнопка «Новый диалог» = конец задачи).

Конфликт решается заменой (приоритет более позднего времени записи),
каждая замена/удаление/добавление фиксируется в журнале памяти строкой
«что было → что стало» (панель «Память сессии»).

Перенос фактов задачи (WM) в долговременную — явное действие из панели
(:func:`promote`), повторный перенос обновляет запись, а не дублирует.
"""
from __future__ import annotations

import json
import threading
import time
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LTM_PATH = ROOT / "data" / "ltm.json"

CATEGORIES = ("profile", "decision", "knowledge")
CATEGORY_LABELS = {
    "profile": "Профиль",
    "decision": "Решения",
    "knowledge": "Знания",
}

POLICIES = ("latest", "append", "ttl")
POLICY_LABELS = {
    "latest": "перезапись",
    "append": "список",
    "ttl": "до конца задачи",
}

_APPEND_HINTS = ("решени", "истори", "изменени", "согласован", "журнал",
                 "лог", "log", "decision", "history", "changelog")
_TTL_HINTS = ("черновик", "временн", "tmp", "temp", "промежуточ")

MAX_ENTRIES = 100
MAX_VALUE_CHARS = 1000
JOURNAL_LIMIT = 100

_lock = threading.Lock()


def guess_policy(key: str, value: str = "") -> str:
    """Угадать политику обновления по ключу/значению (как в task-15)."""
    text = f"{key} {value}".lower()
    if any(h in text for h in _APPEND_HINTS):
        return "append"
    if any(h in text for h in _TTL_HINTS):
        return "ttl"
    return "latest"


def guess_category(key: str, value: str = "") -> str:
    """Угадать категорию записи: профиль / решение / знание."""
    text = f"{key} {value}".lower()
    decision_hints = ("реши", "отказ", "decision", "согласова", "договор",
                      "правило", "политика", " огранич")
    name_hints = ("имя", "фио", "name", "клиент", "client", "профиль",
                  "стиль", "формате", "обраща", "меня зовут", "я новичок",
                  "у меня", "мой ")
    if any(h in text for h in decision_hints):
        return "decision"
    if any(h in text for h in name_hints):
        return "profile"
    return "knowledge"


# ------------------------------------------------------------------ хранение

def _load() -> dict:
    """Прочитать data/ltm.json: {"entries": [...], "journal": [...]}."""
    if not LTM_PATH.is_file():
        return {"entries": [], "journal": []}
    try:
        data = json.loads(LTM_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"entries": [], "journal": []}
    if not isinstance(data, dict):
        return {"entries": [], "journal": []}
    return {
        "entries": data.get("entries") if isinstance(data.get("entries"), list) else [],
        "journal": data.get("journal") if isinstance(data.get("journal"), list) else [],
    }


def _save(data: dict) -> None:
    LTM_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = LTM_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    # Windows: os.replace падает, если файл открыт читателем — короткий ретрай.
    for attempt in range(3):
        try:
            tmp.replace(LTM_PATH)
            return
        except PermissionError:
            if attempt == 2:
                raise
            time.sleep(0.05)


def _journal(data: dict, action: str, key: str, old: str | None, new: str | None,
             note: str) -> None:
    data["journal"].append({
        "at": datetime.now().isoformat(timespec="seconds"),
        "action": action,          # add | overwrite | append | delete | clear | purge
        "key": key,
        "old": (old or "")[:300],
        "new": (new or "")[:300],
        "note": note[:300],
    })
    data["journal"] = data["journal"][-JOURNAL_LIMIT:]


def _norm(key: str, value: str) -> tuple[str, str]:
    return str(key).strip()[:100], str(value).strip()[:MAX_VALUE_CHARS]


def _entry_text(entry: dict) -> str:
    """Текст записи с учётом политики append (список датированных значений)."""
    if entry["policy"] == "append" and isinstance(entry.get("values"), list):
        return " ; ".join(v["value"] for v in entry["values"])
    return str(entry.get("value", ""))


# ------------------------------------------------------------------- API LTM

def list_entries() -> list[dict]:
    """Все записи LTM, старые первыми (для рендера и панели)."""
    with _lock:
        return [dict(e) for e in _load()["entries"]]


def list_journal(limit: int = JOURNAL_LIMIT) -> list[dict]:
    """Журнал изменений памяти, последние записи."""
    with _lock:
        return [dict(j) for j in _load()["journal"][-limit:]][::-1]


def upsert(category: str, key: str, value: str, *,
           policy: str | None = None, source: str = "manual") -> tuple[int, str]:
    """Записать факт в LTM: обновляет существующую запись, не дублирует.

    Возвращает (id записи, действие: add|overwrite|append).
    """
    category = category if category in CATEGORIES else guess_category(key, value)
    policy = policy if policy in POLICIES else guess_policy(key, value)
    key, value = _norm(key, value)
    if not key or not value:
        raise ValueError("Ключ и значение не могут быть пустыми.")
    now = datetime.now().isoformat(timespec="seconds")
    with _lock:
        data = _load()
        entries = data["entries"]
        action = "add"
        found = next((e for e in entries if e["key"] == key), None)
        if found is None:
            entry = {
                "id": (max((e["id"] for e in entries), default=0) + 1),
                "category": category,
                "key": key,
                "policy": policy,
                "updated_at": now,
                "source": source,
            }
            if policy == "append":
                entry["values"] = [{"value": value, "at": now}]
            else:
                entry["value"] = value
            entries.append(entry)
            _journal(data, "add", key, None, value,
                     f"LTM {CATEGORY_LABELS[category]}: {key} = {value}")
        else:
            action = "overwrite" if found["policy"] != "append" else "append"
            old = _entry_text(found)
            found["category"] = category if category else found["category"]
            found["updated_at"] = now
            found["source"] = source
            if found["policy"] == "append":
                found.setdefault("values", []).append({"value": value, "at": now})
            else:
                found["value"] = value
            _journal(data, "append" if action == "append" else "overwrite",
                     key, old, value,
                     f"LTM: {key}: {old} → {value}")
        # страховка от бесконечного роста: старые без обновлений вытесняются
        if len(entries) > MAX_ENTRIES:
            entries[:] = sorted(entries, key=lambda e: e["updated_at"])[-MAX_ENTRIES:]
        _save(data)
        return (found or entry)["id"], action


def delete_entry(entry_id: int) -> bool:
    """Удалить запись по id (кнопка ✕ в панели)."""
    with _lock:
        data = _load()
        entries = data["entries"]
        found = next((e for e in entries if e["id"] == entry_id), None)
        if found is None:
            return False
        entries.remove(found)
        _journal(data, "delete", found["key"], _entry_text(found), None,
                 f"LTM удалён: {found['key']}")
        _save(data)
        return True


def clear() -> int:
    """Полная очистка LTM (кнопка «Очистить» в панели). Возвращает число записей."""
    with _lock:
        data = _load()
        removed = len(data["entries"])
        if removed:
            _journal(data, "clear", "*", None, f"удалено записей: {removed}",
                     "LTM очищен вручную")
        data["entries"] = []
        _save(data)
        return removed


def purge_ttl() -> int:
    """Удалить ttl-записи (конец задачи = «Новый диалог»)."""
    with _lock:
        data = _load()
        ttl = [e for e in data["entries"] if e["policy"] == "ttl"]
        if ttl:
            data["entries"] = [e for e in data["entries"] if e["policy"] != "ttl"]
            _journal(data, "purge", "*", None, f"удалено ttl-записей: {len(ttl)}",
                     "новый диалог: ttl-факты ('до конца задачи') удалены")
            _save(data)
        return len(ttl)


def promote(facts: dict, *, keys: list[str] | None = None,
            remove_keys: bool = False) -> list[str]:
    """Перенести факты задачи (WM) в долговременную память.

    ``keys`` выбирает конкретные факты (None — все); ``remove_keys`` —
    удалить перенесённые из рабочей памяти сессии (это делает вызывающий
    код через memory.update_session_task_facts). Возвращает список
    перенесённых ключей.
    """
    selected = {k: v for k, v in (facts or {}).items() if not keys or k in keys}
    for k, v in selected.items():
        upsert("knowledge", k, str(v), source="promoted")
    return list(selected)


# -------------------------------------------------------------------- промпт

def render() -> str:
    """LTM -> system-сообщение (уходит в каждый запрос перед памятью задачи).

    Каждая запись — с временем записи и правилом обновления, чтобы модель
    всегда видела, какое значение актуально. Пустая память -> "".
    """
    entries = list_entries()
    if not entries:
        return ""
    lines = [
        "ДОЛГОВРЕМЕННАЯ ПАМЯТЬ (профиль пользователя, решения, знания):",
        "Учитывай это во всех ответах; у каждого факта есть время записи, "
        "актуально значение с самой поздней датой.",
    ]
    by_cat: dict[str, list[dict]] = {}
    for e in entries:
        by_cat.setdefault(e["category"], []).append(e)
    for cat in CATEGORIES:
        items = by_cat.get(cat)
        if not items:
            continue
        lines.append(f"{CATEGORY_LABELS[cat]}:")
        for e in items:
            ts = (e.get("updated_at") or "?").replace("T", " ")[:16]
            badge = f", {POLICY_LABELS[e['policy']]}" if e["policy"] != "latest" else ""
            if e["policy"] == "append" and isinstance(e.get("values"), list):
                lines.append(f"- {e['key']} (список, дополняется):")
                for v in e["values"]:
                    vat = (v.get("at") or "?").replace("T", " ")[:16]
                    lines.append(f"  · {vat} — {v['value']}")
            else:
                lines.append(f"- {e['key']}: {e.get('value', '')} "
                             f"(записано {ts}{badge})")
    return "\n".join(lines)
