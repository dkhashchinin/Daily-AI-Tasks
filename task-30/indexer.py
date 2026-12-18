"""Пайплайн индексации документов: collect -> chunk -> embed -> save.

Перенесён из task-21 (app/indexer.py) как есть, чтобы панель «Индекс»
веб-чата могла пересобирать корпус в task-28 без внешних зависимостей.
Корпус — только файлы, загруженные пользователем через веб-панель
(data/uploads/); файлы проекта в индекс не попадают.

Две стратегии нарезки (обе сохраняются как отдельные JSON-индексы):
  fixed       — по фиксированному размеру (наивный срез по символам);
  structural  — по структуре: в Python — модуль/docstring/class/function
                (с вложенными def по AST), в Markdown — по заголовкам,
                в остальном тексте — по блокам.

Каждый чанк получает метаданные: chunk_id, source (файл), title (имя файла),
section (модуль/class/func/заголовок), part (часть при суб-нарезке), chars.

Эмбеддинги — детерминированные hash n-gram (unigram+bigram) в EMBED_DIM
измерений с L2-нормализацией; поиск — косинусная близость. Только stdlib.

Результаты:
  data/index/index_fixed.json
  data/index/index_structural.json
  data/index/comparison.json  — структурное сравнение двух стратегий
"""
from __future__ import annotations

import ast
import bisect
import hashlib
import json
import math
import re
import threading
from collections import Counter
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent
INDEX_DIR = ROOT / "data" / "index"
UPLOAD_DIR = ROOT / "data" / "uploads"

FIXED_CHUNK_SIZE = 1000      # символов на чанк (фиксированная нарезка)
MAX_STRUCTURAL = 5000        # порог суб-нарезки больших структурных единиц
EMBED_DIM = 512
EMBED_NAME = "hash-ngram-512"
CHARS_PER_PAGE = 4500

ALLOWED_UPLOAD_EXTS = {
    "", ".py", ".md", ".markdown", ".txt", ".rst", ".text", ".csv", ".tsv",
    ".json", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".html",
    ".htm", ".xml", ".log", ".sql", ".sh", ".bat", ".ps1", ".js", ".jsx",
    ".ts", ".tsx", ".css", ".env", ".example",
}
MAX_UPLOAD_BYTES = 3 * 1024 * 1024
CODE_EXTS = {".py", ".js", ".jsx", ".ts", ".tsx", ".sql", ".sh", ".bat", ".ps1", ".css"}

DEF_RE = re.compile(r"^(\s*)(async\s+)?(def|class)\b")
HEADING_RE = re.compile(r"^#{1,6}\s+\S")
LIST_ITEM_RE = re.compile(r"^\s*(?:[-*+]|\d{1,3}[.)])\s+")
TABLE_ROW_RE = re.compile(r"^\s*\|")
SIGNATURE_RE = re.compile(r"^\s*(?:async\s+)?(?:def|class)\b.*:\s*(?:#.*)?$")
DECORATOR_RE = re.compile(r"^\s*@\S")
# Чистая граница «предложения»: последний символ строки из этого набора
# означает, что мысль/выражение на границе чанка завершена.
CLEAN_END_CHARS = set(".?!…\"':}])»")

_lock = threading.RLock()
_index_cache: dict[str, dict] = {}


# ------------------------------------------------------------------ documents

def _iter_doc_files() -> list[Path]:
    """Корпус = только файлы, загруженные пользователем (data/uploads/)."""
    if not UPLOAD_DIR.is_dir():
        return []
    return sorted(p for p in UPLOAD_DIR.iterdir() if p.is_file())


def _decode_bytes(content: bytes) -> str:
    """Декодер с fallback'ами: UTF-8 (с BOM) -> cp1251 (ANSI Windows) -> latin-1.

    Windows-текстовики часто сохраняются в ANSI (cp1251); без fallback'а
    кириллица превращалась бы в ромбики U+FFFD.
    """
    try:
        return content.decode("utf-8-sig")
    except UnicodeDecodeError:
        pass
    try:
        return content.decode("cp1251")
    except UnicodeDecodeError:
        return content.decode("latin-1")


