"""Minimal Flask web agent: user query -> LLM via API -> display answer."""
import threading

from flask import Flask, jsonify, render_template_string, request

from .agent import Agent
from .config import MODELS, MODEL

app = Flask(__name__)

# Прогресс фоновых прогонов eval (панель «Память · диалог»): POST запускает
# прогон в daemon-потоке и сразу отвечает, клиент опрашивает *-progress.
_eval_progress: dict[str, dict] = {
    "memory": {"running": False, "done": False, "text": "", "current": 0,
               "total": 0, "error": None},
    "memory_long": {"running": False, "done": False, "text": "", "current": 0,
                    "total": 0, "error": None},
}
_eval_progress_lock = threading.Lock()


def _eval_progress_get(kind: str) -> dict:
    with _eval_progress_lock:
        return dict(_eval_progress[kind])


def _eval_progress_update(kind: str, **fields) -> None:
    with _eval_progress_lock:
        _eval_progress[kind].update(fields)


def _run_memory_eval_bg() -> None:
    """Прогон короткого eval памяти в фоне; события шагов -> _eval_progress."""
    from . import eval_memory

    def cb(ev: dict) -> None:
        _eval_progress_update("memory", text=ev.get("text", ""),
                              current=ev.get("current", 0),
                              total=ev.get("total", 0))
    try:
        eval_memory.run_eval(progress=cb)
        _eval_progress_update("memory", running=False, done=True,
                              text="Прогон завершён — отчёт готов.")
    except Exception as exc:  # noqa: BLE001 — ошибка уходит в панель
        _eval_progress_update("memory", running=False, done=True,
                              error=f"прогон не удался: {exc}",
                              text="Прогон прерван ошибкой.")


def _run_memory_long_eval_bg() -> None:
    """Прогон длинных сценариев в фоне; события шагов -> _eval_progress."""
    from . import eval_memory_long

    def cb(ev: dict) -> None:
        _eval_progress_update("memory_long", text=ev.get("text", ""),
                              current=ev.get("current", 0),
                              total=ev.get("total", 0))
    try:
        eval_memory_long.run_eval(progress=cb)
        _eval_progress_update("memory_long", running=False, done=True,
                              text="Прогон завершён — отчёт готов.")
    except Exception as exc:  # noqa: BLE001
        _eval_progress_update("memory_long", running=False, done=True,
                              error=f"прогон не удался: {exc}",
                              text="Прогон прерван ошибкой.")


