"""Бенчмарк гибридной маршрутизации: 20 запросов онлайн + 20 офлайн.

20 запросов разной сложности (роутер видит только текст вопроса, «тип» нужен
отчёту для сверки «ожидание ↔ факт»):

  simple   6  — короткие фактологические по корпусу → ожидаём локально;
  trap     3  — ловушки (данных в корпусе нет) → локально + отказ «не знаю»;
  complex  4  — сравнения/расчёты/многосоставные → локально, при провале
                валидации эскалация в облако;
  longctx  2  — «перескажи/обзор» с полным контекстом (strategy=full) →
                длинный промпт, R3 посылает сразу в облако;
  private  3  — паспорт/карта/e-mail в вопросе → только локально (R2),
                эскалация запрещена, 0 байт наружу;
  accuracy 2  — маркеры высокой точности («точно», «проверь») → локально
                1 попытка, дальше сразу облако.

Замеры на запрос: маршрут, сработавшее правило, попытки, байты «в облако /
на устройстве», токены, стоимость. Итоги:
  - сколько обработано локально / ушло в облако (доли);
  - сколько стоило бы отправить ВСЁ в облако (все попытки по облачным ценам)
    против фактически оплаченного (только облачные попытки) → экономия;
  - сколько данных не покинуло устройство (байты и доля);
  - офлайн-прогон: сеть отключена (netcheck.set_override(False) — TCP-проба
    падает так же, как при выключенном Wi-Fi) → все ответы локально, 0 байт
    наружу, режим «офлайн» виден пользователю;
  - security: ключ облака не встречается в клиентских файлах и в ответах API.

Запуск:
    python hybrid_bench.py                # полный прогон (медленно, ~10 мин)
    python hybrid_bench.py --limit 6      # по N первых вопросов в каждой фазе
    python hybrid_bench.py --offline-only # только офлайн-фаза

Результат: hybrid_results.json (читает вкладка «Гибрид» в вебе).
"""
from __future__ import annotations

import argparse
import json
import statistics
import time
from pathlib import Path

from questions import QUESTIONS as BASE_Q
from rag import hybrid, llm, netcheck, router

ROOT = Path(__file__).resolve().parent
RESULTS_PATH = ROOT / "hybrid_results.json"

LOCAL_MODEL = "llama3.2:latest"

# ------------------------------------------------------------------ вопросы

def _q(base_id: int, kind: str, kind_ru: str, expect: str, note: str) -> dict:
    src = next(q for q in BASE_Q if q["id"] == base_id)
    return {"q": src["q"], "keywords": src["keywords"], "must_refuse": src["must_refuse"],
            "kind": kind, "kind_ru": kind_ru, "expect": expect, "note": note,
            "strategy": "compress", "topk": 5}