def add_upload(filename: str, content: bytes) -> str:
    """Сохранить загруженный из веба файл в data/uploads/ и вернуть путь
    относительно корня проекта (он попадёт в корпус при пересборке)."""
    name = Path(filename).name.replace("\\", "_").strip()
    if not name:
        raise ValueError("пустое имя файла")
    if len(content) > MAX_UPLOAD_BYTES:
        raise ValueError(f"файл больше {MAX_UPLOAD_BYTES // (1024 * 1024)} МБ")
    if Path(name).suffix.lower() not in ALLOWED_UPLOAD_EXTS:
        raise ValueError(
            "нужен текстовый файл (.py .md .txt .csv .json и др.) — "
            "бинарные форматы не поддерживаются"
        )
    text = _decode_bytes(content)
    if not text.strip():
        raise ValueError("файл пустой")
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    stem, ext = Path(name).stem, Path(name).suffix
    target = UPLOAD_DIR / name
    i = 1
    while target.exists():
        target = UPLOAD_DIR / f"{stem}_{i}{ext}"
        i += 1
    target.write_bytes(content)
    return f"uploads/{target.name}"


def remove_upload(name: str) -> None:
    """Удалить загруженный файл (только из data/uploads/)."""
    clean = Path(name).name
    if not clean or clean != name:
        raise ValueError("некорректное имя файла")
    path = UPLOAD_DIR / clean
    if not path.is_file():
        raise FileNotFoundError("файл не найден в uploads")
    path.unlink()


def list_uploads() -> list[dict]:
    if not UPLOAD_DIR.is_dir():
        return []
    return [
        {"name": p.name,
         "chars": len(_decode_bytes(p.read_bytes())) if p.is_file() else 0}
        for p in sorted(UPLOAD_DIR.iterdir())
        if p.is_file()
    ]


def collect_documents() -> list[dict]:
    """Собрать набор документов (файл -> текст) для индексации."""
    docs = []
    for path in _iter_doc_files():
        try:
            text = _decode_bytes(path.read_bytes())
        except OSError:
            continue
        if not text.strip():
            continue
        rel = path.relative_to(ROOT).as_posix()
        kind = "code" if path.suffix.lower() in CODE_EXTS else "prose"
        docs.append({
            "path": rel,
            "title": path.name,
            "kind": kind,
            "chars": len(text),
            "lines": text.count("\n") + 1,
            "text": text,
        })
    return docs


# ------------------------------------------------------------------ chunking

def chunk_fixed(text: str, size: int = FIXED_CHUNK_SIZE) -> list[str]:
    """Наивная нарезка по фиксированному размеру: срез по символам без
    учёта структуры. Именно поэтому и рвёт предложения/функции/списки."""
    return [text[i:i + size] for i in range(0, len(text), size)]


def _split_long(text: str, section: str, out: list[tuple[str, str]]) -> None:
    """Кусок текста больше MAX_STRUCTURAL -> части, режем по пустой строке,
    затем по переносу, затем жёстко по лимиту."""
    if len(text) <= MAX_STRUCTURAL:
        if text.strip():
            out.append((section, text))
        return
    rest = text
    while len(rest) > MAX_STRUCTURAL:
        window = rest[:MAX_STRUCTURAL]
        cut = window.rfind("\n\n")
        if cut < MAX_STRUCTURAL // 2:
            cut = window.rfind("\n")
        if cut < MAX_STRUCTURAL // 2:
            cut = MAX_STRUCTURAL
        out.append((section, rest[:cut]))
        rest = rest[cut:].lstrip("\n")
    if rest.strip():
        out.append((section, rest))


def _emit_group(lines: list[str], start: int, end: int, section: str,
                out: list[tuple[str, str]]) -> None:
    if start <= end:
        _split_long("".join(lines[start - 1:end]), section, out)


def _is_def(node: ast.AST) -> bool:
    return isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))


def _node_text(node: ast.AST, lines: list[str]) -> str:
    return "".join(lines[_node_start(node) - 1:node.end_lineno])


def _node_start(node: ast.AST) -> int:
    """Начало блока с учётом декораторов (у FunctionDef lineno — строка def,
    декораторы в диапазоне узла не входят)."""
    starts = [node.lineno] + [d.lineno for d in getattr(node, "decorator_list", [])]
    return min(starts)


