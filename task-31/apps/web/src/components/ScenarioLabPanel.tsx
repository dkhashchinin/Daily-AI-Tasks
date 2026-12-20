import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import {
  ASSET_TYPES,
  SCENARIO_SHOCK_MAX_PERCENT,
  SCENARIO_SHOCK_MIN_PERCENT,
} from "@investai/contracts";
import type {
  SavedScenario,
  ScenarioParameters,
  ScenarioShock,
  ScenarioSimulateResponse,
  ScenarioTarget,
  ScenarioTargetType,
  SimulationResult,
  VulnerabilitiesResponse,
} from "@investai/contracts";
import { apiClient } from "../api/client";
import { ApiError } from "@investai/api-client";
import {
  formatMoney,
  formatSignedMoney,
  formatSignedPercent,
  formatPercent,
  profitToneClass,
} from "../format";

const TARGET_TYPE_LABELS: Record<ScenarioTargetType, string> = {
  position: "Инструмент",
  sector: "Отрасль",
  asset_class: "Класс активов",
  largest_position: "Крупнейшая позиция",
};

const ASSET_TYPE_LABELS: Record<(typeof ASSET_TYPES)[number], string> = {
  stock: "Акции",
  bond: "Облигации",
  etf: "Фонды",
  currency: "Валюта",
  cash: "Кэш",
  futures: "Фьючерсы",
};

const STATUS_ICONS: Record<string, string> = {
  ok: "✓",
  violated: "✕",
  unavailable: "–",
};

const STATUS_CLASSES: Record<string, string> = {
  ok: "text-emerald-400",
  violated: "text-rose-400",
  unavailable: "text-slate-500",
};

function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "Не удалось выполнить запрос. Попробуйте ещё раз.";
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-3">
      <h3 className="section-title mb-0">{title}</h3>
      {children}
    </div>
  );
}

type TargetOption =
  | { kind: "position"; positionId: string; ticker: string }
  | { kind: "sector"; sector: string };