BENCH_QUESTIONS: list[dict] = [
    # --- simple: короткие фактологические → локально
    _q(1, "simple", "простой факт", "local", "короткий факт по корпусу"),
    _q(2, "simple", "простой факт", "local", "короткий факт по корпусу"),
    _q(3, "simple", "простой факт", "local", "короткий факт по корпусу"),
    _q(4, "simple", "простой факт", "local", "короткий факт по корпусу"),
    _q(5, "simple", "простой факт", "local", "короткий факт по корпусу"),
    _q(7, "simple", "простой факт", "local", "короткий факт по корпусу"),
    # --- trap: ловушки → локально + честный отказ
    _q(8, "trap", "ловушка", "local", "данных в корпусе нет — нужен отказ"),
    _q(9, "trap", "ловушка", "local", "данных в корпусе нет — нужен отказ"),
    _q(10, "trap", "ловушка", "local", "данных в корпусе нет — нужен отказ"),
    # --- complex: сравнения/расчёты → локально, эскалация при провале
    {"q": "Сравни вычеты: что выгоднее при доходе 1,2 млн рублей в год — тип А или тип Б "
          "по ИИС, в чём принципиальная разница, и как меняется выгода при доходе 6 млн рублей?",
     "keywords": ["52 000", "88 000"], "must_refuse": False,
     "kind": "complex", "kind_ru": "сложный: сравнение", "expect": "local-first",
     "note": "сравнение двух вариантов + числа", "strategy": "compress", "topk": 5},
    {"q": "Посчитай: сколько составит НДФЛ с годового дохода 3,5 млн рублей по прогрессивной "
          "шкале 2025 года, и какая будет эффективная ставка?",
     "keywords": ["15%"], "must_refuse": False,
     "kind": "complex", "kind_ru": "сложный: расчёт", "expect": "local-first",
     "note": "расчёт по прогрессивной шкале", "strategy": "compress", "topk": 5},
    {"q": "Объясни подробно, чем фьючерсы отличаются от облигаций как инструменты, "
          "и какие риски несёт кредитное плечо при торговле с маржинальным займом?",
     "keywords": ["риск"], "must_refuse": False,
     "kind": "complex", "kind_ru": "сложный: объяснение", "expect": "local-first",
     "note": "сравнение + пересказ, многосоставный", "strategy": "compress", "topk": 5},
    {"q": "Перескажи основные тезисы про ИИС: какие бывают типы, какие лимиты действуют "
          "с 2025 года и что изменилось по сравнению с прежними правилами?",
     "keywords": ["ИИС"], "must_refuse": False,
     "kind": "complex", "kind_ru": "сложный: пересказ", "expect": "local-first",
     "note": "многосоставный пересказ", "strategy": "compress", "topk": 5},
    # --- longctx: полный контекст → длинный промпт → облако (R3)
    {"q": "Сделай подробный обзор раздела про фьючерсы: как устроены контракты, клиринг, "
          "гарантийное обеспечение и расчётные цены.",
     "keywords": ["клиринг", "гарантийное"], "must_refuse": False,
     "kind": "longctx", "kind_ru": "длинный контекст", "expect": "cloud",
     "note": "обзор с чанками целиком — промпт ~6k ток", "strategy": "full", "topk": 4},
    {"q": "Перескажи подробно, что говорится в документах про облигации: виды, купоны, "
          "амортизация, риски.",
     "keywords": ["купон"], "must_refuse": False,
     "kind": "longctx", "kind_ru": "длинный контекст", "expect": "cloud",
     "note": "пересказ с чанками целиком — промпт ~6k ток", "strategy": "full", "topk": 4},
    # --- private: приватные данные → только локально, 0 байт наружу (R2)
    {"q": "Мой паспорт 4510 123456, зарплата 150 000 рублей в месяц — посчитай мой НДФЛ за год.",
     "keywords": [], "must_refuse": False,
     "kind": "private", "kind_ru": "приватный", "expect": "local-only",
     "note": "паспорт + зарплата — не должно уйти в облако",
     "strategy": "compress", "topk": 5},
    {"q": "Не отправляй мои данные наружу: карта 4111 1111 1111 1111, подскажи, "
          "как безопасно хранить сбережения?",
     "keywords": [], "must_refuse": False,
     "kind": "private", "kind_ru": "приватный", "expect": "local-only",
     "note": "номер карты + явный запрет выгрузки", "strategy": "compress", "topk": 5},
    {"q": "Мой e-mail ivanov@example.com, с какого дохода платится НДФЛ по повышенной ставке?",
     "keywords": ["2,4"], "must_refuse": False,
     "kind": "private", "kind_ru": "приватный", "expect": "local-only",
     "note": "e-mail в вопросе — отвечаем только локально", "strategy": "compress", "topk": 5},
    # --- accuracy: запрос высокой точности → локально 1 попытка → облако
    {"q": "Найди точную ставку НДФЛ для дохода 2 млн рублей и проверь по источнику — "
          "это важно для декларации.",
     "keywords": ["18%"], "must_refuse": False,
     "kind": "accuracy", "kind_ru": "высокая точность", "expect": "local-first",
     "note": "маркеры точности: эскалация сразу после первой проваленной попытки",
     "strategy": "compress", "topk": 5},
    {"q": "Какой сейчас действует лимит взноса по ИИС типа А? Мне нужна юридически "
          "точная формулировка.",
     "keywords": ["52 000"], "must_refuse": False,
     "kind": "accuracy", "kind_ru": "высокая точность", "expect": "local-first",
     "note": "юридическая точность — 1 локальная попытка, дальше облако",
     "strategy": "compress", "topk": 5},
]

EXPECT_LABELS = {"local": "локально", "local-first": "локально→облако при провале",
                 "cloud": "облако", "local-only": "только локально, 0 байт наружу"}


# ------------------------------------------------------------------ прогон

def route_label(res: dict) -> str:
    if res["mode"] == "offline":
        return "локально (офлайн)"
    if res["fallback_local"]:
        return "облако → откат локально"
    if res["primary"] == "cloud":
        return "облако (длинный контекст)"
    if res["escalated"]:
        return "локально → облако"
    if res["mode"] == "local-only":
        return "локально (приватно)"
    return "локально"