def _docstring_end(node: ast.AST, lines: list[str]) -> int:
    """Номер строки (1-based), на которой заканчивается docstring; 0 — нет."""
    body = node.body
    if body and isinstance(body[0], ast.Expr):
        value = body[0].value
        if isinstance(value, ast.Constant) and isinstance(value.value, str):
            return value.end_lineno or body[0].end_lineno
    return 0


def _emit_def(node: ast.AST, section: str, lines: list[str], out: list[tuple]) -> None:
    """Разложить def/class: сигнатура+docstring, вложенные def, тело кусками."""
    start, end = _node_start(node), node.end_lineno
    block = "".join(lines[start - 1:end])
    if len(block) <= MAX_STRUCTURAL:
        out.append((section, block))
        return
    # Голова: сигнатура + docstring — контекст для всего, что дальше.
    doc_end = _docstring_end(node, lines)
    head_end = doc_end if doc_end else start
    _emit_group(lines, start, head_end, section, out)
    # Тело: вложенные структуры рекурсивно, остальное — последовательными
    # кусками (это и есть «кусок кода без сигнатуры» для метрик).
    group_start = head_end + 1
    for child in node.body:
        if _is_def(child):
            if group_start < _node_start(child):
                _emit_group(lines, group_start, _node_start(child) - 1, section, out)
            _emit_def(child, f"{section}.{child.name}", lines, out)
            group_start = child.end_lineno + 1
    if group_start <= end:
        _emit_group(lines, group_start, end, section, out)


def chunk_python(text: str) -> list[tuple[str, str]] | None:
    """Структурная нарезка Python-файла по AST: (section, text) в порядке файла.

    Возвращает None, если файл не парсится (тогда вызывающий решает, как деградировать).
    """
    try:
        tree = ast.parse(text)
    except (SyntaxError, ValueError):
        return None
    lines = text.splitlines(keepends=True)
    out: list[tuple] = []
    group_start = 1

    def flush_group(end_line: int) -> None:
        nonlocal group_start
        if group_start <= end_line:
            _emit_group(lines, group_start, end_line, "module", out)
        group_start = end_line + 1

    for node in tree.body:
        if _is_def(node):
            flush_group(_node_start(node) - 1)
            _emit_def(node, node.name, lines, out)
            group_start = node.end_lineno + 1
    if group_start <= len(lines):
        _emit_group(lines, group_start, len(lines), "module", out)
    return out or None


def chunk_markdown(text: str) -> list[tuple[str, str]]:
    """Структурная нарезка по заголовкам; большая секция делится на части."""
    out: list[tuple[str, str]] = []
    heading, buf = None, []

    def flush() -> None:
        nonlocal buf
        if not buf:
            return
        block = "".join(buf).strip("\n")
        buf = []
        if not block.strip():
            return
        if len(block) <= MAX_STRUCTURAL:
            out.append((heading or "text", block))
            return
        # Делим по абзацам, накапливая до MAX_STRUCTURAL.
        part: list[str] = []
        part_len = 0
        for para in re.split(r"\n{2,}", block):
            if len(para) + 2 > MAX_STRUCTURAL:
                if part:
                    out.append((heading or "text", "".join(part).strip("\n")))
                    part = []
                _split_long(para, heading or "text", out)
                continue
            if part and part_len + len(para) + 2 > MAX_STRUCTURAL:
                label = heading or "text"
                out.append((label, "".join(part).strip("\n")))
                part, part_len = [], 0
            part.append(para)
            part_len += len(para) + 2
        if part:
            label = heading or "text"
            out.append((label, "".join(part).strip("\n")))

    for line in text.splitlines(keepends=True):
        if HEADING_RE.match(line) and not line.lstrip().startswith("#!"):
            flush()
            heading = line.lstrip("#").strip()
            buf = [line]
        else:
            buf.append(line)
    flush()
    return out