function ShockRow({
  shock,
  index,
  options,
  onChange,
  onRemove,
}: {
  shock: ScenarioShock;
  index: number;
  options: TargetOption[];
  onChange: (next: ScenarioShock) => void;
  onRemove: () => void;
}) {
  const targetType = shock.target.type;
  const positions = options.filter((o): o is Extract<TargetOption, { kind: "position" }> => o.kind === "position");
  const sectors = options.filter((o): o is Extract<TargetOption, { kind: "sector" }> => o.kind === "sector");

  useEffect(() => {
    if (targetType === "sector" && sectors.length === 0) {
      onChange({ target: { type: "largest_position" }, shockPercent: shock.shockPercent });
    }
  }, [targetType, sectors.length, shock.shockPercent, onChange]);
  const targetValue =
    targetType === "position"
      ? (shock.target.positionId ?? "")
      : targetType === "sector"
        ? (shock.target.sector ?? "")
        : targetType === "asset_class"
          ? (shock.target.assetClass ?? "")
          : "";

  const changeTarget = (value: string) => {
    if (targetType === "position") {
      const pos = positions.find((p) => p.positionId === value);
      onChange({
        target: { type: "position", positionId: value, ...(pos ? { ticker: pos.ticker } : {}) },
        shockPercent: shock.shockPercent,
      });
    } else if (targetType === "sector") {
      onChange({ target: { type: "sector", sector: value }, shockPercent: shock.shockPercent });
    } else if (targetType === "asset_class") {
      onChange({
        target: { type: "asset_class", assetClass: value as (typeof ASSET_TYPES)[number] },
        shockPercent: shock.shockPercent,
      });
    }
  };

  return (
    <div className="rounded-xl border border-surface-border bg-slate-900/60 p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <select
          className="rounded-lg border border-surface-border bg-slate-900 px-2 py-1.5 text-xs text-slate-200"
          value={targetType}
          onChange={(e) => {
            const type = e.target.value as ScenarioTargetType;
            const fallback: ScenarioTarget =
              type === "position"
                ? { type: "position", positionId: positions[0]?.positionId ?? "", ticker: positions[0]?.ticker }
                : type === "sector"
                  ? { type: "sector", sector: sectors[0]?.sector ?? "" }
                  : type === "asset_class"
                    ? { type: "asset_class", assetClass: "stock" }
                    : { type: "largest_position" };
            onChange({ target: fallback, shockPercent: shock.shockPercent });
          }}
        >
          {(Object.keys(TARGET_TYPE_LABELS) as ScenarioTargetType[])
            .filter((t) => t !== "sector" || sectors.length > 0)
            .map((t) => (
              <option key={t} value={t}>
                {TARGET_TYPE_LABELS[t]}
              </option>
            ))}
        </select>
        {targetType !== "largest_position" && (
          <select
            className="rounded-lg border border-surface-border bg-slate-900 px-2 py-1.5 text-xs text-slate-200"
            value={targetValue}
            onChange={(e) => changeTarget(e.target.value)}
          >
            <option value="">— выберите —</option>
            {targetType === "position" &&
              positions.map((p) => (
                <option key={p.positionId} value={p.positionId}>
                  {p.ticker}
                </option>
              ))}
            {targetType === "sector" &&
              (sectors.length > 0 ? (
                sectors.map((s) => (
                  <option key={s.sector} value={s.sector}>
                    {s.sector}
                  </option>
                ))
              ) : (
                <option value="">В портфеле нет данных об отраслях</option>
              ))}
            {targetType === "asset_class" &&
              ASSET_TYPES.map((a) => (
                <option key={a} value={a}>
                  {ASSET_TYPE_LABELS[a]}
                </option>
              ))}
          </select>
        )}
        {targetType === "largest_position" && (
          <span className="text-xs text-slate-400">определяется автоматически по текущему портфелю</span>
        )}
        <button
          type="button"
          onClick={onRemove}
          className="ml-auto rounded-lg border border-rose-500/40 px-2 py-1 text-xs text-rose-300 transition hover:bg-rose-500/20"
        >
          Убрать
        </button>
      </div>
      <div className="flex items-center gap-3">
        <input
          type="range"
          className="h-1.5 flex-1 accent-indigo-400"
          min={SCENARIO_SHOCK_MIN_PERCENT}
          max={SCENARIO_SHOCK_MAX_PERCENT}
          step={0.5}
          value={shock.shockPercent}
          onChange={(e) => onChange({ ...shock, shockPercent: Number(e.target.value) })}
        />
        <span className={`w-16 text-right text-sm font-medium ${profitToneClass(shock.shockPercent)}`}>
          {formatSignedPercent(shock.shockPercent)}
        </span>
      </div>
      <p className="mt-1 text-[11px] text-slate-500">шок #{index + 1}</p>
    </div>
  );
}

function StrategyChecks({ result }: { result: SimulationResult }) {
  if (!result.strategyComparison) return null;
  return (
    <div className="space-y-1.5">
      <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
        Проверка лимитов стратегии
      </p>
      {result.strategyComparison.checks.map((check) => (
        <div key={check.label} className="flex items-start gap-2 text-sm">
          <span className={`${STATUS_CLASSES[check.status]} w-4 shrink-0`}>{STATUS_ICONS[check.status]}</span>
          <span className="text-slate-300">{check.label}</span>
          <span className="ml-auto shrink-0 text-slate-400">
            {check.valueBeforePercent !== null && check.valueAfterPercent !== null
              ? `${formatPercent(check.valueBeforePercent)} → ${formatPercent(check.valueAfterPercent)}`
              : "нет данных"}
          </span>
        </div>
      ))}
    </div>
  );
}

