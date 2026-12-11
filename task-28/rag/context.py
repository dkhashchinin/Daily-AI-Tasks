"""Стратегии уместить найденные чанки в контекст модели.

Три режима (стратегии управления контекстом):

  full      — все найденные чанки целиком (как получилось у retrieval);
  budget    — жёсткий символьный бюджет: чанки по убыванию релевантности,
              каждый обрезается до per-chunk-лимита, лишние отбрасываются;
  compress  — экстрактивное сжатие: из каждого чанка остаются только
              предложения, релевантные вопросу (по пересечению слов с
              легким стеммингом), в исходном порядке, до лимита на чанк.

Каждая стратегия возвращает: готовый текст контекста, список «блоков»
(файл + видимый фрагмент — для валидации цитат) и статистику (символы
до/после, оценку токенов).
"""
from __future__ import annotations

import re

# Русский текст у llama-токенайзера ≈ 3.2–3.6 символа на токен; для оценки
# до запроса берём 3.2 (запас в большую сторону), точные токены даёт API.
CHARS_PER_TOKEN = 3.2

_SENT_RE = re.compile(r"(?<=[.!?…])\s+|\n+")
_NUM_RE = re.compile(r"\d")
_VOWELS = "аеёиоуыэюяaeiouy"

# Служебные слова: пересечение по ним — не признак релевантности.
STOPWORDS = frozenset("""
какая какой какие какой как что чем когда где куда почему зачем сколько
это этот эта эти тот та те они оно его её их все всё весь всю такой так
там тут здесь уже ещё еще бы ли ни ну вот если или для при же быть будет
были было есть есть нужно надо можно нельзя чтобы потому очень мой ваш
наш ихнее самое больше меньше просто только даже вообще именно
""".split())


def _stem(word: str) -> str:
    """Мини-стемминг: отсечь частые русские окончания (хватает для пересечения)."""
    w = word.lower().replace("ё", "е")
    for suf in ("ами", "ями", "иями", "ов", "ев", "ей", "ий", "ый", "ой", "ая",
                "яя", "ое", "ее", "ые", "ие", "ах", "ях", "ам", "ям", "ов",
                "уть", "ать", "ять", "ить", "ть", "ла", "ло", "ли", "л",
                "у", "ю", "а", "я", "о", "е", "ы", "и"):
        if len(w) > 4 and w.endswith(suf):
            w = w[: -len(suf)]
            break
    return w


def _terms(text: str) -> set[str]:
    out = set()
    for t in re.findall(r"[a-zа-яё0-9]+", text.lower()):
        if len(t) <= 2 or t in STOPWORDS:
            continue
        out.add(_stem(t))
    return out


def _sentences(chunk: str) -> list[str]:
    parts = [s.strip() for s in _SENT_RE.split(chunk) if s and s.strip()]
    return parts


def _score_sentence(sent: str, q_terms: set[str]) -> int:
    """Релевантность предложения вопросу: пересечение слов + бонус за числа."""
    st = _terms(sent)
    base = len(st & q_terms)
    if not base:
        return 0
    bonus = len(_NUM_RE.findall(sent))  # ставки/суммы/сроки почти всегда нужны
    return base * 10 + min(bonus, 4)


def _fit_piece(piece: str, cap: int) -> str:
    if len(piece) <= cap:
        return piece
    cut = piece[:cap]
    # резать по последнему переносу/точке, чтобы не рвать посреди слова
    for stop in ("\n", ". ", "! ", "? "):
        p = cut.rfind(stop)
        if p > cap * 0.6:
            cut = cut[: p + 1]
            break
    return cut.rstrip() + " …"


def _compress_chunk(chunk: str, question: str, per_chunk_cap: int) -> str:
    """Экстрактивное сжатие чанка: топ-предложения по релевантности вопросу."""
    q_terms = _terms(question)
    sents = _sentences(chunk)
    scored = [(i, _score_sentence(s, q_terms)) for i, s in enumerate(sents)]
    keep_idx = [i for i, sc in scored if sc > 0]
    # пока не набрали лимит символов — добавляем предложения по убыванию оценки
    order = sorted(keep_idx, key=lambda i: -dict(scored)[i])
    picked: list[int] = []
    size = 0
    for i in order:
        L = len(sents[i])
        if size + L > per_chunk_cap:
            continue
        picked.append(i)
        size += L
        if size >= per_chunk_cap:
            break
    if not picked:  # пересечения нет — берём голову чанка (в индексе это заголовок)
        return _fit_piece(chunk, per_chunk_cap)
    return "\n".join(sents[i] for i in sorted(picked))


def build_context(strategy: str, chunks: list[dict], question: str,
                  budget_chars: int = 6000, per_chunk_cap: int = 2000) -> dict:
    """Собрать контекст выбранной стратегией. Возвращает:

    {strategy, text, blocks: [{title, section, piece}], chars_before, chars_after,
     est_tokens, dropped, truncated}
    """
    blocks: list[dict] = []
    dropped = 0
    truncated = 0
    chars_before = sum(c["chars"] for c in chunks)

    if strategy == "full":
        for c in chunks:
            blocks.append({"title": c["title"], "section": c["section"],
                           "piece": c["text"]})
    elif strategy == "budget":
        used = 0
        for c in chunks:
            if used >= budget_chars:
                dropped += 1
                continue
            cap = min(per_chunk_cap, budget_chars - used)
            piece = _fit_piece(c["text"], cap)
            if len(piece) < len(c["text"]):
                truncated += 1
            blocks.append({"title": c["title"], "section": c["section"],
                           "piece": piece})
            used += len(piece)
    elif strategy == "compress":
        used = 0
        for c in chunks:
            if used >= budget_chars:
                dropped += 1
                continue
            piece = _compress_chunk(c["text"], question,
                                    min(per_chunk_cap, budget_chars - used))
            blocks.append({"title": c["title"], "section": c["section"],
                           "piece": piece})
            used += len(piece)
    else:
        raise ValueError(f"неизвестная стратегия контекста: {strategy}")

    # собранный текст: блоки с подписью файла и секции (источник виден модели)
    parts = []
    for b in blocks:
        parts.append(f"[источник: {b['title']} · {b['section']}]\n{b['piece']}")
    text = "\n\n".join(parts)
    chars_after = len(text)
    return {
        "strategy": strategy,
        "text": text,
        "blocks": blocks,
        "chars_before": chars_before,
        "chars_after": chars_after,
        "est_tokens": round(chars_after / CHARS_PER_TOKEN),
        "dropped": dropped,
        "truncated": truncated,
        "n_blocks": len(blocks),
    }