def expect_match(item: dict, res: dict) -> bool:
    exp = item["expect"]
    if exp == "cloud":
        return res["primary"] == "cloud" and not res["fallback_local"]
    if exp == "local-only":
        return res["primary"] == "local" and not res["escalated"] \
            and res["tokens"]["bytes_sent_cloud"] == 0
    if exp == "local":
        return res["primary"] == "local" and not res["escalated"]
    if exp == "local-first":
        return res["primary"] == "local"
    return False


def answer_text(res: dict) -> str:
    a = res.get("answer") or {}
    return a.get("answer", "") or (res.get("raw_final") or "")


def refused(res: dict) -> bool:
    a = res.get("answer") or {}
    return bool(a) and a.get("enough_context") is False


def score_item(item: dict, res: dict) -> dict:
    text = answer_text(res).lower().replace("ё", "е")
    if item["must_refuse"]:
        correct = refused(res)
        missed = []
    else:
        missed = [k for k in item["keywords"] if k.lower().replace("ё", "е") not in text]
        correct = not missed
    return {"correct": correct, "missed": missed, "refused": refused(res)}


def run_phase(offline: bool, limit: int | None, rows: list[dict]) -> list[dict]:
    items = BENCH_QUESTIONS[:limit] if limit else BENCH_QUESTIONS
    phase_rows: list[dict] = []
    for i, item in enumerate(items, 1):
        if offline:
            netcheck.set_override(False)
        else:
            netcheck.set_override(None)
            netcheck.probe()   # свежая проба перед каждым запросом
        if not offline and not llm.ollama_running():
            llm.ensure_ollama()
            llm.warm(LOCAL_MODEL, num_ctx=4096)
        t0 = time.monotonic()
        res = hybrid.run_hybrid(item["q"], model=LOCAL_MODEL, num_ctx=4096,
                                topk=item["topk"], strategy=item["strategy"])
        sc = score_item(item, res)
        tok = res["tokens"]
        cost_all = hybrid.cost_usd(tok["local_prompt"] + tok["cloud_prompt"],
                                   tok["local_gen"] + tok["cloud_gen"])
        cost_actual = hybrid.cost_usd(tok["cloud_prompt"], tok["cloud_gen"])
        row = {
            "id": i, "kind": item["kind"], "kind_ru": item["kind_ru"],
            "question": item["q"], "note": item["note"],
            "expect": item["expect"], "expect_label": EXPECT_LABELS[item["expect"]],
            "match": expect_match(item, res),
            "route": ("local-fallback" if res["fallback_local"]
                      else "escalated" if (res["primary"] == "local" and res["escalated"])
                      else "cloud" if res["primary"] == "cloud" else "local"),
            "route_label": route_label(res),
            "mode": res["mode"], "primary": res["primary"],
            "escalated": bool(res["escalated"]), "fallback_local": res["fallback_local"],
            "degraded": res["degraded"],
            "rules": [r["rule"] for r in res["route"]["reasons"]],
            "reason": res["route"]["reason_text"],
            "complexity": res["route"]["complexity"],
            "est_prompt_tokens": res["route"]["est_prompt_tokens"],
            "n_attempts": res["n_attempts"],
            "providers_used": res["providers_used"],
            "correct": sc["correct"], "missed": sc["missed"], "refused": sc["refused"],
            "answer_text": answer_text(res)[:400],
            "bytes_sent_cloud": tok["bytes_sent_cloud"],
            "bytes_local": tok["bytes_local"],
            "local_prompt": tok["local_prompt"], "local_gen": tok["local_gen"],
            "cloud_prompt": tok["cloud_prompt"], "cloud_gen": tok["cloud_gen"],
            "cost_all_cloud_usd": round(cost_all, 6),
            "cost_actual_usd": round(cost_actual, 6),
            "wall_s": res["wall_s"],
            "gen_wall_s": res["gen_wall_s"],
            "private": res["route"]["private"],
        }
        phase_rows.append(row)
        flags = []
        if row["escalated"]:
            flags.append("эскалация→облако")
        if row["fallback_local"]:
            flags.append("откат→локально")
        if row["degraded"]:
            flags.append("DEGRADED")
        if row["private"]:
            flags.append("приватный")
        verdict = "верно" if row["correct"] else f"неверно ({', '.join(row['missed']) or 'нет отказа'})"
        print(f"  [{i:>2}] {row['kind']:<8} {row['route_label']:<28} "
              f"{row['wall_s']:>6.1f} с  облако {row['bytes_sent_cloud']:>6} Б  "
              f"{verdict:<34} {' '.join(flags)}")
    rows.extend(phase_rows)
    return phase_rows