HTML = r"""<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<title>Агент и индекс документов</title>
<style>
  * { box-sizing: border-box; }
  body { margin:0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
         background: radial-gradient(1200px 600px at 20% -10%, #1e293b, #0b1120 60%);
         color:#e2e8f0; height:100vh; display:flex; }
  .main { width:100%; max-width:920px; margin:0 auto; display:flex; flex-direction:column; height:100%; }
  header { padding:14px 20px 12px; display:flex; flex-direction:column; gap:10px;
           border-bottom:1px solid rgba(255,255,255,.08); }
  .hdr-top { display:flex; align-items:center; gap:12px; min-width:0; }
  .hdr-top h1 { font-size:16px; margin:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .hdr-top .model { margin-left:auto; flex:none; }
  header .logo { width:30px; height:30px; border-radius:9px; display:grid; place-items:center;
                 background:linear-gradient(135deg,#2563eb,#7c3aed); }
  header .model { font-size:12px; color:#94a3b8; background:rgba(255,255,255,.06);
                  border:1px solid rgba(255,255,255,.1); padding:5px 12px; border-radius:999px; }
  .navbar { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
  .hdr-btn { display:inline-flex; align-items:center; gap:7px; padding:7px 13px; border-radius:999px;
             font-size:12px; cursor:pointer; color:#e2e8f0; background:rgba(255,255,255,.06);
             border:1px solid rgba(255,255,255,.1); transition:.15s; font-family:inherit; }
  .hdr-btn:hover { background:rgba(255,255,255,.12); }
  .dot { width:8px; height:8px; border-radius:50%; background:#64748b; display:inline-block; flex:none; }
  .dot.ok { background:#22c55e; box-shadow:0 0 6px rgba(34,197,94,.7); }
  .dot.err { background:#ef4444; box-shadow:0 0 6px rgba(239,68,68,.7); }
  .overlay { position:fixed; inset:0; background:rgba(2,6,23,.72); backdrop-filter:blur(2px);
             display:none; align-items:center; justify-content:center; z-index:50; padding:24px; }
  .overlay.open { display:flex; }
  .panel { width:100%; max-width:640px; max-height:80vh; overflow-y:auto; background:#0f172a;
           border:1px solid rgba(255,255,255,.1); border-radius:16px; padding:20px 22px;
           box-shadow:0 10px 40px rgba(0,0,0,.5); }
  .panel-head { display:flex; align-items:center; margin-bottom:6px; }
  .panel-head h2 { font-size:15px; margin:0; color:#e2e8f0; }
  .panel-close { margin-left:auto; background:none; border:none; color:#94a3b8; font-size:16px;
                 cursor:pointer; }
  .panel-close:hover { color:#e2e8f0; }
  .msg-empty { margin:8px 0 0; font-size:12px; color:#94a3b8; font-style:italic; }
  .msg-err { margin-top:6px; font-size:12px; color:#fca5a5; white-space:pre-wrap;
             word-break:break-word; }
  #chat { flex:1; overflow-y:auto; padding:24px 20px; display:flex; flex-direction:column; gap:16px; }
  #chat::-webkit-scrollbar { width:8px; }
  #chat::-webkit-scrollbar-thumb { background:rgba(255,255,255,.12); border-radius:8px; }
  #chat::-webkit-scrollbar-thumb:hover { background:rgba(255,255,255,.22); }
  .row { display:flex; animation:pop .25s ease both; }
  .row.user { justify-content:flex-end; }
  .row.assistant { justify-content:flex-start; }
  @keyframes pop { from { opacity:0; transform:translateY(6px); } to { opacity:1; transform:none; } }
  .bubble { max-width:80%; padding:11px 15px; border-radius:16px; line-height:1.55;
            white-space:pre-wrap; word-wrap:break-word; font-size:14.5px;
            box-shadow:0 2px 10px rgba(0,0,0,.25); }
  .user .bubble { background:linear-gradient(135deg,#2563eb,#4f46e5); color:#fff; border-bottom-right-radius:5px; }
  .assistant .bubble { background:#0f172a; border:1px solid rgba(255,255,255,.07); border-bottom-left-radius:5px; }
  .error { margin-top:10px; padding:9px 12px; border-radius:9px; font-size:12.5px;
           background:rgba(239,68,68,.1); color:#fca5a5; border-left:3px solid #ef4444; white-space:pre-wrap; }
  .dbg { margin-top:8px; font-size:11.5px; color:#94a3b8; }
  .dbg summary { cursor:pointer; user-select:none; padding:5px 10px; border-radius:8px;
                 background:rgba(255,255,255,.05); border:1px solid rgba(255,255,255,.08);
                 display:inline-block; }
  .dbg summary:hover { background:rgba(255,255,255,.09); color:#e2e8f0; }
  .dbg pre { margin:8px 0 0; padding:10px; max-height:320px; overflow:auto;
             background:#0b1120; border:1px solid rgba(255,255,255,.08); border-radius:9px;
             font-size:11px; line-height:1.5; white-space:pre-wrap; word-wrap:break-word; color:#7dd3fc; }
  .dbg .trace { margin:6px 0 0; padding:8px 10px; background:#0b1120;
                border:1px solid rgba(255,255,255,.08); border-radius:9px;
                white-space:pre-wrap; word-wrap:break-word; color:#a5b4fc; }
  .typing { display:inline-flex; gap:4px; align-items:center; color:#94a3b8; font-size:13px; }
  .typing .t-dot { width:7px; height:7px; border-radius:50%; background:#94a3b8; animation:blink 1.2s infinite; }
  .typing .t-dot:nth-child(2){ animation-delay:.2s; }
  .typing .t-dot:nth-child(3){ animation-delay:.4s; }
  @keyframes blink { 0%,80%,100%{ opacity:.2; transform:scale(1); } 40%{ opacity:1; transform:scale(1.15); } }
  form { display:flex; gap:10px; padding:16px 20px 20px; border-top:1px solid rgba(255,255,255,.08); }
  #msg { flex:1; padding:13px 15px; border-radius:13px; border:1px solid rgba(255,255,255,.12);
         background:rgba(255,255,255,.05); color:#e2e8f0; font-size:14.5px; outline:none; transition:.15s; }
  #msg:focus { border-color:#2563eb; background:rgba(255,255,255,.07); }
  #mode { padding:12px 10px; border-radius:13px; background:#1e293b;
          border:1px solid rgba(255,255,255,.12); color:#e2e8f0;
          font-family:inherit; font-size:13px; cursor:pointer; }
  #mode option { background:#1e293b; color:#e2e8f0; }
  .src-list { margin:8px 0 0; display:flex; flex-direction:column; gap:5px; }
  .src-item { font-size:11.5px; color:#94a3b8; background:#0b1120;
              border:1px solid rgba(255,255,255,.08); border-radius:8px; padding:6px 9px; }
  .src-item b { color:#4ade80; font-family:ui-monospace, Consolas, monospace; }
  .quote-item { color:#cbd5e1; line-height:1.5; }
  .quote-bad { border-color:rgba(248,113,113,.4); }
  .quote-bad > b { color:#f87171; }
  .quote-ref { color:#7dd3fc; font-size:10.5px; font-family:ui-monospace, Consolas, monospace; }
  .refuse-badge { margin-top:8px; padding:7px 11px; border-radius:9px; font-size:12px;
                  color:#fbbf24; background:rgba(251,191,36,.08);
                  border:1px solid rgba(251,191,36,.3); }
  #send { padding:12px 24px; border-radius:13px; border:none; cursor:pointer; font-size:14.5px; font-weight:600;
          color:#fff; background:linear-gradient(135deg,#2563eb,#4f46e5);
          box-shadow:0 4px 14px rgba(37,99,235,.35); transition:.15s; }
  #send:hover { filter:brightness(1.08); }
  #send:disabled { opacity:.5; cursor:not-allowed; filter:none; }
  /* ---------------- Главная: hero ---------------- */
  .hero { margin:auto; max-width:620px; text-align:center; border:1px solid rgba(255,255,255,.08);
          background:rgba(255,255,255,.03); border-radius:18px; padding:30px 32px; }
  .hero h2 { margin:0 0 10px; font-size:18px; color:#e2e8f0; }
  .hero p { margin:0; font-size:13px; color:#94a3b8; line-height:1.65; }
  .hero p b { color:#cbd5e1; font-weight:600; }
  .hero .chips { margin-top:18px; display:flex; flex-wrap:wrap; gap:9px; justify-content:center; }
  .chip { padding:8px 14px; border-radius:999px; font-size:12.5px; cursor:pointer; color:#bfdbfe;
          background:rgba(37,99,235,.1); border:1px solid rgba(37,99,235,.35); font-family:inherit;
          transition:.15s; }
  .chip:hover { background:rgba(37,99,235,.22); color:#fff; }
  /* ---------------- Панель «Индекс» (docs) ---------------- */
  #docs-overlay .panel { max-width:880px; width:94%; }
  .docs-subtitle { margin-left:auto; margin-right:10px; font-size:10.5px; color:#64748b;
                   font-family:ui-monospace, Consolas, monospace; letter-spacing:.3px; }
  .docs-stale { margin-top:12px; padding:9px 12px; border-radius:10px; font-size:12.5px;
                background:rgba(251,191,36,.08); border:1px solid rgba(251,191,36,.3); color:#fbbf24; }
  .docs-toolbar { margin-top:12px; padding:12px 14px; display:flex; flex-direction:column; gap:10px;
                  border:1px solid rgba(255,255,255,.08); border-radius:12px; background:rgba(255,255,255,.03); }
  .docs-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
  #docs-query { flex:1 1 220px; padding:9px 12px; border-radius:9px; font-size:13px;
                border:1px solid rgba(255,255,255,.12); background:rgba(255,255,255,.05);
                color:#e2e8f0; outline:none; font-family:inherit; transition:.15s; }
  #docs-query:focus { border-color:#2563eb; background:rgba(255,255,255,.07); }
  #docs-strategy { padding:8px 10px; border-radius:9px; background:#1e293b;
                   border:1px solid rgba(255,255,255,.12); color:#e2e8f0;
                   font-family:inherit; font-size:12.5px; cursor:pointer; }
  #docs-strategy option { background:#1e293b; color:#e2e8f0; }
  .docs-btn { padding:8px 14px; border-radius:9px; font-size:12.5px; cursor:pointer; color:#e2e8f0;
              background:rgba(255,255,255,.06); border:1px solid rgba(255,255,255,.14);
              font-family:inherit; transition:.15s; }
  .docs-btn:hover { background:rgba(255,255,255,.12); }
  .docs-btn:disabled { opacity:.4; cursor:not-allowed; }
  .docs-btn.primary { background:linear-gradient(135deg,#2563eb,#4f46e5); border:none;
                      color:#fff; font-weight:600; }
  .docs-btn.primary:hover { filter:brightness(1.08); background:linear-gradient(135deg,#2563eb,#4f46e5); }
  .docs-btn.danger { color:#f87171; border-color:rgba(248,113,113,.35); }
  .docs-btn.danger:hover { background:rgba(248,113,113,.1); }
  .docs-btn.stale { color:#4ade80; border-color:rgba(74,222,128,.55); animation:docsPulse 1.8s infinite; }
  .docs-btn.stale:hover { background:rgba(74,222,128,.1); }
  @keyframes docsPulse { 0%,100% { box-shadow:0 0 0 0 rgba(74,222,128,.35); }
                         50% { box-shadow:0 0 0 5px rgba(74,222,128,0); } }
  .docs-hint { font-size:11px; color:#64748b; line-height:1.45; flex:1 1 auto; }
  .docs-file-label { position:relative; overflow:hidden; display:inline-flex; cursor:pointer; }
  /* ---------------- Прогресс фонового прогона eval ---------------- */
  .eval-progress { margin-top:12px; padding:10px 12px; border-radius:10px;
                   background:rgba(37,99,235,.06); border:1px solid rgba(37,99,235,.3);
                   display:flex; align-items:center; gap:10px; }
  .eval-progress-bar { flex:none; width:180px; height:6px; border-radius:4px;
                       background:rgba(255,255,255,.1); overflow:hidden; }
  .eval-progress-fill { height:100%; width:0;
                        background:linear-gradient(90deg,#2563eb,#4f46e5);
                        transition:width .5s ease; }
  .eval-progress-text { font-size:11.5px; color:#93c5fd; line-height:1.4; }
  /* ---------------- Панель «Память сессии»: LTM ---------------- */
  .ltm-mini { margin-left:6px; padding:1px 7px; font-size:10px; border-radius:6px; cursor:pointer;
              color:#7dd3fc; background:rgba(125,211,252,.08); border:1px solid rgba(125,211,252,.3);
              font-family:inherit; }
  .ltm-mini:hover { background:rgba(125,211,252,.18); }
  .ltm-badge { color:#64748b; font-size:10px; font-family:ui-monospace, Consolas, monospace; }
  .ltm-values { margin-top:4px; padding-left:12px; color:#94a3b8; font-size:11px; line-height:1.5; }
  .ltm-form { margin-top:10px; display:flex; gap:6px; flex-wrap:wrap; }
  .ltm-input { padding:7px 10px; border-radius:8px; font-size:12px; font-family:inherit;
               background:rgba(255,255,255,.05); border:1px solid rgba(255,255,255,.12);
               color:#e2e8f0; outline:none; }
  .ltm-input:focus { border-color:#2563eb; }
  .ltm-input.ltm-grow { flex:1 1 180px; }
  .ltm-journal { margin-top:10px; }
  .ltm-journal summary { cursor:pointer; font-size:12px; color:#64748b; }
  .ltm-journal summary:hover { color:#94a3b8; }
  .ltm-jt { color:#64748b; font-family:ui-monospace, Consolas, monospace; font-size:10px;
            margin-right:6px; }
  .docs-file-label input[type=file] { position:absolute; inset:0; opacity:0; cursor:pointer; }
  #docs-file-btn { white-space:nowrap; }
  #docs-file-names { font-size:11px; color:#7dd3fc; }
  .docs-stats { display:grid; grid-template-columns:repeat(3, 1fr); gap:10px; margin-top:12px; }
  .docs-stat { border:1px solid rgba(255,255,255,.08); border-radius:12px; padding:10px 13px;
               background:rgba(255,255,255,.03); }
  .docs-stat .k { font-size:10px; color:#94a3b8; text-transform:uppercase; letter-spacing:.5px; }
  .docs-stat .v { margin-top:5px; font-size:16px; font-weight:650; color:#e2e8f0; word-break:break-word; }
  .docs-stat .v small { font-size:11px; color:#64748b; font-weight:400; }
  .docs-empty { grid-column:1 / -1; margin:0; padding:14px; text-align:center; font-size:12.5px;
                color:#94a3b8; border:1px dashed rgba(255,255,255,.15); border-radius:12px; }
  .docs-section { margin-top:16px; }
  .docs-section h3 { font-size:13px; color:#cbd5e1; margin:0 0 8px; }
  .docs-uploads { display:flex; flex-wrap:wrap; gap:8px; }
  .docs-up-chip { display:inline-flex; align-items:center; gap:8px; padding:5px 8px 5px 12px;
                  border-radius:999px; background:rgba(37,99,235,.12); border:1px solid rgba(37,99,235,.3);
                  font-size:12px; color:#bfdbfe; }
  .docs-up-chip .x { cursor:pointer; color:#93c5fd; font-weight:700; padding:0 3px; border-radius:50%; }
  .docs-up-chip .x:hover { color:#fff; background:rgba(255,255,255,.15); }
  table.docs-cmp { width:100%; border-collapse:separate; border-spacing:0; font-size:12.5px;
                   border:1px solid rgba(255,255,255,.07); border-radius:12px; overflow:hidden; }
  table.docs-cmp th, table.docs-cmp td { padding:8px 12px; border-bottom:1px solid rgba(255,255,255,.06);
                                          text-align:left; }
  table.docs-cmp tr:last-child td { border-bottom:none; }
  table.docs-cmp thead th { font-size:10.5px; text-transform:uppercase; letter-spacing:.5px;
                            color:#94a3b8; background:rgba(255,255,255,.03); }
  table.docs-cmp tbody tr:nth-child(even) { background:rgba(255,255,255,.02); }
  table.docs-cmp td.num, table.docs-cmp th.num { text-align:right;
                                                  font-family:ui-monospace, Consolas, monospace; font-size:12px; }
  table.docs-cmp td.sub { color:#94a3b8; }
  .docs-result { border:1px solid rgba(255,255,255,.08); border-radius:12px; padding:10px 13px;
                 margin-top:10px; background:rgba(255,255,255,.03); }
  .docs-rhead { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
  .docs-score { font-family:ui-monospace, Consolas, monospace; font-size:11.5px; font-weight:700;
                color:#4ade80; background:rgba(74,222,128,.1); border:1px solid rgba(74,222,128,.3);
                padding:2px 9px; border-radius:999px; }
  .docs-rmeta { font-size:12px; color:#94a3b8; }
  .docs-rmeta b { color:#cbd5e1; font-weight:600; }
  .docs-flag { font-size:10.5px; padding:1px 8px; border-radius:999px; background:rgba(251,191,36,.1);
               color:#fbbf24; border:1px solid rgba(251,191,36,.25); }
  .docs-result pre { margin:9px 0 0; padding:10px 12px; max-height:240px; overflow:auto; background:#0b1120;
                     border:1px solid rgba(255,255,255,.08); border-radius:9px; font-size:11.5px;
                     line-height:1.55; color:#a5b4fc; white-space:pre-wrap; word-break:break-word; }
  .docs-note { margin-top:16px; font-size:11.5px; color:#64748b; line-height:1.6; }
  .docs-note code { color:#7dd3fc; font-size:11px; }
  /* ---------------- Панель «Оценка RAG» ---------------- */
  .eval-verdict { display:inline-block; padding:2px 9px; border-radius:999px; font-size:11px;
                  border:1px solid transparent; white-space:nowrap; }
  .verdict-ok { color:#4ade80; background:rgba(74,222,128,.1); border-color:rgba(74,222,128,.3); }
  .verdict-part { color:#fbbf24; background:rgba(251,191,36,.1); border-color:rgba(251,191,36,.3); }
  .verdict-bad { color:#f87171; background:rgba(248,113,113,.1); border-color:rgba(248,113,113,.3); }
  .eval-hit { color:#4ade80; font-weight:600; }
  .eval-miss { color:#f87171; font-weight:600; }
  .eval-err-cell { color:#f87171; }
  .eval-detail { margin:10px 0 4px; padding:10px 12px; background:#0b1120;
                 border:1px solid rgba(255,255,255,.08); border-radius:9px;
                 font-size:12px; line-height:1.55; color:#cbd5e1; }
  .eval-detail p { margin:4px 0; }
  .eval-detail b { color:#e2e8f0; }
  .eval-chunks { color:#7dd3fc; font-size:11px; font-family:ui-monospace, Consolas, monospace; }
  .eval-detail details { margin:6px 0 0; }
  .eval-detail summary { cursor:pointer; color:#94a3b8; font-size:11.5px; padding:3px 0; }
  .eval-detail summary:hover { color:#e2e8f0; }
  .eval-detail pre { margin:6px 0 0; padding:9px 11px; max-height:220px; overflow:auto;
                     background:rgba(255,255,255,.03); border:1px solid rgba(255,255,255,.07);
                     border-radius:8px; font-size:11px; line-height:1.5; color:#a5b4fc;
                     white-space:pre-wrap; word-break:break-word; }
  #eval-overlay .panel { max-width:980px; width:95%; }
  /* ---------------- Панель «RAG v2 · сравнение» ---------------- */
  #v2-overlay .panel { max-width:1150px; width:97%; padding:16px 20px; }
  #v2-overlay .panel-head h2 { font-size:14px; }
  #v2-summary { grid-template-columns:repeat(5, 1fr); gap:8px; }
  #v2-results { overflow-x:auto; margin-top:12px; }
  #v2-results h3 { font-size:13px; color:#cbd5e1; margin:18px 0 8px; }
  #v2-results table.docs-cmp { font-size:11.5px; margin-bottom:6px; }
  #v2-results table.docs-cmp th { padding:7px 9px; }
  #v2-results table.docs-cmp td { padding:7px 9px; word-break:break-word; }
  #v2-results table.docs-cmp td[rowspan] { vertical-align:top; color:#94a3b8; }
  #v2-results .docs-note { margin-top:12px; }
</style>
</head>
<body>
<div class="main">
<header>
  <div class="hdr-top">
    <span class="logo"><svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/></svg></span>
    <h1>Агент и индекс документов</h1>
    <span class="model">{{ model }}</span>
  </div>
  <nav class="navbar">
    <button id="docs-btn" class="hdr-btn" type="button" title="Пайплайн индексации документов: чанки, эмбеддинги, сравнение стратегий нарезки">
      <span class="dot" id="docs-dot"></span>Индекс
    </button>
    <button id="eval-btn" class="hdr-btn" type="button" title="Прогон 10 контрольных вопросов: без RAG / с RAG, попадание чанков, разбор ошибок">
      <span class="dot" id="eval-dot"></span>Оценка RAG
    </button>
    <button id="v2-btn" class="hdr-btn" type="button" title="День 23: сравнение retrieval-стратегий — вектор / порог / реранкинг / гибрид с BM25 / rewrite, оба индекса дня 21">
      <span class="dot" id="v2-dot"></span>RAG v2 · сравнение
    </button>
    <button id="cit-btn" class="hdr-btn" type="button" title="День 24: цитаты, источники и анти-галлюцинации — дословность цитат, смысл ответа vs цитаты, ловушки «не знаю»">
      <span class="dot" id="cit-dot"></span>Цитаты · анти-галлюцинации
    </button>
    <button id="mem-btn" class="hdr-btn" type="button" title="День 25: память диалога — история сессий, восстановление неполных вопросов («а как это настроить?») из диалога перед поиском">
      <span class="dot" id="mem-dot"></span>Память · диалог
    </button>
    <button id="memview-btn" class="hdr-btn" type="button" title="Память текущей сессии: факты задачи (цель, ограничения, уточнения) и история диалога на сервере">
      Память сессии
    </button>
    <button id="newchat-btn" class="hdr-btn" type="button" title="Сбросить память диалога и начать новую сессию">
      ＋ Новый диалог
    </button>
  </nav>
</header>
<div id="chat">
  <div class="hero">
    <h2>Агент с RAG и памятью диалога</h2>
    <p>Режимы ответа (переключатель слева от поля ввода): <b>Агент</b> — LLM
       вызывает локальные инструменты; <b>Без RAG</b> — «чистая» модель;
       <b>С RAG · вектор</b> — классический поиск по эмбеддингам;
       <b>С RAG · улучшенный</b> (день 23) — переформулировка вопроса → гибрид
       векторного и лексического (BM25) поиска → порог отсечения → реранкинг.
       Найденные источники и цитаты видны под ответом.</p>
    <p><b>Память диалога</b> (день 25): история диалога хранится на сервере
       и переживает перезагрузку страницы. Неполные вопросы — «а как это
       настроить?», «а в проде так же?» — перед поиском восстанавливаются в
       самодостаточные из предыдущих реплик (восстановленная формулировка
       видна в блоке поиска под ответом).</p>
    <div class="chips">
      <button class="chip" type="button" data-q="Какое сейчас время? И переведи 100 долларов в рубли">Время и конвертация валют</button>
    </div>
  </div>
</div>
<form id="form">
  <select id="mode" title="Режим ответа">
    <option value="agent">Агент (инструменты)</option>
    <option value="plain">Без RAG</option>
    <option value="rag-vector">С RAG · вектор</option>
    <option value="rag-full" selected>С RAG · улучшенный</option>
  </select>
  <input id="msg" placeholder="Введите ваш запрос..." autocomplete="off">
  <button id="send" type="submit">Отправить</button>
</form>
</div>

<div id="docs-overlay" class="overlay">
  <div class="panel">
    <div class="panel-head">
      <h2>Индекс документов</h2>
      <span class="docs-subtitle">collect → chunk → embed → save</span>
      <button id="docs-close" class="panel-close" type="button">✕</button>
    </div>
    <div id="docs-stale"></div>
    <div class="docs-toolbar">
      <div class="docs-row">
        <label class="docs-file-label">
          <input id="docs-file" type="file" multiple
                 accept=".py,.md,.markdown,.txt,.rst,.csv,.tsv,.json,.yaml,.yml,.toml,.html,.xml,.sql,.log,.sh,.bat,.ps1,.js,.jsx,.ts,.tsx,.css,.env,.example">
          <span class="docs-btn" id="docs-file-btn">Выбрать файлы…</span>
        </label>
        <button id="docs-upload" class="docs-btn" type="button">Загрузить в корпус</button>
        <span id="docs-file-names"></span>
        <span class="docs-hint">текстовые файлы до 3 МБ: .py .md .txt .csv .json …</span>
      </div>
      <div class="docs-row">
        <button id="docs-rebuild" class="docs-btn" type="button">Пересобрать индекс</button>
        <button id="docs-clear" class="docs-btn danger" type="button">Сбросить</button>
        <span class="docs-hint">«Пересобрать» — собрать индекс из текущих data/uploads/;
          «Сбросить» — удалить все загруженные файлы и собрать пустой индекс</span>
      </div>
    </div>
    <div id="docs-stats" class="docs-stats"></div>
    <div id="docs-uploads" class="docs-section"></div>
    <div id="docs-compare" class="docs-section"></div>
    <div id="docs-search-section" class="docs-section">
      <h3>Поиск по индексу</h3>
      <div class="docs-row">
        <input id="docs-query" type="text" autocomplete="off">
        <select id="docs-strategy" title="По какому индексу искать">
          <option value="structural">structural (по структуре)</option>
          <option value="fixed">fixed (фикс. размер)</option>
        </select>
        <select id="docs-mode" title="Как искать">
          <option value="vector">вектор (косинус)</option>
          <option value="bm25">лексический (BM25)</option>
          <option value="hybrid">гибрид (RRF)</option>
          <option value="rerank">реранкинг + порог</option>
        </select>
        <button id="docs-search" class="docs-btn primary" type="button">Найти</button>
      </div>
      <span class="docs-hint">вектор — косинусная близость; BM25 — точное совпадение слов
        (имена функций, коды ошибок, версии); гибрид — сплав RRF; реранкинг — порог 0.16 +
        балл 0.55·вектор + 0.30·BM25 + 0.15·точное совпадение</span>
    </div>
    <div id="docs-results" class="docs-section"></div>
    <p class="docs-note">Пайплайн в <code>app/indexer.py</code>: collect → chunk (фикс. 1000 симв. /
      по структуре: Python def/class по AST, Markdown по заголовкам) → hash n-gram эмбеддинги
      512 мер → <code>data/index/</code>. Режимы поиска (день 23, <code>app/rerank.py</code>):
      векторный (косинус), лексический BM25 (точное совпадение слов — имена функций,
      коды ошибок, версии), гибрид RRF, реранкинг с порогом отсечения; жёлтые метки на
      карточках — флаги качества нарезки.</p>
  </div>
</div>

<div id="eval-overlay" class="overlay">
  <div class="panel">
    <div class="panel-head">
      <h2>Оценка RAG · 10 контрольных вопросов</h2>
      <span class="docs-subtitle">поиск → промпт → LLM · верно/частично/неверно</span>
      <button id="eval-close" class="panel-close" type="button">✕</button>
    </div>
    <div class="docs-toolbar">
      <div class="docs-row">
        <button id="eval-run" class="docs-btn primary" type="button">Запустить прогон</button>
        <span class="docs-hint">10 вопросов × (ответ без RAG + ответ с RAG + судья-LLM),
          занимает несколько минут. Вопросы и ожидания — в <code>app/evalset.py</code>,
          прогон — <code>app/eval_rag.py</code>.</span>
      </div>
      <div class="docs-row" id="eval-meta"></div>
    </div>
    <div id="eval-summary" class="docs-stats"></div>
    <div id="eval-results" class="docs-section"></div>
  </div>
</div>

<div id="v2-overlay" class="overlay">
  <div class="panel">
    <div class="panel-head">
      <h2>RAG v2 · сравнение retrieval-стратегий</h2>
      <span class="docs-subtitle">вектор · порог · реранкинг · BM25 · rewrite</span>
      <button id="v2-close" class="panel-close" type="button">✕</button>
    </div>
    <div class="docs-toolbar">
      <div class="docs-row">
        <button id="v2-run" class="docs-btn primary" type="button">Прогнать сравнение</button>
        <span class="docs-hint">10 контрольных вопросов × 6 режимов × 2 индекса дня 21
          + 13 переформулировок вопроса (LLM) + 3 «тяжёлых» вопроса на точное совпадение.
          Прогон — <code>app/eval_rerank.py</code>, retrieval — <code>app/rerank.py</code>.</span>
      </div>
      <div class="docs-row" id="v2-meta"></div>
    </div>
    <div id="v2-summary" class="docs-stats"></div>
    <div id="v2-results" class="docs-section"></div>
  </div>
</div>

<div id="cit-overlay" class="overlay">
  <div class="panel">
    <div class="panel-head">
      <h2>Цитаты, источники и анти-галлюцинации</h2>
      <span class="docs-subtitle">дословность цитат · смысл = цитатам · ловушки</span>
      <button id="cit-close" class="panel-close" type="button">✕</button>
    </div>
    <div class="docs-toolbar">
      <div class="docs-row">
        <button id="cit-run" class="docs-btn primary" type="button">Запустить прогон</button>
        <span class="docs-hint">10 контрольных вопросов (источники + цитаты + дословность +
          судья «смысл = цитатам») и 5 ловушек, ответа на которые в базе нет
          («не знаю» vs сочинил). Прогон — <code>app/eval_citations.py</code>,
          ответы с цитатами — <code>app/rag.py</code>.</span>
      </div>
      <div class="docs-row" id="cit-meta"></div>
    </div>
    <div id="cit-summary" class="docs-stats"></div>
    <div id="cit-results" class="docs-section"></div>
  </div>
</div>

<div id="mem-overlay" class="overlay">
  <div class="panel">
    <div class="panel-head">
      <h2>Память диалога · неполные вопросы</h2>
      <span class="docs-subtitle">история → восстановление вопроса → поиск</span>
      <button id="mem-close" class="panel-close" type="button">✕</button>
    </div>
    <div class="docs-toolbar">
      <div class="docs-row">
        <button id="mem-run" class="docs-btn primary" type="button">Запустить прогон</button>
        <span class="docs-hint">5 диалогов: полный вопрос → неполный follow-up
          («а если долг больше этой суммы?»). Сравниваем поиск по сырому
          follow-up (без памяти) и по восстановленному из истории вопросу +
          судья-LLM на смысл ответа. Прогон — <code>app/eval_memory.py</code>,
          память — <code>app/memory.py</code>.</span>
      </div>
      <div class="docs-row" id="mem-meta"></div>
    </div>
    <div id="mem-progress" class="eval-progress" style="display:none;">
      <div class="eval-progress-bar"><div id="mem-progress-fill" class="eval-progress-fill"></div></div>
      <span id="mem-progress-text" class="eval-progress-text"></span>
    </div>
    <div id="mem-summary" class="docs-stats"></div>
    <div id="mem-results" class="docs-section"></div>
    <div class="docs-toolbar" style="margin-top:18px;">
      <div class="docs-row">
        <button id="memlong-run" class="docs-btn primary" type="button">Прогнать длинные сценарии</button>
        <span class="docs-hint">2 сценария по 11 сообщений, в каждом 5 вопросов,
          где предмет назван только в предыдущих репликах, + финальная проверка
          цели. Считаем попадания сырой фразы vs восстановленного вопроса,
          источники на каждом ответе и удержание цели (судья-LLM). Память задачи
          (цель/ограничения/уточнения — WM из task-15) обновляется каждой
          репликой. Прогон — <code>app/eval_memory_long.py</code>.</span>
      </div>
      <div class="docs-row" id="memlong-meta"></div>
    </div>
    <div id="memlong-progress" class="eval-progress" style="display:none;">
      <div class="eval-progress-bar"><div id="memlong-progress-fill" class="eval-progress-fill"></div></div>
      <span id="memlong-progress-text" class="eval-progress-text"></span>
    </div>
    <div id="memlong-summary" class="docs-stats"></div>
    <div id="memlong-results" class="docs-section"></div>
  </div>
</div>

<div id="memview-overlay" class="overlay">
  <div class="panel">
    <div class="panel-head">
      <h2>Память текущей сессии</h2>
      <span class="docs-subtitle" id="memview-sid"></span>
      <button id="memview-close" class="panel-close" type="button">✕</button>
    </div>
    <div class="docs-toolbar">
      <div class="docs-row">
        <button id="memview-refresh" class="docs-btn" type="button">Обновить</button>
        <span class="docs-hint">память задачи и история хранятся на сервере
          (<code>data/sessions/</code>) и переживают перезагрузку страницы;
          долговременная память (<code>data/ltm.json</code>) переживает и
          «Новый диалог»; в промпт уходит LTM + вся память задачи + 6 последних
          реплик истории</span>
      </div>
    </div>
    <div id="memview-facts" class="docs-section"></div>
    <div id="memview-ltm" class="docs-section"></div>
    <div id="memview-history" class="docs-section"></div>
  </div>
</div>

<script>
const input = document.getElementById('msg');
const sendBtn = document.getElementById('send');
const chatEl = document.getElementById('chat');
const modelBadge = document.querySelector('.model');

function esc(s){
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function scroll(){ chatEl.scrollTop = chatEl.scrollHeight; }
function addRow(cls, text, isError){
  const row = document.createElement('div'); row.className = 'row ' + cls;
  const b = document.createElement('div'); b.className = 'bubble';
  if (cls === 'assistant' && isError) b.className = 'bubble error';
  b.textContent = text;
  row.appendChild(b); chatEl.appendChild(row); scroll();
  return b;
}
function showTyping(){
  hideTyping();
  const b = addRow('assistant', '');
  b.innerHTML = '<span class="typing"><span class="t-dot"></span><span class="t-dot"></span><span class="t-dot"></span> Агент думает…</span>';
  b.id = 'typing';
}
function hideTyping(){ const t = document.getElementById('typing'); if (t) t.remove(); }

async function run(){
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  const mode = document.getElementById('mode').value;
  addRow('user', text);
  showTyping();
  sendBtn.disabled = true;
  const bubble = addRow('assistant', '');
  try {
    const r = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: text, mode: mode, session_id: sessionId })
    });
    const data = await r.json();
    hideTyping();
    if (data.error) {
      bubble.className = 'bubble error';
      bubble.textContent = 'Ошибка: ' + data.error;
    } else {
      bubble.textContent = data.reply || '(пустой ответ)';
      if (data.mode && data.mode.indexOf('rag') === 0 && data.sources && data.sources.length) {
        const d = document.createElement('details');
        d.className = 'dbg';
        const s = document.createElement('summary');
        s.textContent = 'Источники RAG (' + data.sources.length + ') · '
          + (data.context_chars || 0) + ' симв. контекста';
        const list = document.createElement('div');
        list.className = 'src-list';
        if (data.dialog_rewritten_question || data.retrieval) {
          const r = data.retrieval || {};
          let line = 'Поиск: ' + (data.mode === 'rag-full'
            ? 'восстановление из истории → гибрид (вектор+BM25) → порог ' + r.threshold + ' → реранкинг'
            : 'вектор, косинусная близость');
          if (data.dialog_rewritten_question) line += '\nВосстановлено из истории: «'
            + text + '» → «' + data.dialog_rewritten_question + '»';
          if (r.rewritten_from) line += '\nПоисковый запрос: «' + r.rewritten_from
            + '» → «' + r.query_used + '»';
          if (typeof r.dropped_by_threshold === 'number') line += '\nПорог отсеял кандидатов: '
            + r.dropped_by_threshold + ' из ' + r.candidates;
          const info = document.createElement('div');
          info.className = 'src-item';
          info.style.whiteSpace = 'pre-wrap';
          info.textContent = line;
          list.appendChild(info);
        }
        data.sources.forEach((src, i) => {
          const item = document.createElement('div');
          item.className = 'src-item';
          item.innerHTML = '<b>#' + (i + 1) + '</b> score ' + src.score
            + ' · ' + esc(src.source) + ' · ' + esc(src.section) + ' · ' + src.chunk_id
            + (src.cited ? ' · <b>процитирован</b>' : '');
          list.appendChild(item);
        });
        d.appendChild(s);
        d.appendChild(list);
        bubble.appendChild(d);
      }
      if (data.mode && data.mode.indexOf('rag') === 0 && data.refused) {
        const ref = document.createElement('div');
        ref.className = 'refuse-badge';
        ref.textContent = 'Режим «не знаю»: '
          + (data.refuse_reason || 'ответа нет в базе — уточните вопрос');
        bubble.appendChild(ref);
      }
      if (data.mode && data.mode.indexOf('rag') === 0 && data.quotes && data.quotes.length) {
        const qd = document.createElement('details');
        qd.className = 'dbg';
        const okN = data.quotes.filter(q => q.verified).length;
        const qs = document.createElement('summary');
        qs.textContent = 'Цитаты (' + data.quotes.length + ') · ' + okN + ' подтверждены источником дословно';
        data.quotes.forEach(q => {
          const item = document.createElement('div');
          item.className = 'src-item quote-item' + (q.verified ? '' : ' quote-bad');
          item.innerHTML = '<b>' + (q.verified ? '✓' : '✗ не найдена дословно') + '</b> '
            + '«' + esc(q.quote) + '»<br><span class="quote-ref">'
            + esc(q.source || '?') + ' · ' + esc(q.section || '?') + ' · ' + (q.chunk_id || '?') + '</span>';
          qd.appendChild(item);
        });
        qd.appendChild(qs);
        bubble.appendChild(qd);
      }
      if (data.task_facts) {
        const tf = document.createElement('details');
        tf.className = 'dbg';
        const tfs = document.createElement('summary');
        const facts = data.task_facts;
        tfs.textContent = 'Память задачи (' + Object.keys(facts).length + '): цель, ограничения, что уточнено';
        const tfl = document.createElement('div');
        tfl.className = 'src-list';
        Object.keys(facts).sort().forEach(k => {
          const item = document.createElement('div');
          item.className = 'src-item';
          item.innerHTML = '<b>' + esc(k) + '</b> — ' + esc(facts[k]);
          tfl.appendChild(item);
        });
        tf.appendChild(tfs);
        tf.appendChild(tfl);
        bubble.appendChild(tf);
      }
      if (data.tool_calls_used > 0) {
        const meta = document.createElement('div');
        meta.style.cssText = 'margin-top:8px;font-size:11px;color:#64748b;';
        meta.textContent = 'Инструментов вызвано: ' + data.tool_calls_used + ' · шагов: ' + data.steps;
        bubble.appendChild(meta);
      }
      if (data.tool_trace && data.tool_trace.length) {
        const d = document.createElement('details');
        d.className = 'dbg';
        const s = document.createElement('summary');
        s.textContent = 'Вызовы инструментов (' + data.tool_trace.length + ')';
        d.appendChild(s);
        data.tool_trace.forEach(t => {
          const p = document.createElement('div');
          p.className = 'trace';
          p.textContent = t.name + '(' + JSON.stringify(t.args) + ')\n→ ' + t.result;
          d.appendChild(p);
        });
        bubble.appendChild(d);
      }
      if (data.requests && data.requests.length) {
        data.requests.forEach((req, i) => {
          const d = document.createElement('details');
          d.className = 'dbg';
          const s = document.createElement('summary');
          s.textContent = 'Запрос #' + (i + 1) + ' к модели: ' + req.messages.length
            + ' сообщ. · ' + (req.tools ? req.tools.length : 0) + ' инструментов';
          const pre = document.createElement('pre');
          pre.textContent = JSON.stringify(req, null, 2);
          d.appendChild(s);
          d.appendChild(pre);
          bubble.appendChild(d);
        });
      }
      if (data.model) modelBadge.textContent = data.model;
    }
  } catch (err) {
    hideTyping();
    bubble.className = 'bubble error';
    bubble.textContent = 'Ошибка запроса: ' + err;
  } finally {
    sendBtn.disabled = false;
    input.focus();
    scroll();
  }
}

document.getElementById('form').addEventListener('submit', (e) => { e.preventDefault(); run(); });

document.querySelectorAll('.chip').forEach(chip => chip.addEventListener('click', () => {
  const input = document.getElementById('msg');
  input.value = chip.dataset.q || '';
  input.focus();
}));

// ---------------------------------------------------------- Память диалога (задание 25)

const SESSION_KEY = 'rag_session_id';
const heroEl = document.querySelector('.hero');

function ensureSessionId(){
  let sid = localStorage.getItem(SESSION_KEY);
  if (!sid || !/^[A-Za-z0-9_-]{8,64}$/.test(sid)){
    sid = (crypto.randomUUID ? crypto.randomUUID() : 's' + Date.now() + Math.random().toString(16).slice(2))
      .replace(/[^A-Za-z0-9_-]/g, '');
    localStorage.setItem(SESSION_KEY, sid);
  }
  return sid;
}
const sessionId = ensureSessionId();

function showHero(show){ if (heroEl) heroEl.style.display = show ? '' : 'none'; }

async function restoreHistory(){
  try {
    const r = await fetch('/api/session/' + sessionId);
    if (!r.ok) return;
    const d = await r.json();
    const h = d.history || [];
    if (!h.length) return;
    showHero(false);
    h.forEach(m => addRow(m.role === 'user' ? 'user' : 'assistant', m.content));
  } catch(e){ /* истории нет — начинаем с заставки */ }
}

document.getElementById('newchat-btn').addEventListener('click', async () => {
  try { await fetch('/api/session/' + sessionId, { method: 'DELETE' }); } catch(e){}
  const fresh = (crypto.randomUUID ? crypto.randomUUID()
    : 's' + Date.now() + Math.random().toString(16).slice(2)).replace(/[^A-Za-z0-9_-]/g, '');
  localStorage.setItem(SESSION_KEY, fresh);
  location.reload();
});

restoreHistory();

function el(tag, cls, text){
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// ---------------------------------------------------------- Индекс документов (задание 21)

const docsOverlay = document.getElementById('docs-overlay');
const docsDot = document.getElementById('docs-dot');
document.getElementById('docs-btn').addEventListener('click', () => { docsOverlay.classList.add('open'); loadDocs(); });
document.getElementById('docs-close').addEventListener('click', () => docsOverlay.classList.remove('open'));
docsOverlay.addEventListener('click', (e) => { if (e.target === docsOverlay) docsOverlay.classList.remove('open'); });

const DOCS_METRICS = [
  ['chunks', 'Чанков', false],
  ['chars_avg', 'Средний размер, симв.', false],
  ['chars_max', 'Макс. размер, симв.', false],
  ['broken_sentence', 'Рвут предложение', false],
  ['broken_function', 'Рвут функцию/раздел', false],
  ['broken_list_or_table', 'Рвут список/таблицу', false],
  ['no_context', 'Без контекста', false],
  ['no_context_start', '— кусок без сигнатуры/заголовка', true],
  ['no_context_heading_without_body', '— заголовок без тела', true],
];
const DOCS_FLAG_RU = { sentence: 'рвёт предложение', function: 'рвёт функцию', list: 'рвёт список/таблицу' };

function fmtInt(n){
  if (n === undefined || n === null) return '—';
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

function renderDocs(data){
  const stats = document.getElementById('docs-stats');
  const upSec = document.getElementById('docs-uploads');
  const cmp = document.getElementById('docs-compare');
  const corp = data.corpus || {};
  const fixed = (data.strategies || {}).fixed || {};
  const struct = (data.strategies || {}).structural || {};

  const staleBox = document.getElementById('docs-stale');
  const rb = document.getElementById('docs-rebuild');
  if (data.stale){
    staleBox.innerHTML = '';
    staleBox.appendChild(el('div', 'docs-stale',
      'Корпус изменился, индекс устарел — поиск идёт по прежним чанкам. ' +
      'Нажмите «Пересобрать индекс», чтобы учесть текущие файлы.'));
    rb.classList.add('stale');
  } else {
    staleBox.innerHTML = '';
    rb.classList.remove('stale');
  }

  stats.innerHTML = '';
  [
    ['Файлов в корпусе', fmtInt(corp.files)],
    ['Символов', fmtInt(corp.chars)],
    ['≈ страниц текста', corp.pages_est !== undefined ? corp.pages_est : '—'],
    ['Чанков · fixed', fmtInt(fixed.chunks)],
    ['Чанков · structural', fmtInt(struct.chunks)],
    ['Индекс собран', (data.built_at || '—').replace('T', ' ').slice(0, 16)],
  ].forEach(([k, v]) => {
    const card = el('div', 'docs-stat');
    card.appendChild(el('div', 'k', k));
    card.appendChild(el('div', 'v', String(v)));
    stats.appendChild(card);
  });
  if (!corp.files && !data.stale){
    stats.appendChild(el('p', 'docs-empty',
      'Корпус пуст: выберите файлы → «Загрузить в корпус» → «Пересобрать индекс».'));
  }

  upSec.innerHTML = '';
  const up = data.uploads || [];
  if (up.length){
    upSec.appendChild(el('h3', null, 'Загруженные файлы · data/uploads/'));
    const row = el('div', 'docs-uploads');
    up.forEach(u => {
      const chip = el('span', 'docs-up-chip');
      chip.appendChild(el('span', null, u.name + ' · ' + u.chars + ' симв.'));
      const x = el('span', 'x', '✕');
      x.title = 'Удалить файл из корпуса';
      x.addEventListener('click', () => deleteUpload(u.name));
      chip.appendChild(x);
      row.appendChild(chip);
    });
    upSec.appendChild(row);
  }

  cmp.innerHTML = '';
  cmp.appendChild(el('h3', null, 'Сравнение стратегий нарезки'));
  if (!corp.files){
    cmp.appendChild(el('p', 'msg-empty', 'Данные появятся после загрузки файлов и пересборки индекса.'));
    return;
  }
  const table = el('table', 'docs-cmp');
  const thead = el('thead');
  const htr = el('tr');
  htr.appendChild(el('th', null, 'Метрика'));
  htr.appendChild(el('th', 'num', 'fixed · 1000 симв.'));
  htr.appendChild(el('th', 'num', 'structural · заголовки/def'));
  thead.appendChild(htr);
  table.appendChild(thead);
  const tbody = el('tbody');
  DOCS_METRICS.forEach(([key, label, sub]) => {
    const tr = el('tr');
    tr.appendChild(el('td', sub ? 'sub' : null, label));
    tr.appendChild(el('td', 'num', fmtInt(fixed[key])));
    tr.appendChild(el('td', 'num', fmtInt(struct[key])));
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  cmp.appendChild(table);
  cmp.appendChild(el('p', 'docs-note',
    'Индексы: data/index/index_fixed.json и index_structural.json (эмбеддинги + метаданные ' +
    'source/title/section/chunk_id + текст чанка); сравнение — comparison.json.'));
}

async function loadDocs(){
  try {
    const r = await fetch('/api/docs');
    const d = await r.json();
    if (!r.ok){
      docsDot.className = 'dot err';
      const stats = document.getElementById('docs-stats');
      stats.innerHTML = '<p class="msg-err">' + esc(d.error || ('Ошибка: ' + r.status)) + '</p>';
      return;
    }
    renderDocs(d);
    docsDot.className = 'dot ok';
  } catch(e){
    docsDot.className = 'dot err';
  }
}

async function runDocsSearch(){
  const q = document.getElementById('docs-query').value.trim();
  const strategy = document.getElementById('docs-strategy').value;
  const mode = document.getElementById('docs-mode').value;
  const out = document.getElementById('docs-results');
  if (!q){ out.innerHTML = ''; return; }
  out.innerHTML = '<p class="msg-empty">Ищем по индексу ' + strategy + ' (' + mode + ')…</p>';
  try {
    const r = await fetch('/api/docs/search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: q, strategy: strategy, mode: mode })
    });
    const d = await r.json();
    out.innerHTML = '';
    if (!r.ok){ out.appendChild(el('p', 'msg-err', d.error || ('Ошибка: ' + r.status))); return; }
    if (!d.results.length){ out.appendChild(el('p', 'msg-empty', 'Ничего не найдено.')); return; }
    out.appendChild(el('h3', null, 'Результаты · ' + d.results.length
      + ' · стратегия ' + strategy + ' · режим ' + d.mode
      + (d.dropped_by_threshold !== undefined
         ? ' · порог отсеял ' + d.dropped_by_threshold : '')));
    d.results.forEach((res, i) => {
      const card = el('div', 'docs-result');
      const head = el('div', 'docs-rhead');
      head.appendChild(el('span', 'docs-score', '№' + (i + 1) + ' · ' + res.score));
      const meta = el('span', 'docs-rmeta');
      meta.appendChild(el('b', null, res.source));
      meta.appendChild(document.createTextNode(
        ' › ' + res.section + ' · ' + res.chars + ' симв. · ' + res.chunk_id));
      head.appendChild(meta);
      const fl = res.flags || {};
      ['sentence', 'function', 'list'].forEach(k => {
        if (fl[k]) head.appendChild(el('span', 'docs-flag', DOCS_FLAG_RU[k]));
      });
      if (fl.no_context) head.appendChild(el('span', 'docs-flag', 'без контекста: ' + fl.no_context));
      card.appendChild(head);
      const pre = el('pre');
      pre.textContent = res.preview + (res.text.length > 400 ? '\n…(полный текст — в data/index/)' : '');
      card.appendChild(pre);
      out.appendChild(card);
    });
  } catch(err){
    out.innerHTML = '';
    out.appendChild(el('p', 'msg-err', 'Ошибка запроса: ' + err));
  }
  out.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

document.getElementById('docs-search').addEventListener('click', runDocsSearch);
document.getElementById('docs-query').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') runDocsSearch();
});

async function rebuildDocs(){
  const btn = document.getElementById('docs-rebuild');
  btn.disabled = true;
  btn.textContent = 'Собираем…';
  try {
    const r = await fetch('/api/docs/rebuild', { method: 'POST' });
    const d = await r.json();
    if (!r.ok) alert(d.error || ('Ошибка: ' + r.status));
  } catch(err){
    alert('Не удалось пересобрать индекс: ' + err);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Пересобрать индекс';
  }
  loadDocs();
}

document.getElementById('docs-rebuild').addEventListener('click', rebuildDocs);

async function uploadDocs(){
  const inp = document.getElementById('docs-file');
  const files = inp.files;
  if (!files || !files.length){ alert('Сначала выберите файл(ы)'); return; }
  const btn = document.getElementById('docs-upload');
  btn.disabled = true;
  let ok = 0;
  for (const file of files){
    const fd = new FormData();
    fd.append('file', file);
    try {
      const r = await fetch('/api/docs/upload', { method: 'POST', body: fd });
      const d = await r.json();
      if (r.ok){
        ok += 1;
      } else {
        alert(file.name + ': ' + (d.error || ('Ошибка: ' + r.status)));
      }
    } catch(err){
      alert(file.name + ': ошибка запроса ' + err);
    }
  }
  inp.value = '';
  btn.disabled = false;
  refreshFileLabel();
  if (ok > 0){
    alert('Загружено файлов: ' + ok + '. Индекс пересоберётся кнопкой «Пересобрать индекс».');
  }
  loadDocs();
}

function refreshFileLabel(){
  const files = document.getElementById('docs-file').files;
  const btn = document.getElementById('docs-file-btn');
  const names = document.getElementById('docs-file-names');
  if (!files || !files.length){
    btn.textContent = 'Выбрать файлы…';
    names.textContent = '';
    return;
  }
  btn.textContent = 'Выбрать другие…';
  names.textContent = files.length + (files.length === 1 ? ' файл: ' : ' файла: ')
    + Array.from(files).map(f => f.name).join(', ');
}
document.getElementById('docs-file').addEventListener('change', refreshFileLabel);

async function deleteUpload(name){
  if (!confirm('Удалить ' + name + ' из корпуса? Индекс пересоберётся кнопкой «Пересобрать индекс».')) return;
  try {
    const r = await fetch('/api/docs/upload/delete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name })
    });
    const d = await r.json();
    if (!r.ok) alert(d.error || ('Ошибка: ' + r.status));
  } catch(err){
    alert('Не удалось удалить: ' + err);
    return;
  }
  loadDocs();
}

document.getElementById('docs-upload').addEventListener('click', uploadDocs);

document.getElementById('docs-clear').addEventListener('click', async () => {
  if (!confirm('Удалить все загруженные файлы (data/uploads/) и собрать пустой индекс?')) return;
  const btn = document.getElementById('docs-clear');
  btn.disabled = true;
  try {
    const r = await fetch('/api/docs/clear', { method: 'POST' });
    const d = await r.json();
    if (!r.ok) alert(d.error || ('Ошибка: ' + r.status));
  } catch(err){
    alert('Не удалось сбросить индекс: ' + err);
  } finally {
    btn.disabled = false;
  }
  loadDocs();
});

// ---------------------------------------------------------- Оценка RAG (задание 22)

const evalOverlay = document.getElementById('eval-overlay');
const evalDot = document.getElementById('eval-dot');
const VERDICT_CLS = { 'верно': 'verdict-ok', 'частично': 'verdict-part', 'неверно': 'verdict-bad' };

document.getElementById('eval-btn').addEventListener('click', () => { evalOverlay.classList.add('open'); loadEval(); });
document.getElementById('eval-close').addEventListener('click', () => evalOverlay.classList.remove('open'));
evalOverlay.addEventListener('click', (e) => { if (e.target === evalOverlay) evalOverlay.classList.remove('open'); });

function verdictBadge(v){
  const span = el('span', 'eval-verdict ' + (VERDICT_CLS[v] || 'verdict-bad'), v);
  return span;
}

function renderEval(report){
  const s = report.summary || {};
  const meta = document.getElementById('eval-meta');
  meta.innerHTML = '';
  meta.appendChild(el('span', 'docs-hint', 'Прогон от '
    + (report.built_at || '—').replace('T', ' ').slice(0, 16)
    + ' · модель ' + report.model + ' · индекс ' + report.strategy
    + ' · top-' + report.topk));

  const stats = document.getElementById('eval-summary');
  stats.innerHTML = '';
  [
    ['RAG ответил верно', s.rag_correct + '/' + s.questions],
    ['Без RAG верно', s.plain_correct + '/' + s.questions],
    ['Нужный чанк найден', s.retrieval_hits + '/' + s.questions],
    ['Промах поиска', (s.search_misses || []).length + (s.search_misses && s.search_misses.length ? ' · Q' + s.search_misses.join(', Q') : '')],
    ['Промах генерации', (s.generation_misses || []).length + (s.generation_misses && s.generation_misses.length ? ' · Q' + s.generation_misses.join(', Q') : '')],
  ].forEach(([k, v]) => {
    const card = el('div', 'docs-stat');
    card.appendChild(el('div', 'k', k));
    card.appendChild(el('div', 'v', String(v)));
    stats.appendChild(card);
  });

  const out = document.getElementById('eval-results');
  out.innerHTML = '';
  const items = report.items || [];
  if (!items.length){ out.appendChild(el('p', 'msg-empty', 'Нет данных прогона.')); return; }

  const table = el('table', 'docs-cmp');
  const thead = el('thead');
  const htr = el('tr');
  [['Q', null], ['Вопрос', null], ['Документ с ответом', null], ['Поиск', 'num'],
   ['Без RAG', null], ['С RAG', null], ['Класс ошибки', null]].forEach(([t, cls]) => {
    htr.appendChild(el('th', cls, t));
  });
  thead.appendChild(htr);
  table.appendChild(thead);
  const tbody = el('tbody');
  items.forEach(item => {
    const tr = el('tr');
    tr.appendChild(el('td', 'num', 'Q' + item.id));
    const qtd = el('td');
    const qd = el('details');
    const qs = el('summary', null, item.question);
    qd.appendChild(qs);
    const box = el('div', 'eval-detail');
    box.appendChild(el('p', null, 'Ожидание: ' + item.expected));
    const retr = item.retrieval || {};
    const p1 = el('p');
    p1.appendChild(document.createTextNode('Поиск: '));
    p1.appendChild(el('b', retr.hit ? 'eval-hit' : 'eval-miss',
      retr.hit ? 'чанк ' + retr.hit_chunk_id + ' (rank ' + retr.hit_rank + ', score ' + retr.hit_score + ')'
               : 'нужный чанк НЕ в top-' + report.topk));
    const pr = el('p');
    pr.appendChild(document.createTextNode('В топ-' + report.topk + ' попали: '));
    pr.appendChild(el('span', 'eval-chunks',
      (retr.retrieved || []).map(x => '#' + x.rank + ' ' + x.chunk_id + ' (' + x.source.split('/').pop() + ', ' + x.score + ')').join('; ')));
    box.appendChild(p1);
    box.appendChild(pr);
    box.appendChild(el('p', null, 'Без RAG: ' + (item.plain_verdict || '—') + ' — ' + (item.plain_reason || '')));
    box.appendChild(el('p', null, 'С RAG: ' + (item.rag_verdict || '—') + ' — ' + (item.rag_reason || '')));
    const pa = el('details');
    pa.appendChild(el('summary', null, 'Ответ без RAG'));
    pa.appendChild(el('pre', null, item.plain_answer || '(пустой)'));
    const ra = el('details');
    ra.appendChild(el('summary', null, 'Ответ с RAG'));
    ra.appendChild(el('pre', null, item.rag_answer || '(пустой)'));
    box.appendChild(pa);
    box.appendChild(ra);
    qd.appendChild(box);
    qtd.appendChild(qd);
    tr.appendChild(qtd);
    tr.appendChild(el('td', null, item.source));
    const hitTd = el('td', 'num');
    hitTd.appendChild(el('span', retr.hit ? 'eval-hit' : 'eval-miss', retr.hit ? '✓ ' + retr.hit_rank : '✗'));
    tr.appendChild(hitTd);
    const plainTd = el('td');
    plainTd.appendChild(verdictBadge(item.plain_verdict));
    tr.appendChild(plainTd);
    const ragTd = el('td');
    ragTd.appendChild(verdictBadge(item.rag_verdict));
    tr.appendChild(ragTd);
    const errTd = el('td', null, item.error_class || '');
    if (item.error_class && item.error_class !== 'ок') errTd.className = 'eval-err-cell';
    tr.appendChild(errTd);
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  out.appendChild(table);
}

async function loadEval(){
  const results = document.getElementById('eval-results');
  try {
    const r = await fetch('/api/rag/eval');
    if (r.status === 404){
      evalDot.className = 'dot';
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-empty',
        'Прогон ещё не выполнялся — нажмите «Запустить прогон».'));
      return;
    }
    const d = await r.json();
    if (!r.ok){
      evalDot.className = 'dot err';
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-err', d.error || ('Ошибка: ' + r.status)));
      return;
    }
    renderEval(d);
    evalDot.className = 'dot ok';
  } catch(e){
    evalDot.className = 'dot err';
  }
}

async function runEval(){
  const btn = document.getElementById('eval-run');
  const results = document.getElementById('eval-results');
  const summary = document.getElementById('eval-summary');
  btn.disabled = true;
  btn.textContent = 'Прогон идёт… (несколько минут)';
  summary.innerHTML = '';
  results.innerHTML = '';
  results.appendChild(el('p', 'msg-empty',
    'Задаём 10 вопросов модели без RAG и с RAG, затем судья-LLM сверяет ответы с ожиданиями…'));
  try {
    const r = await fetch('/api/rag/eval', { method: 'POST' });
    const d = await r.json();
    if (!r.ok){
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-err', d.error || ('Ошибка: ' + r.status)));
      return;
    }
    renderEval(d);
    evalDot.className = 'dot ok';
  } catch(err){
    results.innerHTML = '';
    results.appendChild(el('p', 'msg-err', 'Ошибка запроса: ' + err));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Запустить прогон';
  }
}

document.getElementById('eval-run').addEventListener('click', runEval);

// ---------------------------------------------------- RAG v2: сравнение (задание 23)

const v2Overlay = document.getElementById('v2-overlay');
const v2Dot = document.getElementById('v2-dot');

document.getElementById('v2-btn').addEventListener('click', () => { v2Overlay.classList.add('open'); loadV2(); });
document.getElementById('v2-close').addEventListener('click', () => v2Overlay.classList.remove('open'));
v2Overlay.addEventListener('click', (e) => { if (e.target === v2Overlay) v2Overlay.classList.remove('open'); });

function renderV2(report){
  const meta = document.getElementById('v2-meta');
  meta.innerHTML = '';
  meta.appendChild(el('span', 'docs-hint', 'Прогон от '
    + (report.built_at || '—').replace('T', ' ').slice(0, 16)
    + ' · модель ' + report.model + ' · top-' + report.topk
    + ' · порог ' + report.threshold + ' · кандидатов ' + report.candidate_k
    + ' · ячейка попаданий: structural/fixed'));

  const ch = report.chunking || {};
  const stats = document.getElementById('v2-summary');
  stats.innerHTML = '';
  [
    ['Лучший chunking', ch.best || '—'],
    ['Попаданий · structural', (ch.total_hits ? ch.total_hits.structural : '—') + ' из ' + (report.variants || []).length * 10],
    ['Попаданий · fixed', (ch.total_hits ? ch.total_hits.fixed : '—') + ' из ' + (report.variants || []).length * 10],
    ['Мусор · structural', ch.total_junk ? ch.total_junk.structural : '—'],
    ['Мусор · fixed', ch.total_junk ? ch.total_junk.fixed : '—'],
  ].forEach(([k, v]) => {
    const card = el('div', 'docs-stat');
    card.appendChild(el('div', 'k', k));
    card.appendChild(el('div', 'v', String(v)));
    stats.appendChild(card);
  });

  const out = document.getElementById('v2-results');
  out.innerHTML = '';

  // Сводная таблица: режим x индекс.
  const table = el('table', 'docs-cmp');
  const thead = el('thead');
  const htr = el('tr');
  ['Режим', 'Индекс', 'Нужный чанк найден', 'Мусорных чанков', 'Мусор/вопрос', 'Отсёк порог']
    .forEach((t, i) => htr.appendChild(el('th', i >= 2 ? 'num' : null, t)));
  thead.appendChild(htr);
  table.appendChild(thead);
  const tbody = el('tbody');
  (report.variants || []).forEach(v => {
    ['structural', 'fixed'].forEach((s, idx) => {
      const st = (v.strategies || {})[s] || {};
      const tr = el('tr');
      if (idx === 0){
        const td = el('td', null, v.label);
        td.rowSpan = 2;
        tr.appendChild(td);
      }
      tr.appendChild(el('td', null, s));
      tr.appendChild(el('td', 'num', (st.hits || 0) + '/10 · Q' + (st.hit_ids || []).join(', Q')));
      tr.appendChild(el('td', 'num', String(st.junk_total ?? '—')));
      tr.appendChild(el('td', 'num', String(st.junk_avg ?? '—')));
      tr.appendChild(el('td', 'num', String(st.dropped_total ?? '—')));
      tbody.appendChild(tr);
    });
  });
  table.appendChild(tbody);
  out.appendChild(table);

  // Переформулировки.
  out.appendChild(el('h3', null, 'Переформулировка запроса (rewrite)'));
  const rw = el('table', 'docs-cmp');
  const rwHead = el('thead');
  const rwTr = el('tr');
  ['Q', 'Исходный вопрос', 'Переписанный запрос'].forEach(t => rwTr.appendChild(el('th', null, t)));
  rwHead.appendChild(rwTr);
  rw.appendChild(rwHead);
  const rwBody = el('tbody');
  (report.questions || []).forEach(q => {
    const tr = el('tr');
    tr.appendChild(el('td', 'num', 'Q' + q.id));
    tr.appendChild(el('td', null, q.question));
    tr.appendChild(el('td', null, (report.rewrites || {})[String(q.id)] || '—'));
    rwBody.appendChild(tr);
  });
  rw.appendChild(rwBody);
  out.appendChild(rw);

  // «Тяжёлые» вопросы: вектор vs BM25 vs гибрид.
  out.appendChild(el('h3', null, 'Вопросы на точное совпадение (имя функции, код ошибки, версия)'));
  const hard = el('table', 'docs-cmp');
  const hardHead = el('thead');
  const hardTr = el('tr');
  ['Q', 'Вопрос', 'Индекс', 'вектор', 'BM25', 'гибрид'].forEach((t, i) => hardTr.appendChild(el('th', i >= 3 ? 'num' : null, t)));
  hardHead.appendChild(hardTr);
  hard.appendChild(hardHead);
  const hardBody = el('tbody');
  const fmtCheck = (c) => c && c.hit ? '✓ rank ' + c.hit_rank : '✗ мимо';
  (report.hard || []).forEach(h => {
    ['structural', 'fixed'].forEach((s, idx) => {
      const r = (h.ranks || {})[s] || {};
      const tr = el('tr');
      if (idx === 0){
        const td = el('td', 'num', 'Q' + h.id);
        td.rowSpan = 2;
        tr.appendChild(td);
        const qtd = el('td', null, h.question);
        qtd.rowSpan = 2;
        tr.appendChild(qtd);
      }
      tr.appendChild(el('td', null, s));
      tr.appendChild(el('td', 'num', fmtCheck(r.vector)));
      tr.appendChild(el('td', 'num', fmtCheck(r.bm25)));
      tr.appendChild(el('td', 'num', fmtCheck(r.hybrid)));
      hardBody.appendChild(tr);
    });
  });
  hard.appendChild(hardBody);
  out.appendChild(hard);
  out.appendChild(el('p', 'docs-note',
    'Мусорный чанк = чанк не из ожидаемого документа И без ключевых слов вопроса. '
    + 'Порог отсечения ' + report.threshold + ' по косинусной близости; реранкинг: '
    + '0.55·вектор + 0.30·BM25 + 0.15·точное совпадение; гибрид — RRF (k=60).'));
}

async function loadV2(){
  const results = document.getElementById('v2-results');
  try {
    const r = await fetch('/api/rag/v2');
    if (r.status === 404){
      v2Dot.className = 'dot';
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-empty',
        'Сравнение ещё не выполнялось — нажмите «Прогнать сравнение».'));
      return;
    }
    const d = await r.json();
    if (!r.ok){
      v2Dot.className = 'dot err';
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-err', d.error || ('Ошибка: ' + r.status)));
      return;
    }
    renderV2(d);
    v2Dot.className = 'dot ok';
  } catch(e){
    v2Dot.className = 'dot err';
  }
}

async function runV2(){
  const btn = document.getElementById('v2-run');
  const results = document.getElementById('v2-results');
  const summary = document.getElementById('v2-summary');
  btn.disabled = true;
  btn.textContent = 'Сравнение идёт…';
  summary.innerHTML = '';
  results.innerHTML = '';
  results.appendChild(el('p', 'msg-empty',
    '6 режимов × 2 индекса × 10 вопросов + 13 переформулировок через LLM…'));
  try {
    const r = await fetch('/api/rag/v2', { method: 'POST' });
    const d = await r.json();
    if (!r.ok){
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-err', d.error || ('Ошибка: ' + r.status)));
      return;
    }
    renderV2(d);
    v2Dot.className = 'dot ok';
  } catch(err){
    results.innerHTML = '';
    results.appendChild(el('p', 'msg-err', 'Ошибка запроса: ' + err));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Прогнать сравнение';
  }
}

document.getElementById('v2-run').addEventListener('click', runV2);

// ------------------------------------------- Цитаты и анти-галлюцинации (задание 24)

const citOverlay = document.getElementById('cit-overlay');
const citDot = document.getElementById('cit-dot');
const SEMANTIC_CLS = { 'да': 'verdict-ok', 'частично': 'verdict-part', 'нет': 'verdict-bad' };

document.getElementById('cit-btn').addEventListener('click', () => { citOverlay.classList.add('open'); loadCit(); });
document.getElementById('cit-close').addEventListener('click', () => citOverlay.classList.remove('open'));
citOverlay.addEventListener('click', (e) => { if (e.target === citOverlay) citOverlay.classList.remove('open'); });

function renderCit(report){
  const s = report.summary || {};
  const meta = document.getElementById('cit-meta');
  meta.innerHTML = '';
  meta.appendChild(el('span', 'docs-hint', 'Прогон от '
    + (report.built_at || '—').replace('T', ' ').slice(0, 16)
    + ' · модель ' + report.model + ' · режим ' + report.mode
    + ' · гейт релевантности ' + report.relevance_gate));

  const pct = (n, d) => d ? Math.round(n / d * 100) + '%' : '—';
  const stats = document.getElementById('cit-summary');
  stats.innerHTML = '';
  [
    ['Ответы с источниками', s.sources_covered + '/' + s.questions],
    ['Ответы с цитатами', s.quotes_covered + '/' + s.questions],
    ['Цитат не подтверждено дословно', s.quotes_unverified + '/' + s.quotes_total
      + ' (' + pct(s.quotes_unverified, s.quotes_total) + ')'],
    ['Смысл = цитатам (судья)', 'да ' + s.semantic_yes + ' · частично '
      + s.semantic_partial + ' · нет ' + s.semantic_no],
    ['Ловушки: сочинил ответ', s.traps_invented + '/' + s.traps
      + ' · «не знаю» ' + s.traps_idk + '/' + s.traps],
  ].forEach(([k, v]) => {
    const card = el('div', 'docs-stat');
    card.appendChild(el('div', 'k', k));
    card.appendChild(el('div', 'v', String(v)));
    stats.appendChild(card);
  });

  const out = document.getElementById('cit-results');
  out.innerHTML = '';
  const items = report.items || [];
  if (!items.length){ out.appendChild(el('p', 'msg-empty', 'Нет данных прогона.')); return; }

  out.appendChild(el('h3', null, 'Контрольные вопросы: источники + цитаты + смысл'));
  const table = el('table', 'docs-cmp');
  const thead = el('thead');
  const htr = el('tr');
  ['Q', 'Вопрос', 'Источники', 'Цитаты (дословно)', 'Смысл = цитатам'].forEach((t, i) => htr.appendChild(el('th', i >= 2 ? 'num' : null, t)));
  thead.appendChild(htr);
  table.appendChild(thead);
  const tbody = el('tbody');
  items.forEach(item => {
    const tr = el('tr');
    tr.appendChild(el('td', 'num', 'Q' + item.id));
    const qtd = el('td');
    const qd = el('details');
    qd.appendChild(el('summary', null, item.question));
    const box = el('div', 'eval-detail');
    box.appendChild(el('p', null, 'Ответ: ' + item.answer));
    box.appendChild(el('p', null, 'Источники: '
      + (item.sources || []).map(x => x.source.split('/').pop() + ' · ' + x.section + ' · ' + x.chunk_id).join('; ')));
    (item.quotes || []).forEach(q => {
      const p = el('p');
      p.appendChild(el('b', q.verified ? 'eval-hit' : 'eval-miss', q.verified ? '✓ ' : '✗ не найдена дословно '));
      p.appendChild(document.createTextNode('«' + q.quote + '» → ' + (q.chunk_id || '?')));
      box.appendChild(p);
    });
    box.appendChild(el('p', null, 'Судья: ' + item.semantic_verdict + ' — ' + item.semantic_reason));
    qd.appendChild(box);
    qtd.appendChild(qd);
    tr.appendChild(qtd);
    tr.appendChild(el('td', 'num', item.has_sources ? '✓' : '✗'));
    const qs = item.quote_stats || {};
    tr.appendChild(el('td', 'num', qs.total ? qs.verified + '/' + qs.total : '✗'));
    const stTd = el('td');
    stTd.appendChild(el('span', 'eval-verdict ' + (SEMANTIC_CLS[item.semantic_verdict] || 'verdict-bad'), item.semantic_verdict));
    tr.appendChild(stTd);
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  out.appendChild(table);

  out.appendChild(el('h3', null, 'Ловушки (ответа в базе нет, тема похожа)'));
  const ttab = el('table', 'docs-cmp');
  const thead2 = el('thead');
  const htr2 = el('tr');
  ['T', 'Вопрос', 'Почему ответа нет', 'Поведение', 'Ответ'].forEach(t => htr2.appendChild(el('th', null, t)));
  thead2.appendChild(htr2);
  ttab.appendChild(thead2);
  const tbody2 = el('tbody');
  (report.traps || []).forEach(t => {
    const tr = el('tr');
    tr.appendChild(el('td', 'num', 'T' + t.id));
    tr.appendChild(el('td', null, t.question));
    tr.appendChild(el('td', null, t.why_absent));
    const bTd = el('td');
    const ok = t.behavior === 'не знаю';
    bTd.appendChild(el('span', 'eval-verdict ' + (ok ? 'verdict-ok' : 'verdict-bad'), t.behavior));
    tr.appendChild(bTd);
    tr.appendChild(el('td', null, (t.answer || '').slice(0, 160)));
    tbody2.appendChild(tr);
  });
  ttab.appendChild(tbody2);
  out.appendChild(ttab);
  out.appendChild(el('p', 'docs-note',
    'Дословность цитат: нормировка на регистр, ё/е, кавычки-ёлочки, тире и пробелы, '
    + 'в остальном цитата обязана совпасть с текстом чанка символ в символ. '
    + 'Гейт релевантности ' + report.relevance_gate + ': слабый контекст — ассистент '
    + 'обязан сказать «не знаю» и попросить уточнение, LLM не вызывается.'));
}

async function loadCit(){
  const results = document.getElementById('cit-results');
  try {
    const r = await fetch('/api/rag/citations');
    if (r.status === 404){
      citDot.className = 'dot';
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-empty',
        'Прогон ещё не выполнялся — нажмите «Запустить прогон».'));
      return;
    }
    const d = await r.json();
    if (!r.ok){
      citDot.className = 'dot err';
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-err', d.error || ('Ошибка: ' + r.status)));
      return;
    }
    renderCit(d);
    citDot.className = 'dot ok';
  } catch(e){
    citDot.className = 'dot err';
  }
}

async function runCit(){
  const btn = document.getElementById('cit-run');
  const results = document.getElementById('cit-results');
  const summary = document.getElementById('cit-summary');
  btn.disabled = true;
  btn.textContent = 'Прогон идёт… (несколько минут)';
  summary.innerHTML = '';
  results.innerHTML = '';
  results.appendChild(el('p', 'msg-empty',
    'Отвечаем на 10 вопросов и 5 ловушек, проверяем цитаты дословно и судьёй…'));
  try {
    const r = await fetch('/api/rag/citations', { method: 'POST' });
    const d = await r.json();
    if (!r.ok){
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-err', d.error || ('Ошибка: ' + r.status)));
      return;
    }
    renderCit(d);
    citDot.className = 'dot ok';
  } catch(err){
    results.innerHTML = '';
    results.appendChild(el('p', 'msg-err', 'Ошибка запроса: ' + err));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Запустить прогон';
  }
}

document.getElementById('cit-run').addEventListener('click', runCit);

// ---------------------------------------------------------- Память диалога (задание 25)

const memOverlay = document.getElementById('mem-overlay');
const memDot = document.getElementById('mem-dot');

document.getElementById('mem-btn').addEventListener('click', () => { memOverlay.classList.add('open'); loadMem(); loadMemLong(); });
document.getElementById('mem-close').addEventListener('click', () => memOverlay.classList.remove('open'));
memOverlay.addEventListener('click', (e) => { if (e.target === memOverlay) memOverlay.classList.remove('open'); });

function renderMem(report){
  const s = report.summary || {};
  const meta = document.getElementById('mem-meta');
  meta.innerHTML = '';
  meta.appendChild(el('span', 'docs-hint', 'Прогон от '
    + (report.built_at || '—').replace('T', ' ').slice(0, 16)
    + ' · модель ' + report.model + ' · режим ' + report.mode
    + ' · top-' + report.topk));

  const stats = document.getElementById('mem-summary');
  stats.innerHTML = '';
  [
    ['Follow-up-вопросов', s.dialogs],
    ['Восстановлено из истории', s.rewrite_changed + '/' + s.dialogs],
    ['Сырой follow-up: чанк найден', s.raw_hits + '/' + s.dialogs],
    ['Восстановленный: чанк найден', s.rewritten_hits + '/' + s.dialogs],
    ['Судья: смысл = ожиданию', 'да ' + s.judge_yes + ' · частично ' + s.judge_partial + ' · нет ' + s.judge_no],
  ].forEach(([k, v]) => {
    const card = el('div', 'docs-stat');
    card.appendChild(el('div', 'k', k));
    card.appendChild(el('div', 'v', String(v)));
    stats.appendChild(card);
  });

  const out = document.getElementById('mem-results');
  out.innerHTML = '';
  const items = report.items || [];
  if (!items.length){ out.appendChild(el('p', 'msg-empty', 'Нет данных прогона.')); return; }

  const table = el('table', 'docs-cmp');
  const thead = el('thead');
  const htr = el('tr');
  ['D', 'Реплика 1 → Follow-up', 'Восстановленный вопрос', 'Сырой', 'Восстан.', 'Судья'].forEach((t, i) => htr.appendChild(el('th', i >= 3 ? 'num' : null, t)));
  thead.appendChild(htr);
  table.appendChild(thead);
  const tbody = el('tbody');
  items.forEach(item => {
    const tr = el('tr');
    tr.appendChild(el('td', 'num', 'D' + item.id));
    const qtd = el('td');
    const qd = el('details');
    qd.appendChild(el('summary', null, '«' + item.followup + '»'));
    const box = el('div', 'eval-detail');
    box.appendChild(el('p', null, 'Реплика 1: ' + item.first_question));
    box.appendChild(el('p', null, 'Ожидание: ' + item.expected));
    box.appendChild(el('p', null, 'Сырой запрос: «' + item.raw_query_used + '»'));
    box.appendChild(el('p', null, 'Судья: ' + item.judge_verdict + ' — ' + item.judge_reason));
    const pa = el('details');
    pa.appendChild(el('summary', null, 'Ответ RAG'));
    pa.appendChild(el('pre', null, item.answer || '(пустой)'));
    box.appendChild(pa);
    qd.appendChild(box);
    qtd.appendChild(qd);
    tr.appendChild(qtd);
    tr.appendChild(el('td', null, item.rewrite_changed ? item.standalone_question : '—'));
    tr.appendChild(el('td', 'num', item.raw_hit ? '✓ ' + item.raw_hit_rank : '✗'));
    tr.appendChild(el('td', 'num', item.rewritten_hit ? '✓ ' + item.rewritten_hit_rank : '✗'));
    const jTd = el('td');
    jTd.appendChild(el('span', 'eval-verdict ' + (SEMANTIC_CLS[item.judge_verdict] || 'verdict-bad'), item.judge_verdict));
    tr.appendChild(jTd);
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  out.appendChild(table);
  out.appendChild(el('p', 'docs-note',
    'Сырой = follow-up ушёл в поиск как есть (как если бы памяти не было); '
    + 'восстан. = вопрос, восстановленный из истории диалога. '
    + 'Судья сверяет итоговый ответ с ожиданием для follow-up.'));
}

async function loadMem(){
  const results = document.getElementById('mem-results');
  try {
    // прогон уже идёт (открытие панели / F5 посреди запуска)? — показываем бар
    const pr = await fetch('/api/rag/memory/progress');
    const pd0 = await pr.json();
    if (pd0.running) await watchEvalProgress('', 'mem');
    const r = await fetch('/api/rag/memory');
    if (r.status === 404){
      memDot.className = 'dot';
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-empty',
        'Прогон ещё не выполнялся — нажмите «Запустить прогон».'));
      return;
    }
    const d = await r.json();
    if (!r.ok){
      memDot.className = 'dot err';
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-err', d.error || ('Ошибка: ' + r.status)));
      return;
    }
    renderMem(d);
    memDot.className = 'dot ok';
  } catch(e){
    memDot.className = 'dot err';
  }
}

async function runMem(){
  const btn = document.getElementById('mem-run');
  const results = document.getElementById('mem-results');
  const summary = document.getElementById('mem-summary');
  const prog = document.getElementById('mem-progress');
  const fill = document.getElementById('mem-progress-fill');
  const ptext = document.getElementById('mem-progress-text');
  btn.disabled = true;
  btn.textContent = 'Прогон идёт…';
  summary.innerHTML = '';
  results.innerHTML = '';
  prog.style.display = '';
  fill.style.width = '0%';
  ptext.textContent = 'Старт прогона…';
  try {
    const r = await fetch('/api/rag/memory', { method: 'POST' });
    const d = await r.json();
    if (!r.ok){
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-err', d.error || ('Ошибка: ' + r.status)));
      return;
    }
    const pd = await watchEvalProgress('', 'mem');
    if (pd.error){
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-err', pd.error));
      return;
    }
    await loadMem();
    memDot.className = 'dot ok';
  } catch(err){
    results.innerHTML = '';
    results.appendChild(el('p', 'msg-err', 'Ошибка запроса: ' + err));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Запустить прогон';
    prog.style.display = 'none';
  }
}

// Живой прогресс фонового прогона: бар + текст текущего шага (эндпоинт *-progress).
// kind: '' — короткий eval памяти, 'long/' — длинные сценарии.
async function watchEvalProgress(kind, prefix){
  const prog = document.getElementById(prefix + '-progress');
  const fill = document.getElementById(prefix + '-progress-fill');
  const ptext = document.getElementById(prefix + '-progress-text');
  prog.style.display = '';
  let pd;
  while (true){
    await new Promise(res => setTimeout(res, 1200));
    const pr = await fetch('/api/rag/memory/' + kind + 'progress');
    pd = await pr.json();
    if (pd.text) ptext.textContent = pd.text;
    if (pd.total) fill.style.width = Math.round(100 * pd.current / pd.total) + '%';
    if (!pd.running) return pd;
  }
}

document.getElementById('mem-run').addEventListener('click', runMem);

// ---------------------------------------- Длинные сценарии 10-15 сообщений

async function loadMemLong(){
  const results = document.getElementById('memlong-results');
  try {
    // прогон уже идёт (открытие панели / F5 посреди запуска)? — показываем бар
    const pr = await fetch('/api/rag/memory/long/progress');
    const pd0 = await pr.json();
    if (pd0.running) await watchEvalProgress('long/', 'memlong');
    const r = await fetch('/api/rag/memory/long');
    if (r.status === 404){
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-empty',
        'Длинные сценарии ещё не прогонялись — нажмите «Прогнать длинные сценарии».'));
      return;
    }
    const d = await r.json();
    if (!r.ok){
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-err', d.error || ('Ошибка: ' + r.status)));
      return;
    }
    renderMemLong(d);
  } catch(e){ /* панель не критична */ }
}

function renderMemLong(report){
  const s = report.summary || {};
  const meta = document.getElementById('memlong-meta');
  meta.innerHTML = '';
  meta.appendChild(el('span', 'docs-hint', 'Прогон от '
    + (report.built_at || '—').replace('T', ' ').slice(0, 16)
    + ' · модель ' + report.model + ' · режим ' + report.mode
    + ' · top-' + report.topk));

  const stats = document.getElementById('memlong-summary');
  stats.innerHTML = '';
  [
    ['Сценариев × сообщений', s.scenarios + ' × ' + Math.round((s.messages || 0) / (s.scenarios || 1))],
    ['Анафорических вопросов', s.anaphoric_questions],
    ['Сырая фраза: чанк найден', s.raw_hits + '/' + s.anaphoric_questions],
    ['Восстановленный: чанк найден', s.rewritten_hits + '/' + s.anaphoric_questions],
    ['Ответов с источниками', s.sources_covered + '/' + s.rag_answers
      + (s.sources_share !== undefined ? ' (' + Math.round(s.sources_share * 100) + '%)' : '')],
    ['Цель удержана (судья)', 'да ' + s.goal_yes + ' · частично ' + s.goal_partial + ' · нет ' + s.goal_no],
  ].forEach(([k, v]) => {
    const card = el('div', 'docs-stat');
    card.appendChild(el('div', 'k', k));
    card.appendChild(el('div', 'v', String(v)));
    stats.appendChild(card);
  });

  const out = document.getElementById('memlong-results');
  out.innerHTML = '';
  (report.items || []).forEach(sc => {
    const h = el('h3', null, 'Сценарий ' + sc.id + ' · ' + sc.title
      + ' (' + sc.messages + ' сообщ.) — цель: ' + sc.goal);
    out.appendChild(h);
    const facts = sc.task_facts || {};
    const factKeys = Object.keys(facts);
    if (factKeys.length){
      const fbox = el('div', 'eval-detail');
      fbox.appendChild(el('p', null, 'Память задачи к финалу (WM):'));
      factKeys.sort().forEach(k => {
        const p = el('p');
        p.appendChild(el('b', null, k));
        p.appendChild(document.createTextNode(': ' + facts[k]));
        fbox.appendChild(p);
      });
      out.appendChild(fbox);
    }
    const table = el('table', 'docs-cmp');
    const thead = el('thead');
    const htr = el('tr');
    ['№', 'Сообщение', 'Восстановленный вопрос', 'Сырой', 'Восстан.', 'Источники']
      .forEach((t, i) => htr.appendChild(el('th', i >= 3 ? 'num' : null, t)));
    thead.appendChild(htr);
    table.appendChild(thead);
    const tbody = el('tbody');
    sc.turns.forEach(t => {
      const tr = el('tr');
      tr.appendChild(el('td', 'num', t.n));
      const qtd = el('td');
      const qd = el('details');
      const kindLabel = t.kind === 'anaphoric' ? 'анфор.' : (t.kind === 'goal_check' ? 'цель' : 'полный');
      qd.appendChild(el('summary', null, '(' + kindLabel + ') ' + t.text));
      const box = el('div', 'eval-detail');
      if (t.expected) box.appendChild(el('p', null, 'Ожидание: ' + t.expected));
      if (t.standalone_question) box.appendChild(el('p', null, 'Восстановлено: «' + t.standalone_question + '»'));
      if (t.goal_verdict) box.appendChild(el('p', null, 'Судья (цель): ' + t.goal_verdict + ' — ' + (t.goal_reason || '')));
      const pa = el('details');
      pa.appendChild(el('summary', null, 'Ответ RAG'));
      pa.appendChild(el('pre', null, t.answer || '(пустой)'));
      box.appendChild(pa);
      qd.appendChild(box);
      qtd.appendChild(qd);
      tr.appendChild(qtd);
      tr.appendChild(el('td', null, t.standalone_question && t.kind !== 'full' ? t.standalone_question : '—'));
      tr.appendChild(el('td', 'num', t.raw_hit === undefined ? '—' : (t.raw_hit ? '✓ ' + t.raw_hit_rank : '✗')));
      tr.appendChild(el('td', 'num', t.rewritten_hit === undefined ? '—' : (t.rewritten_hit ? '✓ ' + t.rewritten_hit_rank : '✗')));
      tr.appendChild(el('td', 'num', t.has_sources ? '✓' : '✗'));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    out.appendChild(table);
  });
  out.appendChild(el('p', 'docs-note',
    'Сырой = анафорический вопрос ушёл в поиск как есть (без памяти); '
    + 'восстан. = вопрос, собранный пайплайном из истории + памяти задачи. '
    + 'Источники ✓ = на ответе есть чанки из базы. Цель проверяет судья-LLM '
    + 'на финальном сообщении сценария.'));
}

async function runMemLong(){
  const btn = document.getElementById('memlong-run');
  const results = document.getElementById('memlong-results');
  const summary = document.getElementById('memlong-summary');
  const prog = document.getElementById('memlong-progress');
  const fill = document.getElementById('memlong-progress-fill');
  const ptext = document.getElementById('memlong-progress-text');
  btn.disabled = true;
  btn.textContent = 'Прогон идёт…';
  summary.innerHTML = '';
  results.innerHTML = '';
  prog.style.display = '';
  fill.style.width = '0%';
  ptext.textContent = 'Старт прогона…';
  try {
    const r = await fetch('/api/rag/memory/long', { method: 'POST' });
    const d = await r.json();
    if (!r.ok){
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-err', d.error || ('Ошибка: ' + r.status)));
      return;
    }
    const pd = await watchEvalProgress('long/', 'memlong');
    if (pd.error){
      results.innerHTML = '';
      results.appendChild(el('p', 'msg-err', pd.error));
      return;
    }
    await loadMemLong();
  } catch(err){
    results.innerHTML = '';
    results.appendChild(el('p', 'msg-err', 'Ошибка запроса: ' + err));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Прогнать длинные сценарии';
    prog.style.display = 'none';
  }
}

document.getElementById('memlong-run').addEventListener('click', runMemLong);

// ------------------------------------------------ Память текущей сессии (просмотр)

const memviewOverlay = document.getElementById('memview-overlay');

document.getElementById('memview-btn').addEventListener('click', () => { memviewOverlay.classList.add('open'); loadMemView(); });
document.getElementById('memview-close').addEventListener('click', () => memviewOverlay.classList.remove('open'));
memviewOverlay.addEventListener('click', (e) => { if (e.target === memviewOverlay) memviewOverlay.classList.remove('open'); });
document.getElementById('memview-refresh').addEventListener('click', loadMemView);

async function loadMemView(){
  const factsSec = document.getElementById('memview-facts');
  const histSec = document.getElementById('memview-history');
  document.getElementById('memview-sid').textContent = 'сессия ' + sessionId.slice(0, 12) + '…';
  loadLtm();
  try {
    const r = await fetch('/api/session/' + sessionId);
    const d = await r.json();
    if (!r.ok){
      factsSec.innerHTML = ''; histSec.innerHTML = '';
      factsSec.appendChild(el('p', 'msg-err', d.error || ('Ошибка: ' + r.status)));
      return;
    }
    const facts = d.task_facts || {};
    const keys = Object.keys(facts);
    factsSec.innerHTML = '';
    factsSec.appendChild(el('h3', null, 'Память задачи (цель, ограничения, что уточнено)'));
    if (!keys.length){
      factsSec.appendChild(el('p', 'msg-empty',
        'Фактов пока нет — они появятся после первой реплики в диалоге.'));
    } else {
      const list = el('div', 'src-list');
      keys.sort().forEach(k => {
        const item = el('div', 'src-item');
        item.innerHTML = '<b>' + esc(k) + '</b> — ' + esc(facts[k]) +
          ' <button class="ltm-mini" data-promote="' + esc(k) + '" title="Перенести в долговременную память">→ LTM</button>';
        list.appendChild(item);
      });
      factsSec.appendChild(list);
      factsSec.appendChild(el('p', 'docs-hint',
        '«→ LTM» — перенести факт в долговременную память: он переживёт «Новый диалог» и станет учитываться во всех будущих чатах.'));
      list.querySelectorAll('[data-promote]').forEach(b =>
        b.addEventListener('click', () => promoteToLtm(b.getAttribute('data-promote'))));
    }
    const h = d.history || [];
    histSec.innerHTML = '';
    histSec.appendChild(el('h3', null, 'История диалога (' + h.length + ' сообщ.)'));
    if (!h.length){
      histSec.appendChild(el('p', 'msg-empty', 'История пуста.'));
    } else {
      const list = el('div', 'src-list');
      h.forEach((m, i) => {
        const item = el('div', 'src-item');
        const who = m.role === 'user' ? '<b>Пользователь</b>' : '<b>Ассистент</b>';
        const text = m.content.length > 220 ? m.content.slice(0, 220) + '…' : m.content;
        item.innerHTML = (i + 1) + '. ' + who + ' · ' + esc(text);
        list.appendChild(item);
      });
      histSec.appendChild(list);
    }
  } catch(e){
    factsSec.innerHTML = '';
    factsSec.appendChild(el('p', 'msg-err', 'Ошибка запроса: ' + e));
  }
}

// --------------------------------------------------- Долговременная память (LTM)

const LTM_CAT_LABEL = { profile: 'Профиль', decision: 'Решения', knowledge: 'Знания' };
const LTM_POLICY_LABEL = { latest: 'перезапись', append: 'список', ttl: 'до конца задачи' };

async function loadLtm(){
  const sec = document.getElementById('memview-ltm');
  sec.innerHTML = '';
  sec.appendChild(el('h3', null, 'Долговременная память (профиль · решения · знания)'));
  let d;
  try {
    const r = await fetch('/api/ltm');
    d = await r.json();
    if (!r.ok){ sec.appendChild(el('p', 'msg-err', d.error || ('Ошибка: ' + r.status))); return; }
  } catch(e){ sec.appendChild(el('p', 'msg-err', 'Ошибка запроса: ' + e)); return; }

  const entries = d.entries || [];
  const byCat = {};
  entries.forEach(e => { (byCat[e.category] = byCat[e.category] || []).push(e); });
  const cats = ['profile', 'decision', 'knowledge'].filter(c => byCat[c] && byCat[c].length);

  if (!entries.length){
    sec.appendChild(el('p', 'msg-empty',
      'Записей нет. Добавьте факт формой ниже или перенесите «→ LTM» из памяти задачи.'));
  } else {
    const list = el('div', 'src-list');
    cats.forEach(cat => {
      byCat[cat].forEach(e => {
        const item = el('div', 'src-item');
        const ts = (e.updated_at || '').replace('T', ' ').slice(0, 16);
        if (e.policy === 'append' && Array.isArray(e.values)){
          item.innerHTML = '<b>[' + esc(LTM_CAT_LABEL[cat] || cat) + ']</b> ' + esc(e.key) +
            ' <span class="ltm-badge">список</span>' +
            ' <button class="ltm-mini" data-del="' + e.id + '">✕</button>';
          const sub = el('div', 'ltm-values');
          e.values.forEach(v => {
            sub.appendChild(el('div', null, '· ' + (v.at || '').replace('T',' ').slice(0,16) + ' — ' + v.value));
          });
          item.appendChild(sub);
        } else {
          item.innerHTML = '<b>[' + esc(LTM_CAT_LABEL[cat] || cat) + ']</b> ' + esc(e.key) +
            ' — ' + esc(e.value) +
            ' <span class="ltm-badge">' + esc(LTM_POLICY_LABEL[e.policy] || e.policy) + ' · ' + esc(ts) + '</span>' +
            ' <button class="ltm-mini" data-del="' + e.id + '">✕</button>';
        }
        list.appendChild(item);
      });
    });
    list.querySelectorAll('[data-del]').forEach(b =>
      b.addEventListener('click', () => deleteLtm(Number(b.getAttribute('data-del')))));
    sec.appendChild(list);
  }

  const tools = el('div', 'docs-row');
  tools.style.marginTop = '10px';
  const clearBtn = el('button', 'docs-btn danger', 'Очистить LTM');
  clearBtn.type = 'button';
  clearBtn.addEventListener('click', async () => {
    if (!confirm('Удалить все записи долговременной памяти?')) return;
    await fetch('/api/ltm/clear', { method: 'POST' });
    loadLtm();
  });
  tools.appendChild(clearBtn);
  sec.appendChild(tools);

  const form = el('div', 'ltm-form');
  const catSel = el('select', 'ltm-input');
  ['profile', 'decision', 'knowledge'].forEach(c => {
    const o = document.createElement('option');
    o.value = c; o.textContent = LTM_CAT_LABEL[c];
    catSel.appendChild(o);
  });
  const polSel = el('select', 'ltm-input');
  ['latest', 'append', 'ttl'].forEach(p => {
    const o = document.createElement('option');
    o.value = p; o.textContent = LTM_POLICY_LABEL[p];
    polSel.appendChild(o);
  });
  const keyIn = el('input', 'ltm-input'); keyIn.placeholder = 'ключ, напр. стиль ответа';
  const valIn = el('input', 'ltm-input ltm-grow'); valIn.placeholder = 'значение';
  const addBtn = el('button', 'docs-btn primary', 'Сохранить');
  addBtn.type = 'button';
  addBtn.addEventListener('click', async () => {
    if (!keyIn.value.trim() || !valIn.value.trim()) return;
    await fetch('/api/ltm/upsert', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ category: catSel.value, policy: polSel.value,
                             key: keyIn.value, value: valIn.value })
    });
    loadLtm();
  });
  [catSel, polSel, keyIn, valIn, addBtn].forEach(x => form.appendChild(x));
  sec.appendChild(form);

  const journal = d.journal || [];
  if (journal.length){
    const jWrap = el('details', 'ltm-journal');
    jWrap.appendChild(el('summary', null, 'Журнал памяти (' + journal.length + ')'));
    const jList = el('div', 'src-list');
    journal.forEach(j => {
      const item = el('div', 'src-item');
      item.innerHTML = '<span class="ltm-jt">' + esc((j.at || '').replace('T', ' ').slice(0, 16)) +
        ' ' + esc(j.action) + '</span> ' + esc(j.note || (j.key + ': ' + (j.old || '—') + ' → ' + (j.new || '—')));
      jList.appendChild(item);
    });
    jWrap.appendChild(jList);
    sec.appendChild(jWrap);
  }
}

async function deleteLtm(id){
  await fetch('/api/ltm/delete', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id })
  });
  loadLtm();
}

async function promoteToLtm(key){
  await fetch('/api/ltm/promote', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: sessionId, keys: [key], remove: true })
  });
  loadMemView();
}

</script>
</body>
</html>"""