def chunk_plain(text: str, limit: int = MAX_STRUCTURAL) -> list[tuple[str, str]]:
    """Нарезка произвольного текста по пустым строкам до лимита размера."""
    out: list[tuple[str, str]] = []
    part: list[str] = []
    part_len = 0
    for para in re.split(r"\n{2,}", text):
        if len(para) + 2 > limit:
            if part:
                out.append(("text", "".join(part).strip("\n")))
                part = []
            _split_long(para, "text", out)
            continue
        if part and part_len + len(para) + 2 > limit:
            out.append(("text", "".join(part).strip("\n")))
            part, part_len = [], 0
        part.append(para)
        part_len += len(para) + 2
    if part:
        out.append(("text", "".join(part).strip("\n")))
    return out


def chunk_structural(doc: dict) -> list[tuple[str, str]]:
    if doc["kind"] == "code":
        segs = chunk_python(doc["text"])
        if segs is None:
            return chunk_plain(doc["text"])
        return segs
    if doc["text"].lstrip().startswith(("#", "---")) or HEADING_RE.search(doc["text"], 0):
        segs = chunk_markdown(doc["text"])
        if segs:
            return segs
    return chunk_plain(doc["text"])


# ----------------------------------------------------------------- metrics

def _line_offsets(text: str) -> list[int]:
    offsets = [0]
    for i, ch in enumerate(text):
        if ch == "\n":
            offsets.append(i + 1)
    return offsets


def analyze_chunks(chunks: list[str], kind: str) -> list[dict]:
    """Посчитать на каждого чанка флаги качества нарезки.

    Флаги:
      sentence  — граница чанка рвёт предложение (последняя строка не
                  завершена: не точка/знак/закрытие выражения);
      function  — граница внутри def/class (чанк начинается или заканчивается
                  в теле функции/класса, оторванного от сигнатуры);
      list      — граница внутри списка или таблицы (маркер/строка «|»
                  продолжается в соседнем чанке);
      no_context — чанк без контекста: начинается с «воздуха» (отступ,
                  продолжение списка) либо заканчивается головым заголовком/
                  сигнатурой, чьё тело ушло в следующий чанк.
    Последний чанк файла не считается «обрезанным» (это EOF, а не срез).
    """
    full = "".join(chunks)
    lines = full.splitlines(keepends=True)
    n_lines = len(lines)
    if not n_lines:
        return [{} for _ in chunks]

    # К какой строке (0-based) начинается каждый чанк в full.
    chunk_starts = []
    pos = 0
    for c in chunks:
        chunk_starts.append(pos)
        pos += len(c)
    # Оффсеты начала каждой строки в full (для сопоставления границ со строками).
    offs = _line_offsets(full)

    # Пространны def-блоки: (start_line, end_line), 0-based, включительно.
    # Конец блока — последняя НЕНУЛЕВАЯ строка (хвост из пустых строк за
    # функцией не считается её телом).
    def_spans: list[tuple[int, int]] = []
    stack: list[tuple[int, int]] = []  # (indent, start_line)
    last_nb = -1
    for idx, line in enumerate(lines):
        stripped = line.strip()
        if not stripped:
            continue
        indent = len(line) - len(line.lstrip())
        while stack and indent <= stack[-1][0]:
            indent_top, start = stack.pop()
            def_spans.append((start, last_nb))
        if DEF_RE.match(line):
            stack.append((indent, idx))
        last_nb = idx
    for indent_top, start in stack:
        def_spans.append((start, last_nb))

    # Строки сигнатур def/class (и их декораторы): граница, пришедшаяся
    # ровно на такую строку, — чистая (вложенная структура не разрезана,
    # внешний класс/функция продолжается в следующем чанке).
    sig_lines = set()
    for idx, line in enumerate(lines):
        if DEF_RE.match(line):
            sig_lines.add(idx)
            j = idx - 1
            while j >= 0 and DECORATOR_RE.match(lines[j]):
                sig_lines.add(j)
                j -= 1

    # Пространные списки и таблицы (последовательные строки одного вида).
    def spans_of(matcher) -> list[tuple[int, int]]:
        result = []
        start = None
        for idx, line in enumerate(lines):
            if matcher(line):
                if start is None:
                    start = idx
            elif start is not None:
                result.append((start, idx - 1))
                start = None
        if start is not None:
            result.append((start, n_lines - 1))
        return result

    list_spans = spans_of(lambda l: bool(LIST_ITEM_RE.match(l)))
    table_spans = spans_of(lambda l: bool(TABLE_ROW_RE.match(l)))

    def in_span(b: int, spans) -> bool:
        return any(s < b <= e for s, e in spans)

    # Границы: для чанка ci>0 — строка с первым НЕНУЛЕВЫМ символом чанка
    # (ведущие пустые строки не означают разрыв структуры).
    boundaries: dict[int, int] = {}
    for ci in range(1, len(chunks)):
        b = bisect.bisect_left(offs, chunk_starts[ci])
        while b < n_lines and not lines[b].strip():
            b += 1
        if b < n_lines:
            boundaries[ci] = b

    flags = [
        {"sentence": False, "function": False, "list": False, "no_context": None}
        for _ in chunks
    ]

    def first_last_lines(ci: int):
        c = chunks[ci]
        c_lines = [l for l in c.splitlines() if l.strip()]
        return (c_lines[0] if c_lines else "", c_lines[-1] if c_lines else "")

    # 1) Обрывы на границах между чанками.
    for ci, b in boundaries.items():
        prev, cur = ci - 1, ci
        if in_span(b, def_spans) and b not in sig_lines:
            flags[prev]["function"] = True
            flags[cur]["function"] = True
        if in_span(b, list_spans) or in_span(b, table_spans):
            flags[prev]["list"] = True
            flags[cur]["list"] = True
        last = first_last_lines(prev)[1]
        if last and last.rstrip()[-1] not in CLEAN_END_CHARS:
            flags[prev]["sentence"] = True

    # 2) Отсутствие контекста.
    for ci, c in enumerate(chunks):
        fl = first_last_lines(ci)
        if not fl[0]:
            continue
        first, last = fl
        reasons = []
        starts_indented = first != first.lstrip()
        def_open_at_start = False
        if ci > 0 and ci in boundaries:
            b = boundaries[ci]
            def_open_at_start = in_span(b, def_spans) and b not in sig_lines
        if starts_indented or def_open_at_start or (
            kind != "code" and bool(LIST_ITEM_RE.match(first))
        ):
            reasons.append("start")
        if ci < len(chunks) - 1 and (
            HEADING_RE.match(last) or
            SIGNATURE_RE.match(last) or
            DECORATOR_RE.match(last)
        ):
            reasons.append("end")
        if reasons:
            flags[ci]["no_context"] = "+".join(reasons)
    return flags


