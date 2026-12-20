import type { PortfolioResponse } from "@investai/contracts";

export function Header({ data }: { data: PortfolioResponse | null }): JSX.Element {
  return (
    <header className="mb-8 flex flex-wrap items-center justify-between gap-4">
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-400 to-teal-600 text-lg font-bold text-slate-900">
          ₽
        </div>
        <div>
          <h1 className="text-xl font-bold tracking-tight text-white">InvestAI</h1>
          <p className="text-sm text-slate-400">Персональный AI-аналитик портфеля</p>
        </div>
      </div>
      {data && data.portfolio.isDemo && (
        <span className="rounded-full border border-amber-400/40 bg-amber-400/10 px-3 py-1 text-xs font-medium text-amber-300">
          Демонстрационный портфель · данные не являются реальными котировками
        </span>
      )}
      {data && !data.portfolio.isDemo && (
        <span className="rounded-full border border-emerald-400/40 bg-emerald-400/10 px-3 py-1 text-xs font-medium text-emerald-300">
          Режим данных: {data.dataMode}
        </span>
      )}
    </header>
  );
}