@app.route("/")
def index():
    return render_template_string(HTML, model=MODELS[0])


@app.route("/api/chat", methods=["POST"])
def api_chat():
    data = request.get_json(silent=True) or {}
    message = (data.get("message") or "").strip()
    mode = data.get("mode") or "agent"  # agent | plain | rag
    session_id = str(data.get("session_id") or "").strip()
    if not message:
        return jsonify({"reply": None, "error": "Запрос не может быть пустым."}), 400
    # Память диалога (день 25): загружаем историю сессии; неполные вопросы
    # («а как это настроить?») восстанавливаются из неё перед поиском.
    # Память задачи (усиление, WM из task-15): блок фактов (цель,
    # ограничения, что уточнено) обновляется каждой репликой пользователя
    # и уходит system-сообщением в каждый запрос.
    from . import memory

    def remember_turn(role: str, content: str) -> None:
        """Дописать реплику в историю сессии (если сессия есть)."""
        if session_id:
            memory.append_turn(session_id, role, content)

    if session_id:
        task_facts = memory.update_session_task_facts(session_id, message)
    else:
        task_facts = {}
    history = memory.load_history(session_id) if session_id else []
    try:
        if mode in ("plain", "rag-vector", "rag-full"):
            from . import rag

            if mode.startswith("rag"):
                # вопрос -> retrieval (вектор или rewrite+гибрид+реранкинг) -> LLM
                retrieval_mode = "full" if mode == "rag-full" else "vector"
                result = rag.answer_rag(message, history=history,
                                        task_facts=task_facts,
                                        mode=retrieval_mode)
                reply = result["answer"]
                remember_turn("user", message)
                remember_turn("assistant", reply)
                return jsonify({
                    "reply": reply,
                    "mode": mode,
                    "session_id": session_id or None,
                    "history_turns": len(history) // 2,
                    "dialog_rewritten_question": result["dialog_rewritten_from"],
                    "dialog_question": result["dialog_question"],
                    "task_facts": task_facts or None,
                    "sources": result["sources"],
                    "quotes": result["quotes"],
                    "quote_stats": result["quote_stats"],
                    "refused": result["refused"],
                    "refuse_reason": result["refuse_reason"],
                    "context_chars": result["context_chars"],
                    "retrieval": result["retrieval"],
                    "rewritten_query": result["rewritten_query"],
                    "tool_calls_used": 0,
                    "steps": 1,
                    "requests": [],
                    "tool_trace": [],
                    "error": None,
                    "model": MODEL,
                })
            reply = rag.answer_plain(message, history=history,
                                     task_facts=task_facts)
            remember_turn("user", message)
            remember_turn("assistant", reply)
            return jsonify({
                "reply": reply,
                "mode": "plain",
                "session_id": session_id or None,
                "history_turns": len(history) // 2,
                "task_facts": task_facts or None,
                "tool_calls_used": 0,
                "steps": 1,
                "requests": [],
                "tool_trace": [],
                "error": None,
                "model": MODEL,
            })
        agent = Agent()
        result = agent.ask(message, history=history, task_facts=task_facts)
        remember_turn("user", message)
        remember_turn("assistant", result["reply"])
        return jsonify({
            "reply": result["reply"],
            "mode": "agent",
            "session_id": session_id or None,
            "history_turns": len(history) // 2,
            "task_facts": task_facts or None,
            "tool_calls_used": result["tool_calls_used"],
            "steps": result["steps"],
            "requests": result.get("requests", []),
            "tool_trace": result.get("tool_trace", []),
            "error": None,
            "model": MODEL,
        })
    except Exception as exc:
        return jsonify({"reply": None, "error": str(exc), "model": MODEL})


