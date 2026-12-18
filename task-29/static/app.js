"use strict";
const $ = (id) => document.getElementById(id);
const sid = Math.random().toString(36).slice(2, 10);
let busy = false;

async function loadEnv() {
  const env = await (await fetch("/api/env")).json();
  const dot = $("ollama-dot"), txt = $("ollama-text"), sel = $("model-select");
  sel.innerHTML = "";
  if (env.ollama_running) {
    dot.className = "dot ok";
    txt.textContent = "Ollama · " + env.index_chunks + " чанков";
    for (const m of env.models) {
      const o = document.createElement("option");
      o.value = m; o.textContent = m;
      sel.appendChild(o);
    }
    if (env.models.includes(env.default_model)) sel.value = env.default_model;
  } else {
    dot.className = "dot err";
    txt.textContent = "Ollama не запущена";
    $("start-btn").style.display = "";
    const o = document.createElement("option");
    o.textContent = "— нет локальных моделей —";
    sel.appendChild(o);
  }
  if (env.cloud_available) {
    const o = document.createElement("option");
    o.value = "cloud:" + env.cloud_model;
    o.textContent = "облако · " + env.cloud_model;
    sel.appendChild(o);
  }
  const st = $("strategy-select");
  st.innerHTML = "";
  for (const [k, v] of Object.entries(env.strategies)) {
    const o = document.createElement("option");
    o.value = k; o.textContent = "контекст: " + v;
    st.appendChild(o);
  }
  st.value = "compress";
}

$("start-btn").onclick = async () => {
  $("start-btn").disabled = true;
  $("start-btn").textContent = "Запускаю…";
  await fetch("/api/start-ollama", { method: "POST" });
  await loadEnv();
  $("start-btn").disabled = false;
  $("start-btn").style.display = "none";
};

// Установить оптимальную конфигурацию локальной модели (из LLM-бенчмарка).
$("apply-opt").onclick = async () => {
  try {
    const r = await (await fetch("/api/llm-bench")).json();
    const sel = $("model-select");
    const st = $("strategy-select");
    const ctx = $("ctx-select");
    if (r.empty) throw new Error("Результатов бенчмарка нет — запустите python bench_llm.py");
    const ap = r.chosen_apply || {};
    const before = sel.value + "|" + st.value + "|" + ctx.value;
    const localModel = (ap.model || "").trim();
    let found = false;
    for (const o of sel.options) { if (o.value === localModel) { sel.value = localModel; found = true; break; } }
    if (!found) throw new Error("Модель «" + localModel + "» не найдена в списке — проверьте Ollama");
    const strat = r.strategy || "compress";
    let stFound = false;
    for (const o of st.options) { if (o.value === strat) { st.value = strat; stFound = true; break; } }
    if (!stFound) throw new Error("Стратегия «" + strat + "» недоступна");
    const numCtx = String(ap.num_ctx || 4096);
    let cFound = false;
    for (const o of ctx.options) { if (o.value === numCtx) { ctx.value = numCtx; cFound = true; break; } }
    if (!cFound) throw new Error("Окно ctx " + numCtx + " недоступно");
    const after = sel.value + "|" + st.value + "|" + ctx.value;
    flash("apply-opt", before === after
      ? "уже оптимально: " + (ap.config || "")
      : "установлено: " + (ap.config || "") + " · " + strat + " · ctx " + numCtx);
  } catch (e) {
    alert(e.message || "Не удалось применить конфигурацию");
  }
};

// Короткая подсказка поверх кнопки после применения.
function flash(id, msg) {
  const btn = $("apply-opt");
  const old = btn.textContent;
  btn.textContent = "✓ " + msg;
  btn.classList.add("opt-flash");
  setTimeout(() => { btn.textContent = old; btn.classList.remove("opt-flash"); }, 2600);
}

$("tab-chat").onclick = () => switchTab("chat");
$("tab-report").onclick = () => switchTab("report");
$("tab-llm").onclick = () => switchTab("llm");
function switchTab(name) {
  $("chat").style.display = name === "chat" ? "flex" : "none";
  $("report").style.display = name === "report" ? "block" : "none";
  $("llmbench").style.display = name === "llm" ? "block" : "none";
  $("report").classList.toggle("active", name === "report");
  $("llmbench").classList.toggle("active", name === "llm");
  $("tab-chat").classList.toggle("active", name === "chat");
  $("tab-report").classList.toggle("active", name === "report");
  $("tab-llm").classList.toggle("active", name === "llm");
  if (name === "report") loadReport();
  if (name === "llm") loadLlmBench();
}

