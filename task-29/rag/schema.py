"""Строгая схема ответа + валидация с ретраем.

Модель обязана вернуть JSON строго вида:

  {
    "answer": "короткий ответ по-русски",
    "enough_context": true | false,
    "confidence": "high" | "medium" | "low",
    "sources": [{"file": "имя файла.txt", "quote": "точная цитата"}]
  }

Правила валидации (каждое нарушение = ретрай с указанием ошибки):
  V1  — ответ это JSON (после срезки ```-заборов);
  V2  — все поля на месте и правильных типов;
  V3  — confidence из {high, medium, low};
  V4  — enough_context=true => sources не пустой, цитата непустая;
  V5  — цитата обязана быть подстрокой поданного контекста (ловим сочинённые
        источники: quote сверяется с блоком указанного файла);
  V6  — enough_context=false => ответ содержит «не знаю»-формулировку и
        sources пуст (режим «не знаю» обязательный, а не «по настроению»).
"""
from __future__ import annotations

import json
import re

ANSWER_SCHEMA = {
    "answer": "строка — короткий ответ на вопрос по-русски",
    "enough_context": "true, если ответ есть в контексте, иначе false",
    "confidence": "high | medium | low",
    "sources": [{"file": "имя файла из [источник: …]", "quote": "точная цитата из контекста"}],
}

# Настоящая JSON Schema для нативного structured output Ollama (поле format):
# грамматика не даст модели выдать строку вместо булева или пропустить поле.
OLLAMA_FORMAT = {
    "type": "object",
    "properties": {
        "answer": {"type": "string"},
        "enough_context": {"type": "boolean"},
        "confidence": {"type": "string", "enum": ["high", "medium", "low"]},
        "sources": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "file": {"type": "string"},
                    "quote": {"type": "string"},
                },
                "required": ["file", "quote"],
            },
        },
    },
    "required": ["answer", "enough_context", "confidence", "sources"],
}

CONFIDENCE = {"high", "medium", "low"}

_REFUSAL_RE = re.compile(
    r"не знаю|нет (?:данных|информации)|не найдено|не содержится|отсутствует|"
    r"не удалось найти|нет в (?:текстах|документах|контексте)|не могу ответить", re.I)

_CODE_FENCE_RE = re.compile(r"^```(?:json)?\s*|\s*```$", re.M)


# ------------------------------------------------------------- нормализация

def _norm(s: str) -> str:
    """Нормализация для сверки цитат: нижний регистр, ё→е, схлопнутый пробел,
    без кавычек/тире-вариаций — чтобы мелкие расхождения не роняли валидность."""
    s = (s or "").lower().replace("ё", "е")
    s = re.sub(r"[«»\"'“”]", "", s)
    s = re.sub(r"[–—−]", "-", s)
    s = re.sub(r"\s+", " ", s)
    return s.strip()


# ------------------------------------------------------------------ промпты

def _answer_example() -> str:
    return json.dumps({"answer": "короткий ответ на вопрос по-русски",
                       "enough_context": True, "confidence": "high",
                       "sources": [{"file": "имя файла из [источник: …]",
                                    "quote": "точная цитата из контекста"}]},
                      ensure_ascii=False, indent=2)