export function ScenarioLabPanel() {
  const [text, setText] = useState("");
  const [interpreting, setInterpreting] = useState(false);
  const [interpretError, setInterpretError] = useState<string | null>(null);
  const [interpretItems, setInterpretItems] = useState<
    { label: string; targetType: ScenarioTargetType; shockPercent: number }[]
  >([]);
  const [interpretWarnings, setInterpretWarnings] = useState<string[]>([]);
  const [clarification, setClarification] = useState<string | null>(null);

  const [parameters, setParameters] = useState<ScenarioParameters | null>(null);
  const [sourceText, setSourceText] = useState<string | undefined>(undefined);
  const [pinnedSnapshotId, setPinnedSnapshotId] = useState<string | null>(null);
  const [simulating, setSimulating] = useState(false);
  const [simulateError, setSimulateError] = useState<string | null>(null);
  const [simulation, setSimulation] = useState<ScenarioSimulateResponse | null>(null);

  const [vulnerabilities, setVulnerabilities] = useState<VulnerabilitiesResponse | null>(null);
  const [vulnLoading, setVulnLoading] = useState(false);
  const [vulnError, setVulnError] = useState<string | null>(null);

  const [explanation, setExplanation] = useState<{ text: string; fallback: boolean } | null>(null);
  const [explaining, setExplaining] = useState(false);

  const [savedTitle, setSavedTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState<SavedScenario[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [compareRows, setCompareRows] = useState<Awaited<ReturnType<typeof apiClient.compareScenarios>> | null>(null);
  const [compareError, setCompareError] = useState<string | null>(null);

  const options: TargetOption[] = (vulnerabilities?.snapshot.positions ?? []).map((p) => ({
    kind: "position",
    positionId: p.id,
    ticker: p.ticker,
  }));
  const seenSectors = new Set(options.length ? [] : [""]);
  for (const p of vulnerabilities?.snapshot.positions ?? []) {
    if (p.sector && !seenSectors.has(p.sector)) {
      seenSectors.add(p.sector);
      options.push({ kind: "sector", sector: p.sector });
    }
  }

  useEffect(() => {
    apiClient
      .listScenarios()
      .then((res) => setSaved(res.items))
      .catch(() => undefined);
  }, []);

  const applyParameters = (next: ScenarioParameters) => {
    setParameters(next);
    setSimulation(null);
    setExplanation(null);
    setCompareRows(null);
  };

  const interpret = async () => {
    if (interpreting || text.trim().length < 3) return;
    setInterpreting(true);
    setInterpretError(null);
    setClarification(null);
    setInterpretItems([]);
    setInterpretWarnings([]);
    try {
      const res = await apiClient.interpretScenario({ text });
      setInterpretItems(res.interpretation.humanReadableItems);
      setInterpretWarnings(res.interpretation.warnings);
      if (res.interpretation.status === "ready" && res.interpretation.parameters) {
        setSourceText(text);
        applyParameters(res.interpretation.parameters);
      } else {
        setClarification(res.interpretation.clarificationQuestion ?? "Уточните сценарий.");
      }
    } catch (err) {
      setInterpretError(errorMessage(err));
    } finally {
      setInterpreting(false);
    }
  };

  const simulate = async (params?: ScenarioParameters) => {
    const effective = params ?? parameters;
    if (!effective || simulating) return;
    setSimulating(true);
    setSimulateError(null);
    setExplanation(null);
    try {
      const res = await apiClient.simulateScenario({
        parameters: effective,
        ...(pinnedSnapshotId ? { snapshotId: pinnedSnapshotId } : {}),
      });
      setSimulation(res);
      setPinnedSnapshotId(res.snapshot.id);
    } catch (err) {
      setSimulateError(errorMessage(err));
    } finally {
      setSimulating(false);
    }
  };

  const loadVulnerabilities = async () => {
    if (vulnLoading) return;
    setVulnLoading(true);
    setVulnError(null);
    try {
      const res = await apiClient.getScenarioVulnerabilities();
      setVulnerabilities(res);
    } catch (err) {
      setVulnError(errorMessage(err));
    } finally {
      setVulnLoading(false);
    }
  };

  const explain = async () => {
    if (explaining) return;
    setExplaining(true);
    try {
      const res =
        simulation && parameters
          ? await apiClient.explainScenario({
              snapshotId: simulation.snapshot.id,
              parameters,
            })
          : null;
      if (res) setExplanation({ text: res.explanation.text, fallback: res.explanation.fallback });
    } catch (err) {
      setExplanation({ text: errorMessage(err), fallback: true });
    } finally {
      setExplaining(false);
    }
  };

  const save = async () => {
    if (!parameters || !savedTitle.trim() || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      await apiClient.createScenario({
        title: savedTitle.trim(),
        parameters,
        ...(sourceText ? { sourceText } : {}),
        ...(pinnedSnapshotId ? { snapshotId: pinnedSnapshotId } : {}),
      });
      setSavedTitle("");
      const res = await apiClient.listScenarios();
      setSaved(res.items);
    } catch (err) {
      setSaveError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (id: string) => {
    try {
      await apiClient.deleteScenario(id);
      setSaved((items) => items.filter((s) => s.id !== id));
      setSelected((ids) => ids.filter((i) => i !== id));
    } catch (err) {
      setSaveError(errorMessage(err));
    }
  };

  const compare = async () => {
    if (selected.length < 2) return;
    setCompareError(null);
    try {
      const res = await apiClient.compareScenarios({ scenarioIds: selected });
      setCompareRows(res);
    } catch (err) {
      setCompareError(errorMessage(err));
    }
  };

  const result = simulation?.result ?? null;
  const topPositions = result
    ? [...result.positionResults]
        .sort((a, b) => Math.abs(b.absoluteContribution.amountMinor) - Math.abs(a.absoluteContribution.amountMinor))
        .slice(0, 10)
    : [];

  return (
    <section className="card space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-slate-100">Лаборатория сценариев</h2>
        <p className="mt-1 text-sm text-slate-400">
          Опишите сценарий словами или настройте шоки ползунками. Расчёт детерминированный: одинаковые
          параметры дают одинаковый результат.
        </p>
      </div>

      <Section title="Предложения по уязвимостям портфеля">
        <button
          type="button"
          onClick={loadVulnerabilities}
          disabled={vulnLoading}
          className="rounded-lg border border-surface-border px-3 py-1.5 text-sm text-slate-200 transition hover:bg-slate-800 disabled:opacity-50"
        >
          {vulnLoading ? "Загружаю…" : "Показать уязвимости"}
        </button>
        {vulnError && <p className="text-sm text-rose-300">{vulnError}</p>}
        {vulnerabilities && (
          <div className="flex flex-wrap gap-2">
            {vulnerabilities.proposals.map((p) => (
              <button
                key={p.kind + p.title}
                type="button"
                title={p.rationale}
                onClick={() => applyParameters(p.parameters)}
                className="rounded-full border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-200 transition hover:bg-amber-500/20"
              >
                {p.title}
              </button>
            ))}
          </div>
        )}
      </Section>

      <Section title="Свободный текст">
        <textarea
          className="min-h-20 w-full rounded-xl border border-surface-border bg-slate-900/60 p-3 text-sm text-slate-200 placeholder:text-slate-500"
          placeholder="Например: что будет с портфелем, если Сбер упадёт на 20%, а нефть просядет на 15%?"
          value={text}
          maxLength={1000}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={interpret}
            disabled={interpreting || text.trim().length < 3}
            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-500 disabled:opacity-50"
          >
            {interpreting ? "Распознаю…" : "Распознать сценарий"}
          </button>
          {interpretWarnings.length > 0 && (
            <span className="text-xs text-amber-300">{interpretWarnings.join("; ")}</span>
          )}
        </div>
        {interpretError && <p className="text-sm text-rose-300">{interpretError}</p>}
        {clarification && (
          <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-200">
            {clarification}
          </p>
        )}
        {interpretItems.length > 0 && (
          <ul className="list-disc space-y-1 pl-5 text-sm text-slate-300">
            {interpretItems.map((item, i) => (
              <li key={i}>
                {item.label}: {formatSignedPercent(item.shockPercent)}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Параметры шоков">
        {parameters ? (
          <div className="space-y-2">
            {parameters.shocks.map((shock, i) => (
              <ShockRow
                key={i}
                index={i}
                shock={shock}
                options={options}
                onChange={(next) =>
                  setParameters((prev) =>
                    prev ? { ...prev, shocks: prev.shocks.map((s, j) => (j === i ? next : s)) } : prev,
                  )
                }
                onRemove={() =>
                  setParameters((prev) => {
                    if (!prev) return prev;
                    const shocks = prev.shocks.filter((_, j) => j !== i);
                    return shocks.length > 0 ? { ...prev, shocks } : prev;
                  })
                }
              />
            ))}
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() =>
                  setParameters((prev) => {
                    if (!prev || prev.shocks.length >= 10) return prev;
                    const shocks: ScenarioShock[] = [
                      ...prev.shocks,
                      {
                        target:
                          options[0] && options[0].kind === "position"
                            ? { type: "position", positionId: options[0].positionId, ticker: options[0].ticker }
                            : { type: "largest_position" },
                        shockPercent: -10,
                      },
                    ];
                    return { ...prev, shocks };
                  })
                }
                disabled={parameters.shocks.length >= 10}
                className="rounded-lg border border-surface-border px-3 py-1.5 text-sm text-slate-200 transition hover:bg-slate-800 disabled:opacity-50"
              >
                + Добавить шок
              </button>
              <button
                type="button"
                onClick={() => simulate()}
                disabled={simulating || parameters.shocks.length === 0}
                className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-500 disabled:opacity-50"
              >
                {simulating ? "Считаю…" : "Рассчитать"}
              </button>
            </div>
          </div>
        ) : (
          <p className="text-sm text-slate-500">
            Распознайте сценарий из текста или выберите предложение по уязвимостям — параметры появятся здесь.
          </p>
        )}
        {simulateError && <p className="text-sm text-rose-300">{simulateError}</p>}
      </Section>

      {result && (
        <Section title="Результат симуляции">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-surface-border bg-slate-900/60 p-3">
              <p className="text-xs text-slate-500">Было</p>
              <p className="text-base font-medium text-slate-100">{formatMoney(result.baseValue)}</p>
            </div>
            <div className="rounded-xl border border-surface-border bg-slate-900/60 p-3">
              <p className="text-xs text-slate-500">Станет</p>
              <p className="text-base font-medium text-slate-100">{formatMoney(result.simulatedValue)}</p>
            </div>
            <div className="rounded-xl border border-surface-border bg-slate-900/60 p-3">
              <p className="text-xs text-slate-500">Изменение</p>
              <p className={`text-base font-medium ${profitToneClass(result.percentChange ?? 0)}`}>
                {result.percentChange === null ? "—" : formatSignedPercent(result.percentChange)}{" "}
                <span className="text-xs font-normal text-slate-400">
                  ({formatSignedMoney(result.absoluteChange)})
                </span>
              </p>
            </div>
          </div>
          {topPositions[0] && Math.abs(topPositions[0].absoluteContribution.amountMinor) > 0 && (
            <p className="text-sm text-slate-400">
              Главный вклад: {topPositions[0].tickerName}:{" "}
              {topPositions[0].appliedShockPercent === null
                ? "—"
                : formatSignedPercent(topPositions[0].appliedShockPercent)}{" "}
              ({formatSignedMoney(topPositions[0].absoluteContribution)})
            </p>
          )}
          {result.warnings.length > 0 && (
            <p className="text-xs text-amber-300">{result.warnings.join("; ")}</p>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="py-2 pr-3">Инструмент</th>
                  <th className="py-2 pr-3">Шок</th>
                  <th className="py-2 pr-3">Вклад</th>
                  <th className="py-2 pr-3">Доля до → после</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-border">
                {topPositions.map((p) => (
                  <tr key={p.positionId}>
                    <td className="py-2 pr-3 text-slate-200">
                      {p.tickerName}
                      <span className="ml-1 text-xs text-slate-500">({p.matchedBy})</span>
                    </td>
                    <td className={`py-2 pr-3 ${p.appliedShockPercent === null ? "text-slate-500" : profitToneClass(p.appliedShockPercent)}`}>
                      {p.appliedShockPercent === null ? "—" : formatSignedPercent(p.appliedShockPercent)}
                    </td>
                    <td className={`py-2 pr-3 ${profitToneClass(p.absoluteContribution.amountMinor)}`}>
                      {formatSignedMoney(p.absoluteContribution)}
                    </td>
                    <td className="py-2 pr-3 text-slate-400">
                      {formatPercent(p.allocationBefore)} → {formatPercent(p.allocationAfter)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {result.unaffectedPositions.length > 0 && (
            <p className="text-xs text-slate-500">
              Не затронуты: {result.unaffectedPositions.join(", ")}
            </p>
          )}
          <StrategyChecks result={result} />
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={explain}
              disabled={explaining}
              className="rounded-lg border border-surface-border px-3 py-1.5 text-sm text-slate-200 transition hover:bg-slate-800 disabled:opacity-50"
            >
              {explaining ? "Формирую…" : "Объяснить словами"}
            </button>
            <input
              className="w-56 rounded-lg border border-surface-border bg-slate-900 px-3 py-1.5 text-sm text-slate-200 placeholder:text-slate-500"
              placeholder="Название сценария"
              maxLength={120}
              value={savedTitle}
              onChange={(e) => setSavedTitle(e.target.value)}
            />
            <button
              type="button"
              onClick={save}
              disabled={saving || !savedTitle.trim() || !parameters}
              className="rounded-lg bg-emerald-600 px-4 py-1.5 text-sm font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
            >
              {saving ? "Сохраняю…" : "Сохранить"}
            </button>
          </div>
          {saveError && <p className="text-sm text-rose-300">{saveError}</p>}
          {explanation && (
            <div className="rounded-xl border border-surface-border bg-slate-900/60 p-3 text-sm text-slate-300">
              <p className="whitespace-pre-wrap">{explanation.text}</p>
              {explanation.fallback && (
                <p className="mt-2 text-xs text-amber-300">Ответ без AI (детерминированная сводка).</p>
              )}
            </div>
          )}
        </Section>
      )}

      {saved.length > 0 && (
        <Section title="Сохранённые сценарии">
          <ul className="space-y-2">
            {saved.map((s) => (
              <li
                key={s.id}
                className="flex flex-wrap items-center gap-3 rounded-xl border border-surface-border bg-slate-900/60 p-3 text-sm"
              >
                <input
                  type="checkbox"
                  className="accent-indigo-400"
                  checked={selected.includes(s.id)}
                  onChange={(e) =>
                    setSelected((ids) =>
                      e.target.checked
                        ? ids.length < 3
                          ? [...ids, s.id]
                          : ids
                        : ids.filter((i) => i !== s.id),
                    )
                  }
                />
                <span className="font-medium text-slate-200">{s.title}</span>
                <span className={profitToneClass(s.percentChange ?? 0)}>
                  {s.percentChange === null ? "—" : formatSignedPercent(s.percentChange)}
                </span>
                <span className="text-slate-500">{formatMoney(s.simulatedValue)}</span>
                {s.staleSnapshot && (
                  <span className="rounded-full border border-amber-500/40 px-2 py-0.5 text-[11px] text-amber-300">
                    снимок устарел
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => remove(s.id)}
                  className="ml-auto rounded-lg border border-rose-500/40 px-2 py-1 text-xs text-rose-300 transition hover:bg-rose-500/20"
                >
                  Удалить
                </button>
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={compare}
            disabled={selected.length < 2}
            className="rounded-lg border border-surface-border px-3 py-1.5 text-sm text-slate-200 transition hover:bg-slate-800 disabled:opacity-50"
          >
            Сравнить выбранные ({selected.length})
          </button>
          {compareError && <p className="text-sm text-rose-300">{compareError}</p>}
          {compareRows && (
            <div className="space-y-2">
              {!compareRows.sameSnapshot && (
                <p className="text-xs text-amber-300">{compareRows.message ?? "Сценарии на разных снимках — сравнение ориентировочное."}</p>
              )}
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="text-xs uppercase tracking-wider text-slate-500">
                    <tr>
                      <th className="py-2 pr-3">Сценарий</th>
                      <th className="py-2 pr-3">Было</th>
                      <th className="py-2 pr-3">Станет</th>
                      <th className="py-2 pr-3">Изменение</th>
                      <th className="py-2 pr-3">Главный вклад</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-surface-border">
                    {compareRows.rows.map((row) => (
                      <tr key={row.scenarioId}>
                        <td className="py-2 pr-3 text-slate-200">{row.title}</td>
                        <td className="py-2 pr-3 text-slate-400">{formatMoney(row.baseValue)}</td>
                        <td className="py-2 pr-3 text-slate-400">{formatMoney(row.simulatedValue)}</td>
                        <td className={`py-2 pr-3 ${profitToneClass(row.percentChange ?? 0)}`}>
                          {row.percentChange === null ? "—" : formatSignedPercent(row.percentChange)}
                        </td>
                        <td className="py-2 pr-3 text-slate-400">{row.mainContributor ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </Section>
      )}
    </section>
  );
}