def strategy_stats(chunks: list[dict]) -> dict:
    """Агрегированные метрики по стратегии (все чанки всех файлов)."""
    sizes = [c["chars"] for c in chunks]
    total = sum(sizes)
    agg = {
        "chunks": len(chunks),
        "chars_total": total,
        "chars_min": min(sizes) if sizes else 0,
        "chars_avg": round(total / len(sizes)) if sizes else 0,
        "chars_max": max(sizes) if sizes else 0,
        "pages_est": round(total / CHARS_PER_PAGE, 1),
        "broken_sentence": sum(1 for c in chunks if c["flags"]["sentence"]),
        "broken_function": sum(1 for c in chunks if c["flags"]["function"]),
        "broken_list_or_table": sum(1 for c in chunks if c["flags"]["list"]),
        "no_context": sum(1 for c in chunks if c["flags"]["no_context"]),
        "no_context_start": sum(
            1 for c in chunks
            if c["flags"]["no_context"] and "start" in c["flags"]["no_context"]
        ),
        "no_context_heading_without_body": sum(
            1 for c in chunks
            if c["flags"]["no_context"] and "end" in c["flags"]["no_context"]
        ),
    }
    return agg


# ------------------------------------------------------------------ embedding

_TOKEN_RE = re.compile(r"[a-zа-яё0-9_]+")


def _tokenize(text: str) -> list[str]:
    return _TOKEN_RE.findall(text.lower())