async function loadReport() {
  const r = await (await fetch("/api/report")).json();
  const el = $("report-body");
  if (r.empty) {
    el.innerHTML = "<h2>Отчёта пока нет</h2><p class=\"bnote\">Запустите <code>python eval.py</code> — " +
      "прогон 10 контрольных вопросов по всем конфигурациям; результаты появятся здесь.</p>";
    return;
  }
  const cls = (v, ok, mid) => v >= ok ? "good" : v >= mid ? "warn" : "bad";
  let html = "<h2>Сводка: локальный RAG vs облако (10 контрольных вопросов)</h2>" +
    "<p class=\"bnote\">Каждая конфигурация — тот же пайплайн, меняется модель/контекст/схема. Полные записи — rag_results.json.</p>" +
    "<table class=\"bt\"><thead><tr><th>конфигурация</th><th>что это</th><th class=\"n\">верных</th><th class=\"n\">факт/7</th>" +
    "<th class=\"n\">ловушки</th><th class=\"n\">сочинил</th><th class=\"n\">формат</th><th class=\"n\">ретраи</th><th class=\"n\">ср. время</th><th class=\"n\">tok/с</th></tr></thead><tbody>";
  for (const s of r.summary) {
    html += "<tr><td><b>" + s.config + "</b></td><td>" + (r.labels[s.config] || "") + "</td>" +
      "<td class=\"n " + cls(s.correct, 8, 5) + "\">" + s.correct + "/10</td>" +
      "<td class=\"n\">" + s.correct_factual + "/" + s.n_factual + "</td>" +
      "<td class=\"n " + (s.traps_refused === 3 ? "good" : "bad") + "\">" + s.traps_refused + "/3</td>" +
      "<td class=\"n " + (s.hallucinated ? "bad" : "good") + "\">" + s.hallucinated + "</td>" +
      "<td class=\"n\">" + s.format_ok + "/10</td>" +
      "<td class=\"n\">" + s.retries + "</td>" +
      "<td class=\"n\">" + s.avg_wall_s + " с</td>" +
      "<td class=\"n\">" + s.avg_gen_tps + "</td></tr>";
  }
  html += "</tbody></table>";
  if (r.lost.length || r.gained.length) {
    html += "<h2>Потери от урезанного контекста (тот же llama3.2)</h2><ul class=\"limits\">" +
      "<li>Из-за бюджетного контекста потеряно вопросов: <b>" +
      (r.lost.length ? r.lost.join(", ") : "—") + "</b></li>" +
      "<li>Неожиданно спаслось (меньше шума): <b>" +
      (r.gained.length ? r.gained.join(", ") : "—") + "</b></li></ul>";
  }
  html += "<h2>Выводы</h2><ul class=\"limits\">" +
    r.conclusions.map((c) => "<li>" + c + "</li>").join("") + "</ul>";
  el.innerHTML = html;
}