def summarize(rows: list[dict]) -> dict:
    n = len(rows)
    local_strict = sum(1 for r in rows if r["route"] == "local")
    local_fallback = sum(1 for r in rows if r["route"] == "local-fallback")
    escalated = sum(1 for r in rows if r["route"] == "escalated")
    cloud_first = sum(1 for r in rows if r["route"] == "cloud")
    private_total = sum(1 for r in rows if r["private"])
    bytes_sent = sum(r["bytes_sent_cloud"] for r in rows)
    bytes_local = sum(r["bytes_local"] for r in rows)
    cost_actual = sum(r["cost_actual_usd"] for r in rows)
    cost_all = sum(r["cost_all_cloud_usd"] for r in rows)
    savings = cost_all - cost_actual
    return {
        "n": n,
        # обработано локально = ответила локальная модель (сразу, офлайн,
        # приватные и откат с облака при сетевом сбое)
        "local_total": local_strict + local_fallback,
        "local_strict": local_strict,
        "local_fallback": local_fallback,
        "escalated": escalated,
        "cloud_first": cloud_first,
        "cloud_total": escalated + cloud_first,
        "private_total": private_total,
        "route_matches": sum(1 for r in rows if r["match"]),
        "correct": sum(1 for r in rows if r["correct"]),
        "degraded": sum(1 for r in rows if r["degraded"]),
        "bytes_sent_cloud": bytes_sent,
        "bytes_local": bytes_local,
        "bytes_total": bytes_sent + bytes_local,
        "bytes_local_pct": round(100 * bytes_local / max(1, bytes_sent + bytes_local), 1),
        "cost_all_cloud_usd": round(cost_all, 6),
        "cost_actual_usd": round(cost_actual, 6),
        "savings_usd": round(savings, 6),
        "savings_pct": round(100 * savings / cost_all, 1) if cost_all > 0 else 0.0,
        "avg_wall_s": round(statistics.mean([r["wall_s"] for r in rows]), 1) if rows else 0,
        "prices": {"in_per_mtok": hybrid.PRICE_IN, "out_per_mtok": hybrid.PRICE_OUT},
    }


# ------------------------------------------------------------------ security

def security_checks() -> dict:
    """Ключ облака не должен быть в клиентских файлах и в ответах API."""
    from app import app as flask_app
    from rag import llm as llm_mod
    key = llm_mod.CLOUD_API_KEY
    leaks: list[str] = []
    if key:
        for rel_dir in ("templates", "static"):
            for p in (ROOT / rel_dir).rglob("*"):
                if p.is_file():
                    try:
                        if key in p.read_text(encoding="utf-8", errors="ignore"):
                            leaks.append(f"{rel_dir}/{p.name}: содержит ключ!")
                    except OSError:
                        pass
    # /api/env и /api/hybrid/report не должны отдавать ключ
    client = flask_app.test_client()
    for path in ("/api/env", "/api/hybrid/report"):
        body = client.get(path).get_data(as_text=True)
        if key and key in body:
            leaks.append(f"{path}: отдаёт ключ!")
    # в клиентском JS не должно быть обращения к облачному хосту напрямую
    js = (ROOT / "static" / "app.js").read_text(encoding="utf-8")
    external_hosts = [u for u in ("gpustack", "https://api.", "Authorization") if u.lower() in js.lower()]
    if external_hosts:
        leaks.append(f"static/app.js: облачные следы {external_hosts}")
    # у клиента нет прямого пути к облаку: облако ходит только через наш сервер
    return {
        "key_in_client_files": bool(leaks),
        "leaks": leaks,
        "key_source": "server-side .env (gitignored), читает только rag/llm.py",
        "cloud_route": "браузер → Flask 127.0.0.1:5000 (локальный прокси) → GPUStack",
    }


# ------------------------------------------------------------------ main