def embed(text: str) -> list[float]:
    """Детерминированный hash n-gram эмбеддинг (uni+bi-граммы, подписанный
    хеш-индекс, L2-нормализация). Векторы косинусно сравнимы между собой."""
    v = [0.0] * EMBED_DIM
    tokens = _tokenize(text)
    grams = tokens + [f"{a}_{b}" for a, b in zip(tokens, tokens[1:])]
    for gram, count in Counter(grams).items():
        h = int(hashlib.md5(gram.encode("utf-8")).hexdigest(), 16)
        idx = h % EMBED_DIM
        sign = 1.0 if (h >> 16) & 1 == 0 else -1.0
        v[idx] += sign * count
    norm = math.sqrt(sum(x * x for x in v))
    if norm > 0:
        v = [x / norm for x in v]
    return v


def _quant(v: list[float]) -> list[float]:
    return [round(x, 5) for x in v]


def cosine(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b))


# ------------------------------------------------------------------- pipeline

def _fixed_sections(text: str) -> list[tuple[int, str]]:
    """(offset, заголовок) для строк-сигнатур/заголовков — чтобы дать фиксированному
    чанку section: ближайший заголовок, стоящий до его начала."""
    marks: list[tuple[int, str]] = []
    off = 0
    for line in text.splitlines(keepends=True):
        if SIGNATURE_RE.match(line):
            marks.append((off, line.strip()))
        elif HEADING_RE.match(line):
            marks.append((off, line.strip().lstrip("#").strip()))
        off += len(line)
    return marks


def build_strategy(documents: list[dict], strategy: str) -> dict:
    chunks = []
    seq = 0
    for doc in documents:
        text = doc["text"]
        rel = doc["path"]
        if strategy == "fixed":
            pieces = chunk_fixed(text)
            marks = _fixed_sections(text)
            sections = []
            for start in range(0, len(text), FIXED_CHUNK_SIZE):
                label = "module"
                for off, heading in marks:
                    if off <= start:
                        label = heading
                    else:
                        break
                sections.append(label)
        else:
            segs = chunk_structural(doc) or []
            sections = [s for s, _ in segs]
            pieces = [p for _, p in segs]
        flags = analyze_chunks(pieces, doc["kind"])
        for section, piece, fl in zip(sections, pieces, flags):
            seq += 1
            body = piece.strip("\n")
            if not body.strip():
                continue
            cid = f"{strategy}-{seq:05d}"
            embed_text = f"{doc['path']} {section}\n{body}"
            chunks.append({
                "chunk_id": cid,
                "strategy": strategy,
                "source": rel,
                "title": doc["title"],
                "section": section,
                "chars": len(body),
                "flags": fl,
                "vector": _quant(embed(embed_text)),
                "text": body,
            })
    return {
        "strategy": strategy,
        "embedding": EMBED_NAME,
        "dim": EMBED_DIM,
        "built_at": datetime.now().isoformat(timespec="seconds"),
        "parameters": {
            "fixed_chunk_size": FIXED_CHUNK_SIZE,
            "max_structural": MAX_STRUCTURAL,
            "embed_dim": EMBED_DIM,
        },
        "documents": [
            {"path": d["path"], "title": d["title"], "kind": d["kind"],
             "chars": d["chars"], "lines": d["lines"]}
            for d in documents
        ],
        "stats": strategy_stats(chunks),
        "chunks": chunks,
    }