async function loadLlmBench() {
  const r = await (await fetch("/api/llm-bench")).json();
  const el = $("llmbench-body");
  if (r.empty) {
    el.innerHTML = "<h2>LLM-бенчмарка пока нет</h2><p class=\"bnote\">Запустите " +
      "<code>python bench_llm.py</code> — прогон вариантов локальной модели " +
      "(квантование/размер/контекст/промпт) на 10 контрольных вопросах; результаты " +
      "появятся здесь из bench_results.json.</p>";
    return;
  }
  if (r.error) {
    el.innerHTML = "<p class=\"bnote\">" + r.error + "</p>";
    return;
  }
  const win = r.summary.find((x) => x.config === r.chosen);
  const cls = (v, ok, mid) => v >= ok ? "good" : v >= mid ? "warn" : "bad";
  let html = "<h2>Оптимизация локальной LLM: квантование · размер · контекст · промпт</h2>" +
    "<p class=\"bnote\">Один пайплайн RAG, один набор из 10 контрольных вопросов; меняется только " +
    "модель/квантование, окно и промпт-шаблон. Замеры: верность ответов, память (веса/VRAM/RAM), " +
    "ток/с, время до первого токена (TTFT), время на вопрос. Сводка на " +
    (r.saved_at || "") + (r.machine && r.machine.ram_gb ? " · RAM " + r.machine.ram_gb + " ГБ · CPU " + r.machine.cpu + " #" : "") +
    ". Полные записи — bench_results.json.</p>";
  if (win) {
    html += "<p class=\"bnote\">Выбранный вариант: <b class=\"good\">" + win.desc + "</b> — " +
      win.correct + "/10, ловушек " + win.traps_refused + "/3, выдумок " + win.hallucinated +
      ", вес " + win.weights_gb + " ГБ.</p>";
  }
  html += "<table class=\"bt\"><thead><tr><th>вариант</th><th>что это</th><th class=\"n\">верных</th>" +
    "<th class=\"n\">факт/7</th><th class=\"n\">ловушки</th><th class=\"n\">выдумки</th>" +
    "<th class=\"n\">вес,ГБ</th><th class=\"n\">VRAM,МБ</th><th class=\"n\">RAM,МБ</th>" +
    "<th class=\"n\">ток/с</th><th class=\"n\">TTFT,с</th><th class=\"n\">время,с</th><th class=\"n\">ретраи</th></tr></thead><tbody>";
  for (const s of r.summary) {
    const isChosen = s.config === r.chosen;
    html += "<tr" + (isChosen ? " class=\"chosen-row\"" : "") + ">" +
      "<td><b>" + s.config + (isChosen ? " ★" : "") + "</b></td>" +
      "<td>" + (s.desc || "") + "</td>" +
      "<td class=\"n " + cls(s.correct, 8, 5) + "\">" + s.correct + "/10</td>" +
      "<td class=\"n\">" + s.correct_factual + "/" + s.n_factual + "</td>" +
      "<td class=\"n " + (s.traps_refused === 3 ? "good" : "bad") + "\">" + s.traps_refused + "/3</td>" +
      "<td class=\"n " + (s.hallucinated ? "bad" : "good") + "\">" + s.hallucinated + "</td>" +
      "<td class=\"n\">" + s.weights_gb + "</td>" +
      "<td class=\"n\">" + s.vram_mb + "</td>" +
      "<td class=\"n\">" + s.ram_mb + "</td>" +
      "<td class=\"n\">" + s.avg_gen_tps + "</td>" +
      "<td class=\"n\">" + s.avg_ttft_s + "</td>" +
      "<td class=\"n\">" + s.avg_wall_s + "</td>" +
      "<td class=\"n\">" + s.retries + "</td></tr>";
  }
  html += "</tbody></table>";
  html += "<h2>Почему такой вариант</h2><ul class=\"limits\">" +
    r.conclusions.map((c) => "<li>" + c + "</li>").join("") + "</ul>";
  el.innerHTML = html;
}

function addRow(role) {
  const hero = $("hero");
  if (hero) hero.remove();
  const row = document.createElement("div");
  row.className = "row " + role;
  const b = document.createElement("div");
  b.className = "bubble";
  row.appendChild(b);
  $("chat").appendChild(row);
  $("chat").scrollTop = $("chat").scrollHeight;
  return b;
}

function renderSources(container, sources) {
  if (!sources || !sources.length) return;
  const wrap = document.createElement("div");
  wrap.className = "src";
  for (const s of sources) {
    const c = document.createElement("div");
    c.className = "src-card";
    const f = document.createElement("div");
    f.className = "file"; f.textContent = s.file || "источник";
    const q = document.createElement("div");
    q.className = "quote"; q.textContent = s.quote || "";
    c.appendChild(f); c.appendChild(q);
    wrap.appendChild(c);
  }
  container.appendChild(wrap);
}

function chipLine(container, items) {
  const line = document.createElement("div");
  line.className = "chips-line";
  for (const [text, cls] of items) {
    const s = document.createElement("span");
    s.className = "mini-chip" + (cls ? " " + cls : "");
    s.textContent = text;
    line.appendChild(s);
  }
  container.appendChild(line);
}