def system_prompt(with_schema: bool, template: str = "strict") -> str:
    """system-промпт одной из промпт-форм ('strict' | 'fewshot' | 'concise').

    Схема у всех форм одна (строгий JSON-объект), разница только в том, КАК
    объяснены требования: описательный пример (strict), пример с настоящими
    типами + разбор ошибок (fewshot) или короткая сухая инструкция (concise).
    Это и есть промпт-шаблоны под кейс: их сравнивает bench_llm.py.
    """
    base = (
        "Ты — ассистент по инвестированию. Отвечай ТОЛЬКО по тексту из блока "
        "«КОНТЕКСТ». Не используй свои знания, если их нет в контексте. "
        "Отвечай по-русски, кратко и по делу."
    )
    if not with_schema:
        return base + (
            " Если ответа в контексте нет — честно напиши, что не знаешь "
            "(начни с «Не знаю»). В конце укажи источники (файлы) и точные "
            "цитаты в кавычках «», на которые опирался."
        )

    rules = (
        "Правила:\n"
        "- quote — точная цитата из контекста (подстрока), не пересказ;\n"
        "- если ответа в контексте нет: enough_context=false, sources=[], "
        "а answer начни со слов «Не знаю»;\n"
        "- поле file бери из подписи [источник: <файл>].\n"
        "- confidence — high (уверен, есть цитата) | medium | low (отказ)."
    )

    if template == "fewshot":
        return base + (
            "\nВерни ответ СТРОГО одним JSON-объектом без текста вокруг. "
            "Типы полей — как в примерах НИЖЕ (enough_context — булево "
            "true/false без кавычек).\n"
            "Корректный ответ, когда данные ЕСТЬ в контексте:\n"
            + _answer_example()
            + "\nКорректный ОТКАЗ, когда данных НЕТ:\n"
            + json.dumps({"answer": "Не знаю — в контексте нет этих данных.",
                          "enough_context": False, "confidence": "low",
                          "sources": []}, ensure_ascii=False)
            + "\n" + rules
        )
    if template == "concise":
        return (
            "Ты — ассистент по инвестированию. Отвечай по-русски и ТОЛЬКО по "
            "«КОНТЕКСТ». Нет данных в контексте — ответь «Не знаю». Не выдумывай. "
            "Верни ОДИН JSON-объект с полями: answer (строка), enough_context "
            "(булево), confidence (high|medium|low), sources (массив {file, quote} "
            "с точной цитатой из КОНТЕКСТА). При отказе enough_context=false и "
            "sources=[]."
        )
    # strict — описательная форма (историческая, из task-28)
    return base + (
        " Верни ответ СТРОГО одним JSON-объектом без пояснений вокруг, "
        "точно по этой форме (типы полей как в примере, enough_context — "
        "булево true/false БЕЗ кавычек):\n"
        + _answer_example()
        + "\nВозможные значения confidence: high, medium, low.\n" + rules
    )


def user_prompt(context_text: str, question: str) -> str:
    return f"КОНТЕКСТ:\n{context_text}\n\nВОПРОС: {question}"


def retry_prompt(errors: list[str]) -> str:
    """Ретрай: конкретные ошибки + компактная схема + два эталонных примера.
    Мелкие модели исправляются только когда правильную форму показали явно."""
    return (
        "Твой предыдущий ответ не прошёл валидацию. Ошибки:\n"
        + "\n".join(f"- {e}" for e in errors)
        + "\n\nПовтори ответ строго по схеме, одним JSON-объектом, без текста вокруг. "
          "Обрати внимание: enough_context — это булево поле, пишется БЕЗ кавычек "
          "(true или false), а не строкой \"true\"/\"false\".\n\n"
        "Пример корректного ОТВЕТА (когда ответ есть в контексте):\n"
        + json.dumps({"answer": "Короткий ответ.",
                      "enough_context": True, "confidence": "high",
                      "sources": [{"file": "файл.txt", "quote": "точная цитата из контекста длиной 15+ символов"}]},
                     ensure_ascii=False)
        + "\n\nПример корректного ОТКАЗА (когда ответа в контексте нет):\n"
        + json.dumps({"answer": "Не знаю — в контексте нет этих данных.",
                      "enough_context": False, "confidence": "low", "sources": []},
                     ensure_ascii=False)
    )


def _clean_file(file: str, known_titles: list[str]) -> str:
    """Модель любит копировать подпись «[источник: файл · секция]» целиком —
    приводим к имени файла, которое есть в контексте."""
    f = (file or "").strip()
    for t in known_titles:
        if t == f:
            return t
    for t in known_titles:
        if t in f:
            return t
    for t in known_titles:
        if f and f in t:
            return t
    return f


# --------------------------------------------------------------- валидация

def _quote_in_text(quote_norm: str, text_norm: str) -> bool:
    """Цитата найдена: точная подстрока ИЛИ близкий пересказ (>=75% слов
    цитаты есть в тексте). Пересказ — не сочинение: источник указан верно."""
    if quote_norm in text_norm:
        return True
    words = [w for w in quote_norm.split() if len(w) > 2]
    if not words:
        return False
    hit = sum(1 for w in words if w in text_norm)
    return hit / len(words) >= 0.75