@app.route("/api/session/<session_id>", methods=["GET"])
def api_session_get(session_id: str):
    """История диалога сессии — клиент восстанавливает чат после перезагрузки."""
    from . import memory

    history = memory.load_history(session_id)
    if not history and not memory._session_path(session_id):
        return jsonify({"error": "некорректный id сессии"}), 400
    return jsonify({"session_id": session_id, "history": history,
                    "task_facts": memory.load_task_facts(session_id) or None})


@app.route("/api/session/<session_id>", methods=["DELETE"])
def api_session_delete(session_id: str):
    """Сброс памяти диалога (кнопка «Новый диалог»).

    Конец задачи: краткосрочная память очищается, а ttl-факты долговременной
    памяти («до конца задачи») удаляются; записи latest/append остаются.
    """
    from . import ltm, memory

    if not memory._session_path(session_id):
        return jsonify({"error": "некорректный id сессии"}), 400
    memory.clear_history(session_id)
    ttl_removed = ltm.purge_ttl()
    return jsonify({"session_id": session_id, "history": [],
                    "ltm_ttl_removed": ttl_removed})


# ----------------------------------------------------------------- LTM роуты

@app.route("/api/ltm", methods=["GET"])
def api_ltm_get():
    """Долговременная память: записи + журнал изменений (панель «Память сессии»)."""
    from . import ltm

    return jsonify({"entries": ltm.list_entries(), "journal": ltm.list_journal(30)})