function phaseLine(phases, name, text, done) {
  let el = phases.querySelector("[data-ph=\"" + name + "\"]");
  if (!el) {
    el = document.createElement("div");
    el.className = "ph"; el.dataset.ph = name;
    const b = document.createElement("b");
    b.textContent = name;
    const t = document.createElement("span");
    if (!done) { const d = document.createElement("span"); d.className = "s-dot"; t.appendChild(d); }
    t.appendChild(document.createTextNode(" " + text));
    el.appendChild(b); el.appendChild(t);
    phases.appendChild(el);
  } else {
    const t = el.querySelector("span");
    t.textContent = text;
  }
  if (done) el.classList.add("done");
  $("chat").scrollTop = $("chat").scrollHeight;
}

$("ask-form").onsubmit = async (e) => {
  e.preventDefault();
  if (busy) return;
  const question = $("msg").value.trim();
  if (!question) return;
  const model = $("model-select").value;
  const provider = model.startsWith("cloud:") ? "cloud" : "local";
  busy = true;
  $("send").disabled = true;
  $("msg").value = "";
  addRow("user").textContent = question;
  const ab = addRow("assistant");
  const phases = document.createElement("div");
  phases.className = "phases";
  ab.appendChild(phases);

  const params = new URLSearchParams({
    question, provider,
    model: model.replace(/^cloud:/, ""),
    strategy: $("strategy-select").value,
    num_ctx: $("ctx-select").value,
  });
  let attemptsLog = [];
  try {
    const resp = await fetch("/api/ask?" + params.toString());
    if (!resp.ok || !resp.body) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error || ("HTTP " + resp.status));
    }
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    let finalData = null;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const evLine = chunk.split("\n").find((l) => l.startsWith("event: "));
        const dataLine = chunk.split("\n").find((l) => l.startsWith("data: "));
        if (!evLine || !dataLine) continue;
        const ev = evLine.slice(7).trim();
        const data = JSON.parse(dataLine.slice(6));
        if (ev === "retrieval") {
          const list = data.chunks.slice(0, 3).map((c) => c.title).join(", ");
          phaseLine(phases, "поиск", "найдено чанков: " + data.k +
            " (" + data.ms + " мс): " + list, true);
          phaseLine(phases, "контекст", "собираю…", false);
        } else if (ev === "context") {
          const drops = data.dropped ? ", отброшено " + data.dropped : "";
          phaseLine(phases, "контекст",
            (data.chars / 1000).toFixed(1) + "k симв (~" + data.est_tokens +
            " tok" + drops + ")", true);
        } else if (ev === "attempt_start") {
          phaseLine(phases, "генерация", "попытка " + data.n + "…", false);
        } else if (ev === "attempt") {
          attemptsLog.push(data);
          if (data.valid) {
            const g = data.gen || {};
            phaseLine(phases, "генерация",
              "попытка " + data.n + " прошла валидацию (" +
              (g.wall_s || "?") + " с, промпт " + (g.prompt_tokens || "?") +
              " tok, " + (g.gen_tps || "?") + " tok/с)", true);
          } else {
            phaseLine(phases, "генерация",
              "попытка " + data.n + " не прошла: " +
              (data.errors || []).slice(0, 2).join("; "), false);
          }
        } else if (ev === "final") {
          finalData = data;
        } else if (ev === "error") {
          throw new Error(data.message || "неизвестная ошибка");
        }
      }
    }
    if (!finalData) throw new Error("стрим оборвался без ответа");
    finishAnswer(ab, phases, question, finalData, attemptsLog, provider, model,
      $("strategy-select").value, $("ctx-select").value);
  } catch (exc) {
    ab.classList.add("error");
    ab.textContent = "Ошибка: " + exc.message;
  } finally {
    busy = false;
    $("send").disabled = false;
    $("msg").focus();
  }
};