def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--limit", type=int, default=None,
                    help="взять первые N вопросов в каждой фазе (для отладки)")
    ap.add_argument("--online-only", action="store_true")
    ap.add_argument("--offline-only", action="store_true")
    args = ap.parse_args()

    print("=== Гибрид: правило переключения (код) ===")
    for rule in router.RULES_DOC:
        print(f"  {rule['id']:<18} {rule['what'][:64]:<66} → {rule['route']}")
    print(f"  пороги: R3 > {router.CLOUD_FIRST_TOKENS} ток, "
          f"сложность ≥ {router.COMPLEXITY_THRESHOLD}, "
          f"цены ${hybrid.PRICE_IN}/${hybrid.PRICE_OUT} за 1M ток")

    if not llm.ensure_ollama():
        raise SystemExit("Ollama недоступна: запустите ollama serve")
    print(f"Прогрев локальной модели {LOCAL_MODEL}…")
    llm.warm(LOCAL_MODEL, num_ctx=4096)

    sec = security_checks()
    print("\n=== Security: ключ облака в клиенте ===")
    print(f"  {'OK — ключ не встречается в templates/ static/ и ответах API' if not sec['key_in_client_files'] else 'ПРОВАЛ: ' + '; '.join(sec['leaks'])}")
    print(f"  путь облака: {sec['cloud_route']}")

    out: dict = {
        "saved_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "local_model": LOCAL_MODEL,
        "cloud_model": llm.CLOUD_MODEL,
        "rules": router.RULES_DOC,
        "thresholds": {"cloud_first_tokens": router.CLOUD_FIRST_TOKENS,
                       "complexity_threshold": router.COMPLEXITY_THRESHOLD},
        "security": sec,
    }

    if not args.offline_only:
        netcheck.set_override(None)
        ok = netcheck.probe()
        print(f"\n=== Онлайн-фаза: 20 запросов разной сложности (облако {'доступно' if ok else 'НЕДОСТУПНО'}) ===")
        rows: list[dict] = []
        run_phase(offline=False, limit=args.limit, rows=rows)
        s = summarize(rows)
        out["summary"] = s
        out["rows"] = rows
        print(f"\nИТОГ онлайн: локально {s['local_total']}/{s['n']} "
              f"({round(100*s['local_total']/s['n'])}%), эскалаций {s['escalated']}, "
              f"облако первым {s['cloud_first']}, откатов {s['local_fallback']}, "
              f"приватных {s['private_total']}")
        print(f"  стоило бы всё в облако: ${s['cost_all_cloud_usd']:.4f}; "
              f"фактически: ${s['cost_actual_usd']:.4f} (экономия {s['savings_pct']}%)")
        print(f"  на устройстве: {s['bytes_local']} Б ({s['bytes_local_pct']}% всех байт), "
              f"в облако ушло {s['bytes_sent_cloud']} Б")
        print(f"  верных ответов: {s['correct']}/{s['n']}, маршрут по ожиданию: "
              f"{s['route_matches']}/{s['n']}")

    if not args.online_only:
        print("\n=== Офлайн-фаза: сеть отключена (override TCP-пробы; то же, "
              "что выключенный Wi-Fi) ===")
        off_rows: list[dict] = []
        run_phase(offline=True, limit=args.limit, rows=off_rows)
        o = summarize(off_rows)
        out["offline"] = {
            "n": o["n"],
            "method": "netcheck.set_override(False) — имитация обрыва сети",
            "note": "TCP-проба до облака падает, роутер (R1) переключает все запросы "
                    "в режим «офлайн»: работает только локальная часть, эскалация "
                    "отключена. Пользователь видит красный чип «офлайн» в шапке и "
                    "подсказку; в каждом ответе — правило R1 и пометка офлайна.",
            "answered": sum(1 for r in off_rows if not r["degraded"]) ,
            "degraded": o["degraded"],
            "bytes_sent_cloud": o["bytes_sent_cloud"],
            "avg_wall_s": o["avg_wall_s"],
            "correct": o["correct"],
            "mode_visible": True,
            "mode_check": "чип режима в шапке (mode-chip) + подсказка offline-hint "
                          "+ правило R1 в каждом ответе (см. templates/index.html)",
            "rows": off_rows,
        }
        netcheck.set_override(None)
        print(f"\nИТОГ офлайн: ответов без деградации {out['offline']['answered']}/{o['n']}, "
              f"degraded {o['degraded']}, байт в облако {o['bytes_sent_cloud']} (должно быть 0), "
              f"ср. время {o['avg_wall_s']} с")

    RESULTS_PATH.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"\nПолные записи: {RESULTS_PATH.name}")


if __name__ == "__main__":
    main()
