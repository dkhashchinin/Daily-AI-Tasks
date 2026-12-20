import type { PortfolioResponse } from "@investai/contracts";
import { formatMoney, formatPrice, formatQuantity, formatSignedMoney, formatSignedPercent, formatPercent, profitToneClass } from "../format";

const ASSET_TYPE_LABELS: Record<string, string> = {
  stock: "Акция",
  bond: "Облигация",
  etf: "Фонд",
  currency: "Валюта",
  cash: "Деньги",
};

export function PositionsTable({ data }: { data: PortfolioResponse | null }) {
  if (!data) return null;
  const { positions } = data.summary;
  if (positions.length === 0) {
    return (
      <div className="card text-sm text-slate-400">В портфеле пока нет позиций.</div>
    );
  }

  return (
    <div className="card overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-left text-sm">
          <thead>
            <tr className="border-b border-surface-border text-xs uppercase tracking-wider text-slate-500">
              <th className="pb-3 pr-4 font-medium">Позиция</th>
              <th className="pb-3 pr-4 font-medium">Тип</th>
              <th className="pb-3 pr-4 text-right font-medium">Кол-во</th>
              <th className="pb-3 pr-4 text-right font-medium">Тек. цена</th>
              <th className="pb-3 pr-4 text-right font-medium">Стоимость</th>
              <th className="pb-3 pr-4 text-right font-medium">Доля</th>
              <th className="pb-3 text-right font-medium">Прибыль / убыток</th>
            </tr>
          </thead>
          <tbody>
            {positions.map((position) => (
              <tr key={position.positionId} className="border-b border-surface-border/60 last:border-0">
                <td className="py-3 pr-4">
                  <div className="font-medium text-white">{position.ticker}</div>
                  <div className="text-xs text-slate-500">
                    {position.name}
                    {position.sector ? ` · ${position.sector}` : ""}
                  </div>
                </td>
                <td className="py-3 pr-4 text-slate-400">{ASSET_TYPE_LABELS[position.assetType] ?? position.assetType}</td>
                <td className="py-3 pr-4 text-right text-slate-300">{formatQuantity(position.quantity)}</td>
                <td className="py-3 pr-4 text-right text-slate-300">{formatPrice(position.currentPrice)}</td>
                <td className="py-3 pr-4 text-right font-medium text-white">{formatMoney(position.marketValue)}</td>
                <td className="py-3 pr-4 text-right text-slate-300">{formatPercent(position.weightPercent)}</td>
                <td className={`py-3 text-right ${profitToneClass(position.profitOrLoss.amountMinor)}`}>
                  <div>{formatSignedMoney(position.profitOrLoss)}</div>
                  <div className="text-xs">{formatSignedPercent(position.profitOrLossPercent)}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