function finishAnswer(ab, phases, question, d, attemptsLog, provider, model,
                      strategy, num_ctx) {
  const a = d.answer || {};
  const answerText = a.answer || (d.raw_final || "").trim() ||
    "(валидацию не прошёл — все попытки провалены)";
  const text = document.createElement("div");
  text.textContent = answerText;
  ab.appendChild(text);

  const chips = [];
  if (a.enough_context === false) chips.push(["отказ: нет данных в контексте", "warn"]);
  if (a.confidence) chips.push(["уверенность: " + a.confidence, ""]);
  chips.push([d.retries ? "повторов: " + d.retries : "с первой попытки",
              d.retries ? "warn" : "good"]);
  if (d.truncated) chips.push(["промпт обрезан Ollama", "bad"]);
  chipLine(ab, chips);

  renderSources(ab, a.sources);

  if (d.retries || attemptsLog.some((x) => !x.valid)) {
    const det = document.createElement("details");
    det.className = "attempts";
    const sum = document.createElement("summary");
    sum.textContent = "История попыток (" + d.n_attempts + ")";
    det.appendChild(sum);
    const ul = document.createElement("ul");
    for (const at of attemptsLog) {
      const li = document.createElement("li");
      li.textContent = "попытка " + at.n + ": " +
        (at.valid ? "OK" : "провалена — " + (at.errors || []).join("; "));
      ul.appendChild(li);
    }
    det.appendChild(ul);
    ab.appendChild(det);
  }

  const line = document.createElement("span");
  line.className = "statusline";
  const parts = [
    provider === "cloud" ? "облако " + d.model : d.model,
    "поиск " + d.retrieval_ms + " мс",
    "контекст " + (d.ctx_chars / 1000).toFixed(1) + "k симв (~" + d.ctx_tokens + " tok)",
    "генерация " + d.gen_wall_s + " с",
    "промпт " + d.prompt_tokens + " tok",
    d.gen_tps ? d.gen_tps + " tok/с" : "",
  ].filter(Boolean);
  line.textContent = parts.join(" · ");
  ab.appendChild(line);

  fetch("/api/history", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      session_id: sid, question,
      answer_text: answerText, sources: a.sources || [],
      confidence: a.confidence || "", enough_context: a.enough_context,
      retries: d.retries,
      metrics: { retrieval_ms: d.retrieval_ms, ctx_chars: d.ctx_chars,
                 gen_wall_s: d.gen_wall_s, prompt_tokens: d.prompt_tokens,
                 gen_tps: d.gen_tps, strategy, num_ctx },
      provider, model: d.model,
    }),
  });
}

// ---------------------------------------------------------- Панель «Индекс» (перенос из task-21)

const docsOverlay = $("docs-overlay");
document.getElementById("docs-btn").addEventListener("click", () => { docsOverlay.classList.add("open"); loadDocs(); });
document.getElementById("docs-close").addEventListener("click", () => docsOverlay.classList.remove("open"));
docsOverlay.addEventListener("click", (e) => { if (e.target === docsOverlay) docsOverlay.classList.remove("open"); });

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const DOCS_METRICS = [
  ["chunks", "Чанков", false],
  ["chars_avg", "Средний размер, симв.", false],
  ["chars_max", "Макс. размер, симв.", false],
  ["broken_sentence", "Рвут предложение", false],
  ["broken_function", "Рвут функцию/раздел", false],
  ["broken_list_or_table", "Рвут список/таблицу", false],
  ["no_context", "Без контекста", false],
  ["no_context_start", "— кусок без сигнатуры/заголовка", true],
  ["no_context_heading_without_body", "— заголовок без тела", true],
];
const DOCS_FLAG_RU = { sentence: "рвёт предложение", function: "рвёт функцию", list: "рвёт список/таблицу" };

