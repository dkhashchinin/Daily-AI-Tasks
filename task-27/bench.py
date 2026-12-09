"""Бенчмарк локальной LLM через Ollama API (stdlib-only).

Замеряет: токены/сек генерации и префилла, время загрузки модели (холодный/тёплый
старт), RAM процессов Ollama во время генерации, поведение при росте контекста.

Запуск:
    python bench.py basic                  # 3 запроса разной сложности (тёплая модель)
    python bench.py load                   # холодная/тёплая загрузка
    python bench.py prompts                # короткий vs длинный промпт
    python bench.py ctx 2048 8192 32768    # развёртка по размеру контекста
    python bench.py big llama3.1:8b        # тест другой модели
    python bench.py all                    # basic + load + prompts + ctx(по умолчанию)
"""
import json
import subprocess
import sys
import threading
import time
import urllib.request

OLLAMA = "http://localhost:11434"
DEFAULT_MODEL = "llama3.2:latest"
DEFAULT_CTX_SWEEP = "2048 4096 8192 16384 32768 65536"

# Длинные абзацы для раздувания промпта (чередуются, чтобы кэш префикса не искажал замер;
# в токенах примерно 1.4–1.7 токена на слово)
FILLER = ("Город просыпался рано: трамваи скрежетали на поворотах, пекари открывали "
          "двери булочных, и запах свежего хлеба смешивался с сыростью утреннего "
          "воздуха. На площади у фонтана торговцы раскладывали овощи, спорили о ценах "
          "и улыбались первым покупателям. Школьники спешили к остановке, переговариваясь "
          "о вчерашнем матче, а старый часовщик неспешно открывал свою мастерскую, "
          "протирал стёкла и заводил механизм, который отбивал время уже вторую сотню "
          "лет. Ветер шевелил афиши на столбах, трамвайные провода гудели от ветра, "
          "и город наполнялся тем особым звуком, который есть только ранним утром — "
          "звуком тысяч мелких дел, начинающихся одновременно. ")
FILLER2 = ("В библиотеке на четвёртом этаже пахло старой бумагой и пылью. "
           "Библиотекарь Мария Сергеевна выдавала книги молча, лишь изредка "
           "поправляя очки на переносице, но каждый читатель знал: стоит спросить — "
           "и она подберёт нужный том из тысяч, расставленных по алфавиту и годам. "
           "У окна сидел студент и конспектировал историю флота, рядом девочка "
           "перелистывала сказки с картинками, а у дальней стены два пенсионера "
           "играли в шахматы, шёпотом обсуждая каждый ход. Часы на стене тикали "
           "ровно, и время здесь текло медленнее, чем на шумной улице внизу. ")
FILLER3 = ("Мастерская на окраине города работала допоздна: станки гудели, "
           "летела металлическая стружка, а мастер Пётр Ильич проверял каждое "
           "изделие на глаз и на ощупь, отказываясь ставить клеймо, пока деталь "
           "не станет идеальной. Ученики подметали пол, сортировали инструменты "
           "и слушали рассказы о том, как тридцать лет назад весь цех собрал "
           "прототип за одну ночь, когда на заводе внезапно сломался конвейер. "
           "К полуночи свет в окнах мастерской гас, но запах машинного масла "
           "оставался над улицей до самого утра. ")
FILLERS = [FILLER, FILLER2, FILLER3]


# ------------------------------------------------------------------ Ollama API

