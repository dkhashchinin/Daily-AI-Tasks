import { useState } from "react";
import type {
  PortfolioAnalysisRequest,
  PortfolioAnalysisResponse,
  PortfolioAutoReport,
} from "@investai/contracts";
import { apiClient } from "../api/client";
import { ApiError } from "@investai/api-client";

type AnalysisState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "success"; result: PortfolioAnalysisResponse }
  | { status: "fallback"; report: PortfolioAutoReport; cause: string }
  | { status: "error"; message: string };

const DEMO_QUESTION =
  "Проанализируй мой инвестиционный портфель: оцени диверсификацию, концентрацию рисков, сильные стороны и укажи, на что стоит обратить внимание";

function AnalysisBlock({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <h3 className="section-title">{title}</h3>
      <ul className="list-disc space-y-1.5 pl-5 text-sm text-slate-300">
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

function ErrorBanner({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="rounded-2xl border border-rose-500/40 bg-rose-500/10 p-5">
      <p className="mb-3 text-sm text-rose-300">{message}</p>
      <button
        type="button"
        onClick={onRetry}
        className="rounded-lg border border-rose-400/50 px-4 py-2 text-sm font-medium text-rose-200 transition hover:bg-rose-500/20"
      >
        Повторить попытку
      </button>
    </div>
  );
}

export function AnalysisPanel() {
  const [state, setState] = useState<AnalysisState>({ status: "idle" });

  const analyze = async (refresh = false) => {
    if (state.status === "loading") return;
    setState({ status: "loading" });
    const request: PortfolioAnalysisRequest = { question: DEMO_QUESTION };
    try {
      // Task 4: refresh=true bypasses the response cache for a fresh run.
      const result = refresh
        ? await apiClient.analyzePortfolio(request, { refresh: true })
        : await apiClient.analyzePortfolio(request);
      setState({ status: "success", result });
    } catch (err) {
      // Task 4 §11: graceful degradation — 429/AI-unavailable falls back to
      // the deterministic auto-report instead of a dead end.
      try {
        const fallback = await apiClient.getAutoReport();
        const cause =
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Не удалось получить анализ";
        setState({ status: "fallback", report: fallback, cause });
      } catch {
        let message = "Не удалось получить анализ. Попробуйте позже.";
        if (err instanceof ApiError) {
          message = err.message;
        } else if (err instanceof Error) {
          message = err.message;
        }
        setState({ status: "error", message });
      }
    }
  };

  return (
    <div className="card">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-white">AI-анализ портфеля</h2>
          <p className="mt-1 text-sm text-slate-400">
            Модель получит уже рассчитанные показатели портфеля и подготовит структурированный разбор.
          </p>
        </div>
        <button
          type="button"
          onClick={() => analyze(false)}
          disabled={state.status === "loading"}
          className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-3 text-sm font-semibold text-slate-950 shadow-lg shadow-emerald-500/20 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {state.status === "loading" ? (
            <>
              <span className="h-4 w-4 animate-spin rounded-full border-2 border-slate-900/40 border-t-slate-900" />
              Анализируем…
            </>
          ) : state.status === "success" && state.result.cached ? (
            "Обновить анализ"
          ) : state.status === "success" ? (
            "Проанализировать повторно"
          ) : (
            "Проанализировать портфель"
          )}
        </button>
        {state.status === "success" && (
          <button
            type="button"
            onClick={() => analyze(true)}
            className="inline-flex items-center gap-2 rounded-xl border border-emerald-500/40 px-4 py-3 text-sm font-medium text-emerald-300 transition hover:bg-emerald-500/10"
          >
            Свежий (без кэша)
          </button>
        )}
      </div>

      {state.status === "error" && (
        <div className="mt-6">
          <ErrorBanner message={state.message} onRetry={analyze} />
        </div>
      )}

      {state.status === "fallback" && (
        <div className="mt-6 space-y-4">
          <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 p-5">
            <p className="text-sm font-medium text-amber-200">
              AI-анализ временно недоступен — показан автоматический отчёт без ИИ.
            </p>
            <p className="mt-1 text-xs text-amber-300/80">{state.cause}</p>
            <p className="mt-2 text-xs text-amber-200/90">{state.report.notice}</p>
          </div>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="rounded-xl border border-slate-700/60 bg-slate-900/40 p-4">
              <p className="text-xs uppercase tracking-wide text-slate-500">Всего в портфеле</p>
              <p className="mt-1 text-xl font-semibold text-white">
                {(state.report.totalValue.amountMinor / 100).toLocaleString("ru-RU", {
                  style: "currency",
                  currency: "RUB",
                })}
              </p>
            </div>
            <div className="rounded-xl border border-slate-700/60 bg-slate-900/40 p-4">
              <p className="text-xs uppercase tracking-wide text-slate-500">Прибыль/убыток</p>
              <p
                className={`mt-1 text-xl font-semibold ${
                  state.report.profitOrLoss.amountMinor >= 0 ? "text-emerald-400" : "text-rose-400"
                }`}
              >
                {(state.report.profitOrLoss.amountMinor / 100).toLocaleString("ru-RU", {
                  style: "currency",
                  currency: "RUB",
                })}{" "}
                ({state.report.profitOrLossPercent.toFixed(1)}%)
              </p>
            </div>
            <div className="rounded-xl border border-slate-700/60 bg-slate-900/40 p-4">
              <p className="text-xs uppercase tracking-wide text-slate-500">Позиций</p>
              <p className="mt-1 text-xl font-semibold text-white">{state.report.positionsCount}</p>
            </div>
            <div className="rounded-xl border border-slate-700/60 bg-slate-900/40 p-4">
              <p className="text-xs uppercase tracking-wide text-slate-500">Крупнейшая позиция</p>
              <p className="mt-1 text-sm font-medium text-white">
                {state.report.largestPosition
                  ? `${state.report.largestPosition.name} — ${state.report.largestPosition.weightPercent.toFixed(1)}%`
                  : "—"}
              </p>
            </div>
          </div>
          {state.report.concentrationWarnings.length > 0 && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4">
              <h3 className="section-title">Высокая концентрация</h3>
              <ul className="list-disc space-y-1 pl-5 text-sm text-amber-200">
                {state.report.concentrationWarnings.map((w) => (
                  <li key={w.ticker}>
                    {w.name} ({w.ticker}) — {w.weightPercent.toFixed(1)}% (порог {w.thresholdPercent}%)
                  </li>
                ))}
              </ul>
            </div>
          )}
          <button
            type="button"
            onClick={() => analyze(true)}
            className="rounded-xl border border-emerald-500/40 px-4 py-2 text-sm font-medium text-emerald-300 transition hover:bg-emerald-500/10"
          >
            Попробовать AI-анализ снова
          </button>
        </div>
      )}

      {state.status === "success" && (
        <div className="mt-6 space-y-6">
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-slate-500">
            <span>Модель: {state.result.model}</span>
            <span>Время ответа: {state.result.latencyMs} мс</span>
            {state.result.cached && (
              <span className="rounded bg-slate-700/60 px-1.5 py-0.5 text-slate-300">
                из кэша{state.result.cachedAt ? ` (${new Date(state.result.cachedAt).toLocaleTimeString("ru-RU")})` : ""}
              </span>
            )}
            {state.result.usage?.totalTokens !== undefined && (
              <span>Токены: {state.result.usage.totalTokens}</span>
            )}
            <span>requestId: {state.result.requestId}</span>
          </div>

          <div>
            <h3 className="section-title">Общая характеристика</h3>
            <p className="text-sm leading-relaxed text-slate-200">{state.result.analysis.overview}</p>
          </div>

          <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
            <AnalysisBlock title="Сильные стороны" items={state.result.analysis.strengths} />
            <AnalysisBlock title="Основные риски" items={state.result.analysis.risks} />
            <AnalysisBlock title="Концентрация по компаниям и отраслям" items={state.result.analysis.concentration} />
            <AnalysisBlock title="На что обратить внимание" items={state.result.analysis.attention} />
          </div>

          <div className="rounded-xl border border-slate-700/60 bg-slate-900/40 p-4">
            <AnalysisBlock title="Ограничения" items={state.result.analysis.limitations} />
          </div>
        </div>
      )}
    </div>
  );
}