function fmtInt(n) {
  if (n === undefined || n === null) return "—";
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

function updateChunkBadge(n) {
  const txt = $("ollama-text");
  if (txt && /\d+ чанков/.test(txt.textContent)) txt.textContent = "Ollama · " + n + " чанков";
}

function renderDocs(data) {
  const stats = $("docs-stats");
  const upSec = $("docs-uploads");
  const cmp = $("docs-compare");
  const corp = data.corpus || {};
  const fixed = (data.strategies || {}).fixed || {};
  const struct = (data.strategies || {}).structural || {};

  const staleBox = $("docs-stale");
  const rb = $("docs-rebuild");
  if (data.stale) {
    staleBox.innerHTML = "";
    staleBox.appendChild(el("div", "docs-stale",
      "Корпус изменился, индекс устарел — поиск идёт по прежним чанкам. " +
      "Нажмите «Пересобрать индекс», чтобы учесть текущие файлы."));
    rb.classList.add("stale");
  } else {
    staleBox.innerHTML = "";
    rb.classList.remove("stale");
  }

  stats.innerHTML = "";
  [
    ["Файлов в корпусе", fmtInt(corp.files)],
    ["Символов", fmtInt(corp.chars)],
    ["≈ страниц текста", corp.pages_est !== undefined ? corp.pages_est : "—"],
    ["Чанков · fixed", fmtInt(fixed.chunks)],
    ["Чанков · structural", fmtInt(struct.chunks)],
    ["Индекс собран", (data.built_at || "—").replace("T", " ").slice(0, 16)],
  ].forEach(([k, v]) => {
    const card = el("div", "docs-stat");
    card.appendChild(el("div", "k", k));
    card.appendChild(el("div", "v", String(v)));
    stats.appendChild(card);
  });
  if (!corp.files && !data.stale) {
    stats.appendChild(el("p", "docs-empty",
      "Корпус пуст: выберите файлы → «Загрузить в корпус» → «Пересобрать индекс»."));
  }

  upSec.innerHTML = "";
  const up = data.uploads || [];
  if (up.length) {
    upSec.appendChild(el("h3", null, "Загруженные файлы · data/uploads/"));
    const row = el("div", "docs-uploads");
    up.forEach((u) => {
      const chip = el("span", "docs-up-chip");
      chip.appendChild(el("span", null, u.name + " · " + u.chars + " симв."));
      const x = el("span", "x", "✕");
      x.title = "Удалить файл из корпуса";
      x.addEventListener("click", () => deleteUpload(u.name));
      chip.appendChild(x);
      row.appendChild(chip);
    });
    upSec.appendChild(row);
  }

  cmp.innerHTML = "";
  cmp.appendChild(el("h3", null, "Сравнение стратегий нарезки"));
  if (!corp.files) {
    cmp.appendChild(el("p", "msg-empty", "Данные появятся после загрузки файлов и пересборки индекса."));
    return;
  }
  const table = el("table", "docs-cmp");
  const thead = el("thead");
  const htr = el("tr");
  htr.appendChild(el("th", null, "Метрика"));
  htr.appendChild(el("th", "num", "fixed · 1000 симв."));
  htr.appendChild(el("th", "num", "structural · заголовки/def"));
  thead.appendChild(htr);
  table.appendChild(thead);
  const tbody = el("tbody");
  DOCS_METRICS.forEach(([key, label, sub]) => {
    const tr = el("tr");
    tr.appendChild(el("td", sub ? "sub" : null, label));
    tr.appendChild(el("td", "num", fmtInt(fixed[key])));
    tr.appendChild(el("td", "num", fmtInt(struct[key])));
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  cmp.appendChild(table);
  cmp.appendChild(el("p", "docs-note",
    "Индексы: data/index/index_fixed.json и index_structural.json (эмбеддинги + метаданные " +
    "source/title/section/chunk_id + текст чанка); сравнение — comparison.json."));
}

async function loadDocs() {
  try {
    const r = await fetch("/api/docs");
    const d = await r.json();
    if (!r.ok) {
      $("docs-dot").className = "dot err";
      $("docs-stats").innerHTML = "<p class=\"msg-err\">" + (d.error || ("Ошибка: " + r.status)) + "</p>";
      return;
    }
    renderDocs(d);
    $("docs-dot").className = "dot ok";
  } catch (e) {
    $("docs-dot").className = "dot err";
  }
}

async function runDocsSearch() {
  const q = $("docs-query").value.trim();
  const strategy = $("docs-strategy").value;
  const out = $("docs-results");
  if (!q) { out.innerHTML = ""; return; }
  out.innerHTML = "<p class=\"msg-empty\">Ищем по индексу " + strategy + "…</p>";
  try {
    const r = await fetch("/api/docs/search", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: q, strategy: strategy }),
    });
    const d = await r.json();
    out.innerHTML = "";
    if (!r.ok) { out.appendChild(el("p", "msg-err", d.error || ("Ошибка: " + r.status))); return; }
    if (!d.results.length) { out.appendChild(el("p", "msg-empty", "Ничего не найдено.")); return; }
    out.appendChild(el("h3", null, "Результаты · " + d.results.length
      + " · стратегия " + strategy + " · косинусная близость"));
    d.results.forEach((res, i) => {
      const card = el("div", "docs-result");
      const head = el("div", "docs-rhead");
      head.appendChild(el("span", "docs-score", "№" + (i + 1) + " · " + res.score));
      const meta = el("span", "docs-rmeta");
      meta.appendChild(el("b", null, res.source));
      meta.appendChild(document.createTextNode(
        " › " + res.section + " · " + res.chars + " симв. · " + res.chunk_id));
      head.appendChild(meta);
      const fl = res.flags || {};
      ["sentence", "function", "list"].forEach((k) => {
        if (fl[k]) head.appendChild(el("span", "docs-flag", DOCS_FLAG_RU[k]));
      });
      if (fl.no_context) head.appendChild(el("span", "docs-flag", "без контекста: " + fl.no_context));
      card.appendChild(head);
      const pre = el("pre");
      pre.textContent = res.preview + (res.text.length > 400 ? "\n…(полный текст — в data/index/)" : "");
      card.appendChild(pre);
      out.appendChild(card);
    });
  } catch (err) {
    out.innerHTML = "";
    out.appendChild(el("p", "msg-err", "Ошибка запроса: " + err));
  }
}