def api_post(path, payload, timeout=1800):
    req = urllib.request.Request(
        OLLAMA + path, data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def api_get(path, timeout=10):
    with urllib.request.urlopen(OLLAMA + path, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def loaded_models():
    try:
        return api_get("/api/ps").get("models", [])
    except Exception:
        return []


def unload(model):
    """Выгрузить модель из памяти (keep_alive: 0)."""
    try:
        api_post("/api/generate", {"model": model, "keep_alive": 0}, timeout=30)
    except Exception:
        pass
    for _ in range(40):
        if not loaded_models():
            return True
        time.sleep(0.25)
    return False


# ------------------------------------------------------------------ RAM

def ram_mb():
    """Суммарная приватная память всех процессов Ollama (вкл. раннер llama-server), МБ."""
    out = subprocess.run(
        ["powershell", "-NoProfile", "-Command",
         "(Get-Process | Where-Object {$_.ProcessName -like '*ollama*' "
         "-or $_.ProcessName -like 'llama-server*'} "
         "| Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB"],
        capture_output=True, text=True).stdout.strip()
    try:
        return round(float(out.replace(",", ".")), 0)
    except ValueError:
        return 0.0


class RamSampler:
    """Фоновый опрос RAM, чтобы поймать пик во время генерации."""

    def __init__(self, interval=0.25):
        self.interval = interval
        self.samples = []
        self._stop = threading.Event()
        self._t = threading.Thread(target=self._loop, daemon=True)

    def _loop(self):
        while not self._stop.is_set():
            self.samples.append(ram_mb())
            self._stop.wait(self.interval)

    def __enter__(self):
        self._t.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        self._t.join(timeout=2)

    def max_mb(self):
        return max(self.samples) if self.samples else ram_mb()


# ------------------------------------------------------------------ запрос к модели

def run_gen(model, prompt, options=None, num_predict=120, timeout=1800):
    payload = {"model": model, "prompt": prompt, "stream": False,
               "keep_alive": -1,
               "options": {"num_predict": num_predict, **(options or {})}}
    with RamSampler() as sampler:
        t0 = time.perf_counter()
        try:
            r = api_post("/api/generate", payload, timeout=timeout)
            wall = time.perf_counter() - t0
        except Exception as exc:
            wall = time.perf_counter() - t0
            ram = sampler.max_mb()
            return {"ok": False, "error": f"{type(exc).__name__}: {exc}",
                    "wall_s": round(wall, 1), "ram_max_mb": ram,
                    "prompt_tokens": 0, "gen_tokens": 0,
                    "prompt_tps": 0.0, "gen_tps": 0.0, "load_s": 0.0}
        ram = sampler.max_mb()
    load_s = r.get("load_duration", 0) / 1e9
    p_tok, p_dur = r.get("prompt_eval_count", 0), r.get("prompt_eval_duration", 0)
    g_tok, g_dur = r.get("eval_count", 0), r.get("eval_duration", 0)
    return {"ok": True,
            "wall_s": round(wall, 1),
            "load_s": round(load_s, 2),
            "prompt_tokens": p_tok,
            "prompt_tps": round(p_tok / (p_dur / 1e9), 1) if p_dur else 0.0,
            "gen_tokens": g_tok,
            "gen_tps": round(g_tok / (g_dur / 1e9), 1) if g_dur else 0.0,
            "ram_max_mb": ram,
            "reply": (r.get("response") or "").strip()[:220]}


def show(tag, m):
    if not m.get("ok"):
        print(f"[{tag}] FAIL за {m['wall_s']} c, RAM {m['ram_max_mb']} МБ: {m.get('error')}")
        return
    print(f"[{tag}] wall {m['wall_s']:>6} c | load {m['load_s']:>6} c | "
          f"prompt {m['prompt_tokens']:>6} tok @{m['prompt_tps']:>7} t/s | "
          f"gen {m['gen_tokens']:>4} tok @{m['gen_tps']:>6} t/s | "
          f"RAM {m['ram_max_mb']:>5} МБ")


def row(model, tag, m):
    return {"model": model, "test": tag, **{k: v for k, v in m.items()}}


# ------------------------------------------------------------------ фазы

def phase_basic(model):
    print(f"\n=== Фаза 1: 3 запроса разной сложности ({model}, тёплая) ===")
    tests = [
        ("1-простой (арифметика)",
         "Сколько будет 17 * 23? Ответь только числом."),
        ("2-средний (код)",
         "Напиши на Python функцию is_palindrome(s), игнорирующую регистр и пробелы, "
         "с докстрингом и примером."),
        ("3-сложный (рассуждение + код)",
         "Сравни TCP и UDP: перечисли 3 ключевых отличия, объясни, когда какой "
         "протокол выбирать, и приведи код минимального UDP-эхо-клиента на Python."),
    ]
    results = []
    for tag, prompt in tests:
        m = run_gen(model, prompt, num_predict=300)
        show(tag, m)
        print(f"    ответ: {m.get('reply', '')[:150]!r}")
        results.append(row(model, tag, m))
    return results


def phase_load(model):
    print(f"\n=== Фаза 2: время загрузки модели ({model}) ===")
    results = []
    for i in (1, 2):
        unload(model)
        time.sleep(1)
        m = run_gen(model, "Ответь одним словом: столица Франции?",
                    num_predict=8)
        show(f"холодный старт #{i}", m)
        results.append(row(model, f"cold_start_{i}", m))
    for i in (1, 2, 3):
        m = run_gen(model, "Ответь одним словом: столица Франции?",
                    num_predict=8)
        show(f"тёплый запрос #{i}", m)
        results.append(row(model, f"warm_query_{i}", m))
    ps = loaded_models()
    if ps:
        print("    ollama ps:", json.dumps(
            [{k: mm.get(k) for k in ("name", "size", "size_vram")} for mm in ps],
            ensure_ascii=False))
    return results


def phase_prompts(model, ctx=None):
    print(f"\n=== Фаза 3: короткий vs длинный промпт ({model}) ===")
    # 16k, чтобы длинные промпты не усекались дефолтным ctx=4096
    opts = {"num_ctx": ctx} if ctx else {"num_ctx": 16384}
    results = []
    m = run_gen(model, "Расскажи в двух предложениях, зачем нужны тесты в коде.",
                options=opts, num_predict=150)
    show("короткий промпт (~15 tok)", m)
    results.append(row(model, "prompt_short", m))

    for target_words in (1500, 4000):
        # абзацы ~64 слова, чередуем три разных текста против кэша префикса
        n_copies = target_words // 64 + 1
        long_prompt = " ".join(FILLERS[i % len(FILLERS)] for i in range(n_copies))
        long_prompt += ("\n\nВнимательно прочитай текст выше и ответь одной фразой: "
                        "о чём он?")
        m = run_gen(model, long_prompt, options=opts, num_predict=80)
        show(f"длинный промпт (~{target_words} слов)", m)
        results.append(row(model, f"prompt_long_{target_words}", m))
    return results


def phase_ctx(model, ctx_list):
    print(f"\n=== Фаза 4: развёртка по контексту ({model}) ===")
    print("ctx, tok | стенф. промпт ~75% ctx | результат: prefill t/s, gen t/s, RAM, FAIL?")
    results = []
    for ctx in ctx_list:
        # промпт ~75% от контекста, чтобы всё влезло без усечения;
        # абзацы чередуются, чтобы кэш префикса не ускорял следующий шаг
        target_words = int(ctx * 0.75 / 1.4)
        prompt = " ".join(FILLERS[i % len(FILLERS)] for i in range(target_words // 64 + 1))
        prompt += ("\n\nПерескажи текст выше ровно одним коротким предложением.")
        m = run_gen(model, prompt, options={"num_ctx": ctx}, num_predict=64)
        tag = f"ctx={ctx}"
        show(tag, m)
        results.append(row(model, tag, m))
    return results


def phase_big(model):
    print(f"\n=== Фаза 5: модель побольше — {model} ===")
    results = []
    # модель ещё не в памяти — первый запуск = холодный старт
    for i in (1, 2):
        if i == 2:
            unload(model)
            time.sleep(1)
        m = run_gen(model, "Сколько будет 17 * 23? Ответь только числом.",
                    num_predict=200)
        show(f"{'холодный' if i == 1 else 'повторный'} запуск", m)
        print(f"    ответ: {m.get('reply', '')[:120]!r}")
        results.append(row(model, f"{'cold' if i == 1 else 'cold2'}_start", m))
    m = run_gen(model, "Напиши на Python функцию is_palindrome(s) с докстрингом.",
                num_predict=300)
    show("средний (код)", m)
    results.append(row(model, "medium_code", m))
    m = run_gen(model, "Расскажи в двух предложениях, зачем нужны тесты в коде.",
                options={"num_ctx": 8192}, num_predict=150)
    show("короткий промпт, ctx 8192", m)
    results.append(row(model, "short_ctx8192", m))
    n_copies = 1500 // 64 + 1
    long_prompt = " ".join(FILLERS[i % len(FILLERS)] for i in range(n_copies))
    long_prompt += "\n\nВнимательно прочитай текст выше и ответь одной фразой: о чём он?"
    m = run_gen(model, long_prompt, options={"num_ctx": 8192}, num_predict=80)
    show("длинный промпт (~1500 слов, ctx 8192)", m)
    results.append(row(model, "prompt_long_1500", m))
    ps = loaded_models()
    if ps:
        print("    ollama ps:", json.dumps(
            [{k: mm.get(k) for k in ("name", "size", "size_vram")} for mm in ps],
            ensure_ascii=False))
    return results


def phase_alloc(model, ctx_list):
    """Граница аллокации: сможет ли раннер вообще стартовать с таким ctx.

    Промпт короткий — интересует только выделение KV-кэша (RAM) и сам факт запуска.
    """
    print(f"\n=== Фаза 6: граница аллокации контекста ({model}) ===")
    results = []
    for ctx in ctx_list:
        m = run_gen(model, "Ответь одним словом: столица Франции?",
                    options={"num_ctx": ctx}, num_predict=5, timeout=600)
        show(f"alloc ctx={ctx}", m)
        results.append(row(model, f"alloc_ctx{ctx}", m))
    return results


# ------------------------------------------------------------------ main

def main():
    phases = sys.argv[1].split(",") if len(sys.argv) > 1 else ["all"]
    model = DEFAULT_MODEL
    ctx_sweep = [int(x) for x in DEFAULT_CTX_SWEEP.split()]
    results = []

    for ph in phases:
        if ph == "all":
            results += phase_basic(model)
            results += phase_load(model)
            results += phase_prompts(model)
            results += phase_ctx(model, ctx_sweep)
        elif ph == "basic":
            results += phase_basic(model)
        elif ph == "load":
            results += phase_load(model)
        elif ph == "prompts":
            results += phase_prompts(model)
        elif ph == "ctx":
            ctx_list = ([int(x) for x in sys.argv[2:]] if len(sys.argv) > 2
                        else ctx_sweep)
            results += phase_ctx(model, ctx_list)
        elif ph == "ctxmodel":
            # ctx-развёртка для произвольной модели: bench.py ctxmodel <model> <ctx...>
            model2 = sys.argv[2]
            ctx_list = ([int(x) for x in sys.argv[3:]] if len(sys.argv) > 3
                        else ctx_sweep)
            results += phase_ctx(model2, ctx_list)
        elif ph == "alloc":
            model2 = sys.argv[2] if len(sys.argv) > 2 else DEFAULT_MODEL
            ctx_list = ([int(x) for x in sys.argv[3:]] if len(sys.argv) > 3
                        else [65536, 131072])
            results += phase_alloc(model2, ctx_list)
        elif ph == "big":
            model2 = sys.argv[2] if len(sys.argv) > 2 else "llama3.1:8b"
            results += phase_big(model2)
        else:
            print(f"неизвестная фаза: {ph}")
            sys.exit(2)

    if results:
        with open("bench_results.json", "a", encoding="utf-8") as f:
            for r in results:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
        print(f"\n{len(results)} записей дописаны в bench_results.json")


if __name__ == "__main__":
    main()