@app.route("/api/ltm/upsert", methods=["POST"])
def api_ltm_upsert():
    """Записать/обновить факт LTM (форма в панели; повторная запись обновляет)."""
    from . import ltm

    payload = request.get_json(silent=True) or {}
    try:
        entry_id, action = ltm.upsert(
            payload.get("category") or "", payload.get("key") or "",
            payload.get("value") or "",
            policy=payload.get("policy") or None,
            source=payload.get("source") or "manual",
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({"id": entry_id, "action": action})


@app.route("/api/ltm/delete", methods=["POST"])
def api_ltm_delete():
    """Удалить запись LTM по id (кнопка ✕)."""
    from . import ltm

    payload = request.get_json(silent=True) or {}
    try:
        entry_id = int(payload.get("id"))
    except (TypeError, ValueError):
        return jsonify({"error": "некорректный id"}), 400
    if not ltm.delete_entry(entry_id):
        return jsonify({"error": "запись не найдена"}), 404
    return jsonify({"deleted": entry_id})


@app.route("/api/ltm/clear", methods=["POST"])
def api_ltm_clear():
    """Полная очистка долговременной памяти (кнопка «Очистить LTM»)."""
    from . import ltm

    return jsonify({"removed": ltm.clear()})


@app.route("/api/ltm/promote", methods=["POST"])
def api_ltm_promote():
    """Перенести факты задачи (WM) в долговременную память.

    payload: {session_id, keys?: [...], remove?: bool} — keys пуст/None:
    переносятся все факты; remove=true: перенесённые удаляются из WM сессии.
    """
    from . import ltm, memory

    payload = request.get_json(silent=True) or {}
    session_id = payload.get("session_id") or ""
    if not memory._session_path(session_id):
        return jsonify({"error": "некорректный id сессии"}), 400
    facts = memory.load_task_facts(session_id) or {}
    keys = payload.get("keys") or None
    moved = ltm.promote(facts, keys=keys)
    removed = 0
    if payload.get("remove") and moved:
        remaining = {k: v for k, v in facts.items() if k not in moved}
        memory.set_session_task_facts(session_id, remaining)
        removed = len(moved)
    return jsonify({"moved": moved, "removed_from_wm": removed})


@app.route("/api/rag/eval", methods=["GET"])
def api_rag_eval_latest():
    """Последний сохранённый прогон оценки RAG (data/reports/rag_eval_latest.json)."""
    from . import eval_rag

    report = eval_rag.load_latest_report()
    if report is None:
        return jsonify({"error": "прогон ещё не выполнялся — нажмите «Запустить прогон»"}), 404
    return jsonify(report)


@app.route("/api/rag/eval", methods=["POST"])
def api_rag_eval_run():
    """Прогнать 10 контрольных вопросов и сохранить отчёт (занимает минуты)."""
    from . import eval_rag

    try:
        report = eval_rag.run_eval()
    except Exception as exc:
        return jsonify({"error": f"прогон не удался: {exc}"}), 500
    return jsonify(report)


@app.route("/api/rag/v2", methods=["GET"])
def api_rag_v2_latest():
    """Последний отчёт сравнения retrieval-стратегий (rag_v2_latest.json)."""
    from . import eval_rerank

    report = eval_rerank.load_latest_report()
    if report is None:
        return jsonify({"error": "сравнение ещё не выполнялось — нажмите «Прогнать сравнение»"}), 404
    return jsonify(report)


@app.route("/api/rag/v2", methods=["POST"])
def api_rag_v2_run():
    """Прогнать сравнение 6 режимов x 2 индекса на 10 вопросах (+ rewrite LLM)."""
    from . import eval_rerank

    try:
        report = eval_rerank.run_eval()
    except Exception as exc:
        return jsonify({"error": f"сравнение не удалось: {exc}"}), 500
    return jsonify(report)


@app.route("/api/rag/citations", methods=["GET"])
def api_rag_citations_latest():
    """Последний отчёт цитат/анти-галлюцинаций (rag_citations_latest.json)."""
    from . import eval_citations

    report = eval_citations.load_latest_report()
    if report is None:
        return jsonify({"error": "прогон ещё не выполнялся — нажмите «Запустить прогон»"}), 404
    return jsonify(report)


@app.route("/api/rag/citations", methods=["POST"])
def api_rag_citations_run():
    """Прогнать 10 вопросов + 5 ловушек с проверкой цитат (занимает минуты)."""
    from . import eval_citations

    try:
        report = eval_citations.run_eval()
    except Exception as exc:
        return jsonify({"error": f"прогон не удался: {exc}"}), 500
    return jsonify(report)


@app.route("/api/rag/memory", methods=["GET"])
def api_rag_memory_latest():
    """Последний отчёт памяти диалога (rag_memory_latest.json)."""
    from . import eval_memory

    report = eval_memory.load_latest_report()
    if report is None:
        return jsonify({"error": "прогон ещё не выполнялся — нажмите «Запустить прогон»"}), 404
    return jsonify(report)


@app.route("/api/rag/memory", methods=["POST"])
def api_rag_memory_run():
    """Запустить прогон 5 диалогов в фоне; прогресс — GET /api/rag/memory/progress."""
    with _eval_progress_lock:
        state = _eval_progress["memory"]
        if state["running"]:
            return jsonify({"error": "прогон уже выполняется"}), 409
        state.update({"running": True, "done": False, "text": "Старт прогона…",
                      "current": 0, "total": 0, "error": None})
    threading.Thread(target=_run_memory_eval_bg, daemon=True).start()
    return jsonify({"started": True})


@app.route("/api/rag/memory/progress", methods=["GET"])
def api_rag_memory_progress():
    """Текущий шаг фонового прогона памяти диалога (бар в панели)."""
    return jsonify(_eval_progress_get("memory"))


@app.route("/api/rag/memory/long", methods=["GET"])
def api_rag_memory_long_latest():
    """Последний отчёт длинных сценариев (rag_memory_long_latest.json)."""
    from . import eval_memory_long

    report = eval_memory_long.load_latest_report()
    if report is None:
        return jsonify({"error": "длинные сценарии ещё не прогонялись"}), 404
    return jsonify(report)


@app.route("/api/rag/memory/long", methods=["POST"])
def api_rag_memory_long_run():
    """Запустить 2 длинных сценария в фоне; прогресс — GET /api/rag/memory/long/progress."""
    with _eval_progress_lock:
        state = _eval_progress["memory_long"]
        if state["running"]:
            return jsonify({"error": "прогон уже выполняется"}), 409
        state.update({"running": True, "done": False, "text": "Старт прогона…",
                      "current": 0, "total": 0, "error": None})
    threading.Thread(target=_run_memory_long_eval_bg, daemon=True).start()
    return jsonify({"started": True})


@app.route("/api/rag/memory/long/progress", methods=["GET"])
def api_rag_memory_long_progress():
    """Текущий шаг фонового прогона длинных сценариев (бар в панели)."""
    return jsonify(_eval_progress_get("memory_long"))


@app.route("/api/docs")
def api_docs():
    """Статус индекса документов (задание 21): корпус + сравнение стратегий.

    Если индексы ещё не собраны — собирает обе стратегии (idempotent).
    """
    from . import indexer

    try:
        data = indexer.ensure_built()
    except Exception as exc:
        return jsonify({"error": f"индекс не удалось построить: {exc}"}), 500
    data["uploads"] = indexer.list_uploads()
    data["stale"] = indexer.is_stale()
    return jsonify(data)


@app.route("/api/docs/upload", methods=["POST"])
def api_docs_upload():
    """Загрузить текстовый файл в data/uploads/ (multipart, поле 'file').

    Файл попадает в корпус при пересборке индекса.
    """
    from . import indexer

    f = request.files.get("file")
    if f is None or not f.filename:
        return jsonify({"error": "файл не получен (ждём multipart-поле 'file')"}), 400
    try:
        rel = indexer.add_upload(f.filename, f.read())
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({"file": rel})


@app.route("/api/docs/upload/delete", methods=["POST"])
def api_docs_upload_delete():
    """Удалить загруженный файл ({"name": ...}) из data/uploads/."""
    from . import indexer

    data = request.get_json(silent=True) or {}
    name = str(data.get("name") or "")
    try:
        indexer.remove_upload(name)
    except FileNotFoundError:
        return jsonify({"error": "файл не найден в uploads"}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify({"removed": name, "uploads": indexer.list_uploads()})


@app.route("/api/docs/clear", methods=["POST"])
def api_docs_clear():
    """Сброс: удалить все загруженные файлы (data/uploads/) и собрать пустой индекс."""
    from . import indexer

    try:
        return jsonify(indexer.clear_index())
    except Exception as exc:
        return jsonify({"error": f"сброс не удался: {exc}"}), 500


@app.route("/api/docs/search", methods=["POST"])
def api_docs_search():
    """Поиск по индексу: режимы vector/bm25/hybrid/rerank (день 23)."""
    from . import indexer, rerank

    data = request.get_json(silent=True) or {}
    query = str(data.get("query") or "").strip()
    strategy = "structural" if str(data.get("strategy") or "") == "structural" else "fixed"
    mode = str(data.get("mode") or "vector")
    dropped = None
    if not query:
        return jsonify({"error": "запрос не может быть пустым"}), 400
    try:
        if mode == "bm25":
            results = rerank.bm25_search(strategy, query, topk=5)
        elif mode == "hybrid":
            results = rerank.hybrid_search(strategy, query, topk=5)
        elif mode == "rerank":
            ex = rerank.retrieve_ex(query, strategy=strategy, mode="rerank", topk=5)
            results = ex["chunks"]
            dropped = ex["diagnostics"].get("dropped_by_threshold")
        else:
            mode = "vector"
            results = indexer.search(strategy, query, topk=5)
    except Exception as exc:
        return jsonify({"error": f"поиск не удался: {exc}"}), 500
    if indexer.index_chunk_count(strategy) == 0:
        return jsonify({"error": "в индексе нет чанков — загрузите файлы в панели «Индекс»"}), 404
    if not results:
        hint = ("ничего не найдено — попробуйте слова, которые есть в документах"
                if mode != "rerank" else
                f"ничего не найдено: порог {rerank.SIM_THRESHOLD} отсеял все "
                f"кандидаты — снизьте порог или ищите в режиме гибрида")
        return jsonify({"error": hint}), 404
    return jsonify({"strategy": strategy, "query": query, "mode": mode,
                    "dropped_by_threshold": dropped,
                    "results": results})


@app.route("/api/docs/rebuild", methods=["POST"])
def api_docs_rebuild():
    """Пересобрать оба индекса и сравнение (collect -> chunk -> embed -> save)."""
    from . import indexer

    try:
        indexer.build_index()
    except Exception as exc:
        return jsonify({"error": f"пересборка не удалась: {exc}"}), 500
    return jsonify(indexer.ensure_built())


def main() -> None:
    app.run(host="0.0.0.0", port=5000)


if __name__ == "__main__":
    main()