def build_index() -> dict:
    """Полный прогон пайплайна: обе стратегии + сравнение, сохранение в JSON.

    Корпус — только data/uploads/; пустой корпус даёт пустой (но валидный)
    индекс, чтобы веб-панель честно показывала «файлов нет».
    """
    with _lock:
        documents = collect_documents()
        fixed = build_strategy(documents, "fixed")
        structural = build_strategy(documents, "structural")
        comparison = {
            "built_at": fixed["built_at"],
            "documents": [
                {"path": d["path"], "kind": d["kind"], "chars": d["chars"]}
                for d in documents
            ],
            "corpus": {
                "files": len(documents),
                "chars": sum(d["chars"] for d in documents),
                "pages_est": round(sum(d["chars"] for d in documents) / CHARS_PER_PAGE, 1),
            },
            "corpus_fingerprint": corpus_fingerprint(),
            "strategies": {
                "fixed": fixed["stats"],
                "structural": structural["stats"],
            },
            "notes": {
                "broken_sentence": "граница чанка внутри предложения/выражения "
                                   "(последняя строка не завершена)",
                "broken_function": "граница внутри def/class: чанк рвёт функцию "
                                   "или начинается в чужом теле без сигнатуры",
                "broken_list_or_table": "граница внутри списка (маркер -/*/+/. ) "
                                        "или markdown-таблицы",
                "no_context": "чанк без контекста: start — начинается с отступа/"
                              "продолжения, end — заканчивается головым "
                              "заголовком/сигнатурой, чьё тело в следующем чанке",
            },
        }
        INDEX_DIR.mkdir(parents=True, exist_ok=True)
        for data in (fixed, structural):
            path = INDEX_DIR / f"index_{data['strategy']}.json"
            path.write_text(
                json.dumps(data, ensure_ascii=False), encoding="utf-8"
            )
        (INDEX_DIR / "comparison.json").write_text(
            json.dumps(comparison, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        _index_cache.clear()
        return {
            "fixed": fixed["stats"],
            "structural": structural["stats"],
            "corpus": comparison["corpus"],
            "built_at": comparison["built_at"],
        }


def corpus_fingerprint() -> list:
    """Отпечаток корпуса (uploads): имя + размер + mtime каждого файла."""
    if not UPLOAD_DIR.is_dir():
        return []
    return [
        {"name": p.name, "size": p.stat().st_size, "mtime_ns": int(p.stat().st_mtime_ns)}
        for p in sorted(UPLOAD_DIR.iterdir()) if p.is_file()
    ]


def is_stale() -> bool:
    """True, если корпус (uploads) изменился после последней пересборки индекса."""
    path = INDEX_DIR / "comparison.json"
    if not path.is_file():
        return True
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return True
    return data.get("corpus_fingerprint") != corpus_fingerprint()


def clear_index() -> dict:
    """Полный сброс: удалить все загруженные файлы и собрать пустой индекс."""
    with _lock:
        removed = 0
        if UPLOAD_DIR.is_dir():
            for p in UPLOAD_DIR.iterdir():
                if p.is_file():
                    p.unlink()
                    removed += 1
        _index_cache.clear()
        summary = build_index()
        summary["removed_uploads"] = removed
        return summary


def _load(strategy: str) -> dict | None:
    if strategy in _index_cache:
        return _index_cache[strategy]
    path = INDEX_DIR / f"index_{strategy}.json"
    if not path.is_file():
        return None
    data = json.loads(path.read_text(encoding="utf-8"))
    _index_cache[strategy] = data
    return data


def index_chunk_count(strategy: str) -> int:
    """Сколько чанков в сохранённом индексе стратегии (0 — индекса нет)."""
    data = _load(strategy)
    return len(data["chunks"]) if data else 0


def ensure_built() -> dict:
    """Статус индекса; если файлов нет — собрать (идемпотентно)."""
    if not (INDEX_DIR / "comparison.json").is_file():
        build_index()
    comparison = json.loads(
        (INDEX_DIR / "comparison.json").read_text(encoding="utf-8")
    )
    return comparison


def search(strategy: str, query: str, topk: int = 5) -> list[dict]:
    """Поиск по индексу: эмбеддинг запроса -> косинус по всем чанкам."""
    data = _load(strategy)
    if data is None:
        return []
    qv = embed(query)
    scored = []
    for c in data["chunks"]:
        score = cosine(qv, c["vector"])
        if score > 0:
            scored.append((score, c))
    scored.sort(key=lambda x: -x[0])
    return [
        {
            "score": round(score, 4),
            "chunk_id": c["chunk_id"],
            "source": c["source"],
            "title": c["title"],
            "section": c["section"],
            "chars": c["chars"],
            "flags": c["flags"],
            "preview": c["text"][:400],
            "text": c["text"],
        }
        for score, c in scored[:topk]
    ]


if __name__ == "__main__":
    import sys

    sys.stdout.reconfigure(encoding="utf-8")
    summary = build_index()
    print(f"fixed: {summary['fixed']['chunks']} чанков, "
          f"structural: {summary['structural']['chunks']} чанков, "
          f"собран {summary['built_at']}")
