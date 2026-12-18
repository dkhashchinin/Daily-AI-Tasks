import type { AllocationItem } from "@investai/contracts";
import { formatMoney, formatPercent } from "../format";

const BAR_COLORS = [
  "bg-emerald-500",
  "bg-teal-500",
  "bg-cyan-500",
  "bg-sky-500",
  "bg-indigo-500",
  "bg-violet-500",
  "bg-fuchsia-500",
  "bg-amber-500",
];

function colorFor(index: number): string {
  return BAR_COLORS[index % BAR_COLORS.length] ?? "bg-slate-500";
}

function AllocationList({ items, title }: { items: AllocationItem[]; title: string }) {
  if (items.length === 0) return null;
  return (
    <div>
      <h3 className="section-title">{title}</h3>
      <div className="mb-3 flex h-3 w-full overflow-hidden rounded-full bg-slate-800">
        {items.map((item, index) => (
          <div
            key={item.key}
            className={colorFor(index)}
            style={{ width: `${Math.max(item.weightPercent, 0.5)}%` }}
            title={`${item.label}: ${formatPercent(item.weightPercent)}`}
          />
        ))}
      </div>
      <ul className="space-y-1.5">
        {items.map((item, index) => (
          <li key={item.key} className="flex items-center justify-between gap-3 text-sm">
            <span className="flex items-center gap-2 text-slate-300">
              <span className={`inline-block h-2.5 w-2.5 rounded-sm ${colorFor(index)}`} />
              {item.label}
            </span>
            <span className="whitespace-nowrap text-slate-400">
              {formatPercent(item.weightPercent)} · {formatMoney(item.value)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function AllocationSection({
  assetAllocation,
  sectorAllocation,
}: {
  assetAllocation: AllocationItem[];
  sectorAllocation: AllocationItem[];
}) {
  return (
    <div className="card">
      <div className="grid grid-cols-1 gap-8 md:grid-cols-2">
        <AllocationList items={assetAllocation} title="Распределение по классам активов" />
        <AllocationList items={sectorAllocation} title="Распределение по отраслям" />
      </div>
    </div>
  );
}
