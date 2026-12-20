import type { PortfolioResponse } from "@investai/contracts";
import { formatMoney, formatSignedMoney, formatSignedPercent, profitToneClass } from "../format";

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="card">
      <p className="mb-2 text-sm text-slate-400">{title}</p>
      {children}
    </div>
  );
}

export function SummaryCards({ data }: { data: PortfolioResponse | null }) {
  if (!data) {
    return (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        {[1, 2, 3].map((i) => (
          <div key={i} className="card animate-pulse">
            <div className="mb-2 h-3 w-24 rounded bg-slate-700" />
            <div className="h-7 w-32 rounded bg-slate-700" />
          </div>
        ))}
      </div>
    );
  }

  const { summary } = data;
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
      <Card title="Общая стоимость">
        <p className="text-2xl font-bold text-white">{formatMoney(summary.totalValue)}</p>
        <p className="mt-1 text-xs text-slate-500">Вложено: {formatMoney(summary.investedValue)}</p>
      </Card>
      <Card title="Финансовый результат">
        <p className={`text-2xl font-bold ${profitToneClass(summary.profitOrLoss.amountMinor)}`}>
          {formatSignedMoney(summary.profitOrLoss)}
        </p>
        <p className={`mt-1 text-xs ${profitToneClass(summary.profitOrLoss.amountMinor)}`}>
          {formatSignedPercent(summary.profitOrLossPercent)} к вложенной сумме
        </p>
      </Card>
      <Card title="Позиции">
        <p className="text-2xl font-bold text-white">{summary.positionsCount}</p>
        <p className="mt-1 text-xs text-slate-500">
          Крупнейшая позиция: {formatSignedPercent(summary.largestPositionWeightPercent).replace("−", "")}
        </p>
      </Card>
    </div>
  );
}