$("docs-search").addEventListener("click", runDocsSearch);
$("docs-query").addEventListener("keydown", (e) => { if (e.key === "Enter") runDocsSearch(); });

async function rebuildDocs() {
  const btn = $("docs-rebuild");
  btn.disabled = true;
  btn.textContent = "Собираем…";
  try {
    const r = await fetch("/api/docs/rebuild", { method: "POST" });
    const d = await r.json();
    if (!r.ok) alert(d.error || ("Ошибка: " + r.status));
    else updateChunkBadge((d.strategies || {}).structural?.chunks ?? 0);
  } catch (err) {
    alert("Не удалось пересобрать индекс: " + err);
  } finally {
    btn.disabled = false;
    btn.textContent = "Пересобрать индекс";
  }
  loadDocs();
}

$("docs-rebuild").addEventListener("click", rebuildDocs);

async function uploadDocs() {
  const inp = $("docs-file");
  const files = inp.files;
  if (!files || !files.length) { alert("Сначала выберите файл(ы)"); return; }
  const btn = $("docs-upload");
  btn.disabled = true;
  let ok = 0;
  for (const file of files) {
    const fd = new FormData();
    fd.append("file", file);
    try {
      const r = await fetch("/api/docs/upload", { method: "POST", body: fd });
      const d = await r.json();
      if (r.ok) ok += 1;
      else alert(file.name + ": " + (d.error || ("Ошибка: " + r.status)));
    } catch (err) {
      alert(file.name + ": ошибка запроса " + err);
    }
  }
  inp.value = "";
  btn.disabled = false;
  refreshFileLabel();
  if (ok > 0) alert("Загружено файлов: " + ok + ". Индекс пересоберётся кнопкой «Пересобрать индекс».");
  loadDocs();
}

function refreshFileLabel() {
  const files = $("docs-file").files;
  const btn = $("docs-file-btn");
  const names = $("docs-file-names");
  if (!files || !files.length) {
    btn.textContent = "Выбрать файлы…";
    names.textContent = "";
    return;
  }
  btn.textContent = "Выбрать другие…";
  names.textContent = files.length + (files.length === 1 ? " файл: " : " файла: ")
    + Array.from(files).map((f) => f.name).join(", ");
}
$("docs-file").addEventListener("change", refreshFileLabel);

async function deleteUpload(name) {
  if (!confirm("Удалить " + name + " из корпуса? Индекс пересоберётся кнопкой «Пересобрать индекс».")) return;
  try {
    const r = await fetch("/api/docs/upload/delete", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name }),
    });
    const d = await r.json();
    if (!r.ok) alert(d.error || ("Ошибка: " + r.status));
  } catch (err) {
    alert("Не удалось удалить: " + err);
    return;
  }
  loadDocs();
}

$("docs-upload").addEventListener("click", uploadDocs);

$("docs-clear").addEventListener("click", async () => {
  if (!confirm("Удалить все загруженные файлы (data/uploads/) и собрать пустой индекс?")) return;
  const btn = $("docs-clear");
  btn.disabled = true;
  try {
    const r = await fetch("/api/docs/clear", { method: "POST" });
    const d = await r.json();
    if (!r.ok) alert(d.error || ("Ошибка: " + r.status));
    else updateChunkBadge(0);
  } catch (err) {
    alert("Не удалось сбросить индекс: " + err);
  } finally {
    btn.disabled = false;
  }
  loadDocs();
});

loadEnv();