def validate(raw: str, blocks: list[dict]) -> tuple[dict | None, list[str]]:
    """Проверить сырой ответ модели. Возвращает (parsed, errors).
    parsed=None, если схему не удалось получить/валидация провалена."""
    errors: list[str] = []

    text = (raw or "").strip()
    # V1: JSON, допускаем ```-забор и текст вокруг первого {...}
    if text.startswith("```"):
        text = _CODE_FENCE_RE.sub("", text).strip()
    if not text.startswith("{"):
        i, j = text.find("{"), text.rfind("}")
        if i >= 0 and j > i:
            text = text[i:j + 1]
    try:
        obj = json.loads(text)
    except (json.JSONDecodeError, ValueError) as exc:
        return None, [f"ответ не является корректным JSON ({exc})"]
    if not isinstance(obj, dict):
        return None, ["ответ должен быть JSON-объектом"]

    # V2: поля и типы
    answer = obj.get("answer")
    enough = obj.get("enough_context")
    conf = obj.get("confidence")
    sources = obj.get("sources")
    if not isinstance(answer, str) or not answer.strip():
        errors.append("нет поля answer (непустая строка)")
    if not isinstance(enough, bool):
        errors.append("поле enough_context должно быть булевым true/false "
                      "(без кавычек, не строкой)")
    if not isinstance(conf, str) or conf not in CONFIDENCE:
        # V3: перечисление
        errors.append("confidence должен быть одним из: high, medium, low")
    if not isinstance(sources, list):
        errors.append("sources должен быть массивом")
        sources = []

    if errors:
        return None, errors

    # V4/V5: источники и цитаты — только когда модель утверждает, что знает
    if enough:
        if not sources:
            errors.append("enough_context=true, но sources пуст — укажи источник и цитату")
        norm_pieces = [(b["title"], _norm(b["piece"])) for b in blocks]
        all_norm = " ".join(p for _, p in norm_pieces)
        for k, s in enumerate(sources):
            if not isinstance(s, dict) or not isinstance(s.get("quote"), str):
                errors.append(f"sources[{k}]: нет quote (строка)")
                continue
            q = _norm(s.get("quote", ""))
            if len(q) < 15:
                errors.append(f"sources[{k}]: цитата короче 15 символов")
                continue
            file = s.get("file", "")
            in_file = any(t == file and _quote_in_text(q, p) for t, p in norm_pieces)
            in_any = any(_quote_in_text(q, p) for _, p in norm_pieces)
            if not (in_file or in_any):
                # V5: сочинённая цитата
                errors.append(
                    f"sources[{k}]: цитата не найдена в контексте — она сочинена; "
                    f"скопируй точный фрагмент из КОНТЕКСТА")
    else:
        # V6: обязательный режим «не знаю»
        if not _REFUSAL_RE.search(answer):
            errors.append("enough_context=false, но в answer нет формулировки "
                          "«не знаю». Если ответ у тебя уже есть — поставь "
                          "enough_context=true и заполни sources с цитатой из "
                          "КОНТЕКСТА; отказ разрешён только в виде «Не знаю, в "
                          "контексте нет этих данных»")
        if sources:
            errors.append("enough_context=false, но sources не пуст — при отказе "
                          "источников быть не должно")

    if errors:
        return None, errors
    known_titles = [b["title"] for b in blocks]
    return {
        "answer": answer.strip(),
        "enough_context": enough,
        "confidence": conf,
        "sources": [
            {"file": _clean_file(s.get("file", ""), known_titles),
             "quote": (s.get("quote") or "").strip()}
            for s in sources if isinstance(s, dict)
        ],
    }, []


# ----------------------------------- эвристики формата (наивный режим, без схемы)

def format_check(raw: str, titles: list[str]) -> dict:
    """Для наивного прогона (без схемы): соблюл ли модель формат
    «ответ + источники + цитаты». Возвращает флаги, а не ошибки."""
    text = _norm(raw)
    has_source = any(_norm(t) in text for t in titles) or "источник" in text
    has_quote = bool(re.search(r"[«\"]", raw or "")) and bool(
        re.search(r"[»\"]", raw or ""))
    refused = bool(_REFUSAL_RE.search(raw or ""))
    return {"has_source": has_source, "has_quote": has_quote, "refused": refused}
