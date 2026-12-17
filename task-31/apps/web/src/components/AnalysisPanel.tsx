import { useState } from "react";
import type { PortfolioAnalysisRequest, PortfolioAnalysisResponse } from "@investai/contracts";
import { apiClient } from "../api/client";
import { ApiError } from "@investai/api-client";

type AnalysisState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "success"; result: PortfolioAnalysisResponse }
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

  const analyze = async () => {
    if (state.status === "loading") return;
    setState({ status: "loading" });
    const request: PortfolioAnalysisRequest = { question: DEMO_QUESTION };
    try {
      const result = await apiClient.analyzePortfolio(request);
      setState({ status: "success", result });
    } catch (err) {
      let message = "Не удалось получить анализ. Попробуйте позже.";
      if (err instanceof ApiError) {
        message = err.message;
      } else if (err instanceof Error) {
        message = err.message;
      }
      setState({ status: "error", message });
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
          onClick={analyze}
          disabled={state.status === "loading"}
          className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-3 text-sm font-semibold text-slate-950 shadow-lg shadow-emerald-500/20 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {state.status === "loading" ? (
            <>
              <span className="h-4 w-4 animate-spin rounded-full border-2 border-slate-900/40 border-t-slate-900" />
              Анализируем…
            </>
          ) : state.status === "success" ? (
            "Проанализировать повторно"
          ) : (
            "Проанализировать портфель"
          )}
        </button>
      </div>

      {state.status === "error" && (
        <div className="mt-6">
          <ErrorBanner message={state.message} onRetry={analyze} />
        </div>
      )}

      {state.status === "success" && (
        <div className="mt-6 space-y-6">
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-slate-500">
            <span>Модель: {state.result.model}</span>
            <span>Время ответа: {state.result.latencyMs} мс</span>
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
