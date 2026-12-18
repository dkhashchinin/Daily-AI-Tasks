"""Правило переключения локально/облако — В КОДЕ, а не в промпте.

Детерминированные функции над измеримыми признаками запроса. Никакой LLM
в маршрутизации не участвует: на вход — текст вопроса, оценка размера
промпта и доступность облака, на выход — решение куда идти.

Порядок правил (первое сработавшее решает маршрут):

  R1  СЕТЬ      облако недостижимо (TCP-проба)  → только локально,
                 эскалация невозможна (режим «офлайн»)
  R2  ПРИВАТНОСТЬ  в запросе приватные данные (паспорт, карта, телефон,
                 e-mail, ИНН/СНИЛС-паттерны, слова «конфиденциально»,
                 «персональные данные», «не отправляй»…) → только локально,
                 эскалация запрещена — данные не покидают устройство
  R3  ДЛИННЫЙ КОНТЕКСТ  оценка промпта > CLOUD_FIRST_TOKENS → сразу в облако:
                 3B-модель «тонет» в длинном контексте (измерено в task-28/29).
                 При сетевом сбое на лету — откат на локальную модель.
  R4  ПО УМОЛЧАНИЮ  локальная модель первой (приватный корпус, бесплатно);
                 при провале валидации — эскалация в облако. Сколько локальных
                 ретраев пережить до эскалации — решает сложность:
                   - маркеры точности («точно», «проверь», «юридически»…)
                     → эскалация сразу после первой проваленной попытки;
                   - сложный запрос (скор >= COMPLEXITY_THRESHOLD)
                     → 1 локальный ретрай, потом облако;
                   - простой запрос → 2 локальных ретрая, потом облако.

Сложность — тоже код: длина вопроса, числа, маркеры сравнения/расчёта,
многосоставность, просьбы «объясни/перескажи/конспект». Каждое сработавшее
правило возвращается в reasons — UI показывает пользователю, почему выбран
маршрут.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field

# ---------------------------------------------------------------- пороги
CLOUD_FIRST_TOKENS = 3000   # промпт больше — локальной 3B не по зубам (R3);
                            # compress-контекст (~2.3k ток) остаётся локальным,
                            # а «чанки целиком» (4+ чанка ≈ 6k ток) уходит в облако
COMPLEXITY_THRESHOLD = 4.0  # скор, с которого запрос считается сложным (R4)

# --------------------------------------------------------------- приватность
_PRIVACY_WORDS_RE = re.compile(
    r"приват|конфиденц|персональн\w* данны|личн\w* данны|коммерческ\w* тайн|"
    r"не (?:отправляй|передавай|выгружай)|внутренн\w* (?:документ|данн)|"
    r"мой (?:паспорт|номер|сч[её]т|зарплат|доход|бюджет|портфель)|"
    r"мои (?:данные|документы|финансы|сбережени)", re.I)

_PRIVACY_STRUCT_RES: list[tuple[str, re.Pattern]] = [
    ("карта", re.compile(r"\b\d{4}[ -]?\d{4}[ -]?\d{4}[ -]?\d{4}\b")),
    ("паспорт РФ", re.compile(r"\b\d{4}\s\d{6}\b")),
    ("СНИЛС", re.compile(r"\b\d{3}-\d{3}-\d{3}\s\d{2}\b")),
    ("телефон", re.compile(r"\b(?:\+7|8)[\s(-]?\d{3}[\s)-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}\b")),
    ("e-mail", re.compile(r"\b[\w.+-]+@[\w-]+\.[\w.-]+\b")),
    ("ИНН/номер договора", re.compile(r"\b(?:инн|снилс|договор|сч[её]т)\s*№?\s*\d{8,}\b", re.I)),
]

# ----------------------------------------------------------------- сложность
_COMPARISON_RE = re.compile(r"сравн|разниц[ау]|отлич[аи]|выгоднее|лучше|или\b.*\?|против", re.I)
_CALC_RE = re.compile(r"посчита|рассчита|вычисли|сколько составит|итого|сложи|складыва|"
                      r"сумм[ауы]\b|экономи|доходность", re.I)
_SUMMARY_RE = re.compile(r"объясни|перескажи|конспект|подробн|развернут|обзор|"
                         r"суммаризир|изложи|статья|тезисы", re.I)
_ACCURACY_RE = re.compile(r"точн\w*|провер(?:ь|ьте|ка)|юридическ|важно|официальн|"
                          r"не ошиб|доскональн|консультац", re.I)
_MULTIPART_RE = re.compile(r"и также|также ?\?|,\s*а\s+также|\?\s*[а-яё]|и ?\?|1\)|2\)|а\)|б\)", re.I)
_NUM_RE = re.compile(r"\d")


def complexity_score(question: str) -> float:
    """Скор сложности 0..~10: измеримые признаки, никаких LLM."""
    q = question or ""
    score = 0.0
    over = max(0, len(q) - 80)
    score += min(3.0, over / 60.0)                 # длина
    digits = len(_NUM_RE.findall(q))
    if digits:
        score += min(2.0, (digits - 1) * 0.5)      # числа/суммы/ставки
    if _COMPARISON_RE.search(q):
        score += 2.0                               # сравнение вариантов
    if _CALC_RE.search(q):
        score += 2.0                               # расчёт
    if _SUMMARY_RE.search(q):
        score += 2.0                               # пересказ/объяснение
    if _MULTIPART_RE.search(q):
        score += 1.5                               # многосоставный
    return round(score, 1)


def privacy_hits(question: str) -> list[str]:
    """Какие приватные маркеры найдены (пусто — не приватный)."""
    hits: list[str] = []
    if _PRIVACY_WORDS_RE.search(question or ""):
        hits.append("слова о приватности/личных данных")
    for name, rx in _PRIVACY_STRUCT_RES:
        if rx.search(question or ""):
            hits.append(f"структура: {name}")
    return hits


@dataclass
class Decision:
    """Решение маршрутизатора — то, что видно и пользователю, и отчёту."""
    primary: str                 # "local" | "cloud"
    mode: str                    # "hybrid" | "offline" | "local-only" | "cloud-first"
    escalate: bool               # разрешена ли эскалация в облако при провале
    max_local_retries: int       # сколько локальных ретраев до эскалации
    complexity: float
    private: bool
    offline: bool
    est_prompt_tokens: int
    reasons: list[dict] = field(default_factory=list)  # [{rule, detail}]

    def to_dict(self) -> dict:
        return {
            "primary": self.primary, "mode": self.mode,
            "escalate": self.escalate,
            "max_local_retries": self.max_local_retries,
            "complexity": self.complexity, "private": self.private,
            "offline": self.offline, "est_prompt_tokens": self.est_prompt_tokens,
            "reasons": self.reasons, "reason_text": self.reason_text,
        }

    @property
    def reason_text(self) -> str:
        return "; ".join(r["detail"] for r in self.reasons)


def classify(question: str, est_prompt_tokens: int, cloud_ok: bool) -> Decision:
    """Порядок правил R1–R4 описан в докстринге модуля. Код = правило."""
    reasons: list[dict] = []
    score = complexity_score(question)
    priv = privacy_hits(question)
    base = dict(complexity=score, private=bool(priv), offline=not cloud_ok,
                est_prompt_tokens=est_prompt_tokens)

    # R1 — сеть: облако недостижимо → только локальная часть
    if not cloud_ok:
        reasons.append({"rule": "R1-сеть",
                        "detail": "облако/сеть недоступны — работает только локальная часть"})
        return Decision(primary="local", mode="offline", escalate=False,
                        max_local_retries=2, **base, reasons=reasons)

    # R2 — приватность: данные не покидают устройство
    if priv:
        reasons.append({"rule": "R2-приватность",
                        "detail": "в запросе приватные данные (" + "; ".join(priv) +
                                  ") — только локальная модель, эскалация запрещена"})
        return Decision(primary="local", mode="local-only", escalate=False,
                        max_local_retries=2, **base, reasons=reasons)

    # R3 — длинный контекст: сразу в облако, откат на локальную при сбое
    if est_prompt_tokens > CLOUD_FIRST_TOKENS:
        reasons.append({"rule": "R3-длинный-контекст",
                        "detail": f"контекст ~{est_prompt_tokens} ток > {CLOUD_FIRST_TOKENS} "
                                  "— локальная 3B тонет, идём сразу в облако "
                                  "(при сетевом сбое откат на локальную модель)"})
        return Decision(primary="cloud", mode="cloud-first", escalate=True,
                        max_local_retries=1, **base, reasons=reasons)

    # R4 — по умолчанию: локально первой, эскалация при провале валидации
    if _ACCURACY_RE.search(question or ""):
        reasons.append({"rule": "R4-точность",
                        "detail": "запрошена высокая точность — локально 1 попытка, "
                                  "при провале валидации сразу эскалация в облако"})
        return Decision(primary="local", mode="hybrid", escalate=True,
                        max_local_retries=0, **base, reasons=reasons)
    if score >= COMPLEXITY_THRESHOLD:
        reasons.append({"rule": "R4-сложность",
                        "detail": f"сложный запрос (скор {score}) — локально с 1 ретраем, "
                                  "при провале эскалация в облако"})
        return Decision(primary="local", mode="hybrid", escalate=True,
                        max_local_retries=1, **base, reasons=reasons)
    reasons.append({"rule": "R4-по-умолчанию",
                    "detail": f"простой запрос (скор {score}) — локальная модель с 2 ретраями, "
                              "облако только при провале валидации"})
    return Decision(primary="local", mode="hybrid", escalate=True,
                    max_local_retries=2, **base, reasons=reasons)


RULES_DOC = [
    {"id": "R1-сеть", "what": "облако недостижимо (TCP-проба, TTL 30 с)",
     "route": "только локально, эскалация отключена"},
    {"id": "R2-приватность", "what": "паспорт/карта/телефон/e-mail/ИНН, слова «конфиденциально», «персональные данные», «не отправляй»",
     "route": "только локально, эскалация запрещена — данные не покидают устройство"},
    {"id": "R3-длинный-контекст", "what": f"оценка промпта > {CLOUD_FIRST_TOKENS} токенов",
     "route": "сразу в облако (3B тонет в длинном контексте), откат на локальную при сбое сети"},
    {"id": "R4-точность", "what": "маркеры точности: «точно», «проверь», «юридически»…",
     "route": "локально 1 попытка → эскалация в облако"},
    {"id": "R4-сложность", "what": f"скор сложности >= {COMPLEXITY_THRESHOLD} (сравнение, расчёт, многосоставность)",
     "route": "локально + 1 ретрай → эскалация в облако"},
    {"id": "R4-по-умолчанию", "what": "простой запрос, контекст влезает",
     "route": "локально + до 2 ретраев → эскалация в облако при провале"},
]
