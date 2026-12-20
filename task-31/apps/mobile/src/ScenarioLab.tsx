import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PanResponder,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { ApiError } from "@investai/api-client";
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
  VulnerabilitiesResponse,
} from "@investai/contracts";

import { api } from "./api";
import { formatMinor, formatPercent, formatSignedMinor } from "./format";

const palette = {
  background: "#0b1220",
  card: "#111a2e",
  border: "#1e2a45",
  text: "#e7edf7",
  muted: "#8fa0bd",
  accent: "#10b981",
  danger: "#f87171",
  warn: "#fbbf24",
};

const TARGET_TYPE_LABELS: Record<ScenarioTargetType, string> = {
  position: "Инструмент",
  sector: "Отрасль",
  asset_class: "Класс активов",
  largest_position: "Крупнейшая",
};

const ASSET_TYPE_LABELS: Record<(typeof ASSET_TYPES)[number], string> = {
  stock: "Акции",
  bond: "Облигации",
  etf: "Фонды",
  currency: "Валюта",
  cash: "Кэш",
  futures: "Фьючерсы",
};

const STATUS_LABELS: Record<string, string> = {
  ok: "✓",
  violated: "✕",
  unavailable: "–",
};

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return fallback;
}

function plColor(value: number): string {
  return value > 0 ? palette.accent : value < 0 ? palette.danger : palette.muted;
}

interface SliderProps {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onChange: (next: number) => void;
}

function Slider({ value, min = SCENARIO_SHOCK_MIN_PERCENT, max = SCENARIO_SHOCK_MAX_PERCENT, step = 0.5, onChange }: SliderProps) {
  const widthRef = useRef(1);
  const valueRef = useRef(value);
  valueRef.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const setValueFromX = useCallback(
    (locationX: number) => {
      const width = widthRef.current;
      const ratio = Math.min(1, Math.max(0, locationX / width));
      const raw = min + ratio * (max - min);
      const snapped = Math.round(raw / step) * step;
      const clamped = Math.min(max, Math.max(min, snapped));
      if (clamped !== valueRef.current) {
        onChangeRef.current(clamped);
      }
    },
    [min, max, step],
  );

  const pan = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onStartShouldSetPanResponderCapture: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: (e) => setValueFromX(e.nativeEvent.locationX),
      onPanResponderMove: (e) => setValueFromX(e.nativeEvent.locationX),
    }),
  ).current;

  const ratio = (value - min) / (max - min);

  return (
    <View
      style={sliderStyles.trackWrap}
      onLayout={(e) => {
        widthRef.current = Math.max(1, e.nativeEvent.layout.width - 16);
      }}
      {...pan.panHandlers}
    >
      <View style={sliderStyles.track}>
        <View
          style={[
            sliderStyles.fill,
            ratio >= 0
              ? { left: "50%" as const, width: `${ratio * 50}%` as const }
              : { left: `${(1 + ratio) * 50}%` as const, width: `${-ratio * 50}%` as const },
          ]}
        />
        <View style={[sliderStyles.thumb, { left: `${ratio * 100}%` as const }]} />
      </View>
    </View>
  );
}

const sliderStyles = StyleSheet.create({
  trackWrap: { paddingVertical: 14, paddingHorizontal: 8 },
  track: {
    height: 4,
    borderRadius: 2,
    backgroundColor: palette.border,
    position: "relative",
  },
  fill: { position: "absolute", top: 0, bottom: 0, borderRadius: 2, backgroundColor: palette.accent },
  thumb: {
    position: "absolute",
    top: -8,
    width: 20,
    height: 20,
    marginLeft: -10,
    borderRadius: 10,
    backgroundColor: palette.text,
  },
});

interface TargetOption {
  kind: "position" | "sector";
  positionId?: string;
  ticker?: string;
  sector?: string;
}

function Chip({
  label,
  active,
  onPress,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={[styles.chip, active ? styles.chipActive : styles.chipIdle]}
    >
      <Text style={[styles.chipText, active ? styles.chipTextActive : null]}>{label}</Text>
    </Pressable>
  );
}

function ShockCard({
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
  const positions = useMemo(() => options.filter((o) => o.kind === "position"), [options]);
  const sectors = useMemo(() => options.filter((o) => o.kind === "sector"), [options]);

  useEffect(() => {
    if (targetType === "sector" && sectors.length === 0) {
      onChange({ target: { type: "largest_position" }, shockPercent: shock.shockPercent });
    }
  }, [targetType, sectors.length, shock.shockPercent, onChange]);

  const currentTargetValue =
    targetType === "position"
      ? shock.target.positionId ?? shock.target.ticker ?? ""
      : targetType === "sector"
        ? shock.target.sector ?? ""
        : targetType === "asset_class"
          ? shock.target.assetClass ?? ""
          : "";

  const pickType = (type: ScenarioTargetType) => {
    const fallback: ScenarioTarget =
      type === "position"
        ? { type: "position", positionId: positions[0]?.positionId ?? "", ticker: positions[0]?.ticker }
        : type === "sector"
          ? { type: "sector", sector: sectors[0]?.sector ?? "" }
          : type === "asset_class"
            ? { type: "asset_class", assetClass: "stock" }
            : { type: "largest_position" };
    onChange({ target: fallback, shockPercent: shock.shockPercent });
  };

  const pickValue = (value: string) => {
    if (targetType === "position") {
      const pos = positions.find((p) => p.positionId === value);
      onChange({
        target: { type: "position", positionId: value, ...(pos?.ticker ? { ticker: pos.ticker } : {}) },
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
    <View style={styles.shockCard}>
      <View style={styles.shockHeader}>
        <View style={styles.chipRow}>
          {(Object.keys(TARGET_TYPE_LABELS) as ScenarioTargetType[])
            .filter((t) => t !== "sector" || sectors.length > 0)
            .map((t) => (
              <Chip key={t} label={TARGET_TYPE_LABELS[t]} active={t === targetType} onPress={() => pickType(t)} />
            ))}
        </View>
        <Pressable style={styles.removeButton} onPress={onRemove}>
          <Text style={styles.removeButtonText}>Убрать</Text>
        </Pressable>
      </View>
      {targetType !== "largest_position" ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.valueRow}>
          <View style={styles.chipRow}>
            {targetType === "position" &&
              positions.map((p) => (
                <Chip
                  key={p.positionId}
                  label={p.ticker ?? p.positionId ?? "?"}
                  active={currentTargetValue === p.positionId}
                  onPress={() => p.positionId && pickValue(p.positionId)}
                />
              ))}
            {targetType === "sector" &&
              sectors.map((s) => (
                <Chip
                  key={s.sector}
                  label={s.sector ?? "?"}
                  active={currentTargetValue === s.sector}
                  onPress={() => s.sector && pickValue(s.sector)}
                />
              ))}
            {targetType === "asset_class" &&
              ASSET_TYPES.map((a) => (
                <Chip
                  key={a}
                  label={ASSET_TYPE_LABELS[a]}
                  active={currentTargetValue === a}
                  onPress={() => pickValue(a)}
                />
              ))}
          </View>
        </ScrollView>
      ) : (
        <Text style={styles.hint}>Определяется автоматически по текущему портфелю</Text>
      )}
      <View style={styles.sliderRow}>
        <Slider
          value={shock.shockPercent}
          onChange={(next) => onChange({ ...shock, shockPercent: next })}
        />
        <Text style={[styles.sliderValue, { color: plColor(shock.shockPercent) }]}>
          {formatPercent(shock.shockPercent, true)}
        </Text>
      </View>
      <Text style={styles.hint}>шок #{index + 1}</Text>
    </View>
  );
}

export function ScenarioLabScreen({ onBack }: { onBack: () => void }) {
  const [text, setText] = useState("");
  const [interpreting, setInterpreting] = useState(false);
  const [interpretError, setInterpretError] = useState<string | null>(null);
  const [interpretItems, setInterpretItems] = useState<
    { label: string; shockPercent: number }[]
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
  const [compare, setCompare] = useState<Awaited<ReturnType<typeof api.compareScenarios>> | null>(null);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [comparing, setComparing] = useState(false);

  const options: TargetOption[] = useMemo(() => {
    const result: TargetOption[] = [];
    const seenSectors = new Set<string>();
    for (const p of vulnerabilities?.snapshot.positions ?? []) {
      result.push({ kind: "position", positionId: p.id, ticker: p.ticker });
      if (p.sector && !seenSectors.has(p.sector)) {
        seenSectors.add(p.sector);
        result.push({ kind: "sector", sector: p.sector });
      }
    }
    return result;
  }, [vulnerabilities]);

  useEffect(() => {
    api
      .listScenarios()
      .then((res) => setSaved(res.items))
      .catch(() => undefined);
  }, []);

  const applyParameters = (next: ScenarioParameters) => {
    setParameters(next);
    setSimulation(null);
    setExplanation(null);
    setCompare(null);
  };

  const interpret = useCallback(async () => {
    const trimmed = text.trim();
    if (interpreting || trimmed.length < 3) return;
    setInterpreting(true);
    setInterpretError(null);
    setClarification(null);
    setInterpretItems([]);
    setInterpretWarnings([]);
    try {
      const res = await api.interpretScenario({ text: trimmed });
      setInterpretItems(
        res.interpretation.humanReadableItems.map((item) => ({
          label: item.label,
          shockPercent: item.shockPercent,
        })),
      );
      setInterpretWarnings(res.interpretation.warnings);
      if (res.interpretation.status === "ready" && res.interpretation.parameters) {
        setSourceText(trimmed);
        applyParameters(res.interpretation.parameters);
      } else {
        setClarification(res.interpretation.clarificationQuestion ?? "Уточните сценарий.");
      }
    } catch (err) {
      setInterpretError(errorMessage(err, "Не удалось распознать сценарий."));
    } finally {
      setInterpreting(false);
    }
  }, [text, interpreting]);

  const simulate = useCallback(async () => {
    if (!parameters || simulating) return;
    setSimulating(true);
    setSimulateError(null);
    setExplanation(null);
    try {
      const res = await api.simulateScenario({
        parameters,
        ...(pinnedSnapshotId ? { snapshotId: pinnedSnapshotId } : {}),
      });
      setSimulation(res);
      setPinnedSnapshotId(res.snapshot.id);
    } catch (err) {
      setSimulateError(errorMessage(err, "Не удалось рассчитать сценарий."));
    } finally {
      setSimulating(false);
    }
  }, [parameters, simulating, pinnedSnapshotId]);

  const loadVulnerabilities = useCallback(async () => {
    if (vulnLoading) return;
    setVulnLoading(true);
    setVulnError(null);
    try {
      const res = await api.getScenarioVulnerabilities();
      setVulnerabilities(res);
    } catch (err) {
      setVulnError(errorMessage(err, "Не удалось загрузить предложения."));
    } finally {
      setVulnLoading(false);
    }
  }, [vulnLoading]);

  const explain = useCallback(async () => {
    if (explaining || !simulation || !parameters) return;
    setExplaining(true);
    try {
      const res = await api.explainScenario({
        snapshotId: simulation.snapshot.id,
        parameters,
      });
      setExplanation({ text: res.explanation.text, fallback: res.explanation.fallback });
    } catch (err) {
      setExplanation({ text: errorMessage(err, "Не удалось получить объяснение."), fallback: true });
    } finally {
      setExplaining(false);
    }
  }, [explaining, simulation, parameters]);

  const refreshSaved = useCallback(async () => {
    try {
      const res = await api.listScenarios();
      setSaved(res.items);
    } catch {
      // non-fatal
    }
  }, []);

  const save = useCallback(async () => {
    const title = savedTitle.trim();
    if (!parameters || !title || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      await api.createScenario({
        title,
        parameters,
        ...(sourceText ? { sourceText } : {}),
        ...(pinnedSnapshotId ? { snapshotId: pinnedSnapshotId } : {}),
      });
      setSavedTitle("");
      await refreshSaved();
    } catch (err) {
      setSaveError(errorMessage(err, "Не удалось сохранить сценарий."));
    } finally {
      setSaving(false);
    }
  }, [parameters, savedTitle, saving, sourceText, pinnedSnapshotId, refreshSaved]);

  const remove = useCallback(async (id: string) => {
    try {
      await api.deleteScenario(id);
      setSaved((items) => items.filter((s) => s.id !== id));
      setSelected((ids) => ids.filter((i) => i !== id));
    } catch (err) {
      setSaveError(errorMessage(err, "Не удалось удалить сценарий."));
    }
  }, []);

  const runCompare = useCallback(async () => {
    if (selected.length < 2 || comparing) return;
    setComparing(true);
    setCompareError(null);
    try {
      const res = await api.compareScenarios({ scenarioIds: selected });
      setCompare(res);
    } catch (err) {
      setCompareError(errorMessage(err, "Не удалось сравнить сценарии."));
    } finally {
      setComparing(false);
    }
  }, [selected, comparing]);

  const result = simulation?.result ?? null;
  const topPositions = useMemo(() => {
    if (!result) return [];
    return [...result.positionResults]
      .sort(
        (a, b) =>
          Math.abs(b.absoluteContribution.amountMinor) -
          Math.abs(a.absoluteContribution.amountMinor),
      )
      .slice(0, 10);
  }, [result]);
  const top = topPositions.length > 0 ? topPositions[0] : undefined;

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="light-content" />
      <View style={styles.screenHeader}>
        <Pressable style={styles.backButton} onPress={onBack}>
          <Text style={styles.backButtonText}>← Назад</Text>
        </Pressable>
        <Text style={styles.title}>Лаборатория сценариев</Text>
      </View>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Предложения по уязвимостям</Text>
          <Pressable
            style={styles.button}
            onPress={() => void loadVulnerabilities()}
            disabled={vulnLoading}
          >
            <Text style={styles.buttonText}>
              {vulnLoading ? "Загружаю…" : "Показать уязвимости"}
            </Text>
          </Pressable>
          {vulnError ? <Text style={styles.errorText}>{vulnError}</Text> : null}
          {vulnerabilities ? (
            <View style={styles.chipRow}>
              {vulnerabilities.proposals.map((p) => (
                <Chip
                  key={p.kind}
                  label={p.title}
                  active={false}
                  onPress={() => applyParameters(p.parameters)}
                />
              ))}
            </View>
          ) : null}
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Свободный текст</Text>
          <TextInput
            style={styles.input}
            placeholder="Например: если Сбер упадёт на 20%"
            placeholderTextColor={palette.muted}
            multiline
            maxLength={1000}
            value={text}
            onChangeText={setText}
          />
          <Pressable
            style={[styles.button, text.trim().length < 3 ? styles.buttonDisabled : null]}
            onPress={() => void interpret()}
            disabled={interpreting || text.trim().length < 3}
          >
            <Text style={styles.buttonText}>{interpreting ? "Распознаю…" : "Распознать сценарий"}</Text>
          </Pressable>
          {interpretError ? <Text style={styles.errorText}>{interpretError}</Text> : null}
          {clarification ? <Text style={styles.warnText}>{clarification}</Text> : null}
          {interpretWarnings.length > 0 ? (
            <Text style={styles.warnText}>{interpretWarnings.join("; ")}</Text>
          ) : null}
          {interpretItems.map((item, i) => (
            <Text key={String(i)} style={styles.listLine}>
              • {item.label}: {formatPercent(item.shockPercent, true)}
            </Text>
          ))}
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Параметры шоков</Text>
          {parameters ? (
            <>
              {parameters.shocks.map((shock, i) => (
                <ShockCard
                  key={String(i)}
                  index={i}
                  shock={shock}
                  options={options}
                  onChange={(next) =>
                    setParameters((prev) =>
                      prev
                        ? { ...prev, shocks: prev.shocks.map((s, j) => (j === i ? next : s)) }
                        : prev,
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
              <View style={styles.rowGap}>
                <Pressable
                  style={styles.secondaryButton}
                  onPress={() =>
                    setParameters((prev) => {
                      if (!prev || prev.shocks.length >= 10) return prev;
                      const firstPosition = options.find((o) => o.kind === "position");
                      const target: ScenarioTarget = firstPosition?.positionId
                        ? {
                            type: "position",
                            positionId: firstPosition.positionId,
                            ...(firstPosition.ticker ? { ticker: firstPosition.ticker } : {}),
                          }
                        : { type: "largest_position" };
                      const shocks: ScenarioShock[] = [
                        ...prev.shocks,
                        { target, shockPercent: -10 },
                      ];
                      return { ...prev, shocks };
                    })
                  }
                >
                  <Text style={styles.secondaryButtonText}>+ Добавить шок</Text>
                </Pressable>
                <Pressable
                  style={[styles.button, styles.grow]}
                  onPress={() => void simulate()}
                  disabled={simulating || parameters.shocks.length === 0}
                >
                  <Text style={styles.buttonText}>{simulating ? "Считаю…" : "Рассчитать"}</Text>
                </Pressable>
              </View>
            </>
          ) : (
            <Text style={styles.muted}>
              Распознайте сценарий или выберите предложение — параметры появятся здесь.
            </Text>
          )}
          {simulateError ? <Text style={styles.errorText}>{simulateError}</Text> : null}
        </View>

        {result ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Результат симуляции</Text>
            <View style={styles.summaryRow}>
              <View style={styles.summaryCell}>
                <Text style={styles.muted}>Было</Text>
                <Text style={styles.summaryValue}>
                  {formatMinor(result.baseValue.amountMinor, result.baseValue.currency)}
                </Text>
              </View>
              <View style={styles.summaryCell}>
                <Text style={styles.muted}>Станет</Text>
                <Text style={styles.summaryValue}>
                  {formatMinor(result.simulatedValue.amountMinor, result.simulatedValue.currency)}
                </Text>
              </View>
              <View style={styles.summaryCell}>
                <Text style={styles.muted}>Изменение</Text>
                <Text style={[styles.summaryValue, { color: plColor(result.percentChange ?? 0) }]}>
                  {result.percentChange === null ? "—" : formatPercent(result.percentChange, true)}
                </Text>
                <Text style={styles.muted}>
                  {formatSignedMinor(result.absoluteChange.amountMinor, result.absoluteChange.currency)}
                </Text>
              </View>
            </View>
            {top && Math.abs(top.absoluteContribution.amountMinor) > 0 ? (
              <Text style={styles.muted}>
                Главный вклад: {top.tickerName}{" "}
                {top.appliedShockPercent === null ? "" : formatPercent(top.appliedShockPercent, true)} (
                {formatSignedMinor(top.absoluteContribution.amountMinor, top.absoluteContribution.currency)})
              </Text>
            ) : null}
            {result.warnings.length > 0 ? (
              <Text style={styles.warnText}>{result.warnings.join("; ")}</Text>
            ) : null}
            {topPositions.map((p) => (
              <View key={p.positionId} style={styles.positionRow}>
                <Text style={styles.positionTicker}>{p.tickerName}</Text>
                <Text style={[styles.positionChange, { color: plColor(p.absoluteContribution.amountMinor) }]}>
                  {p.appliedShockPercent === null ? "—" : formatPercent(p.appliedShockPercent, true)} (
                  {formatSignedMinor(
                    p.absoluteContribution.amountMinor,
                    p.absoluteContribution.currency,
                  )}
                  )
                </Text>
                <Text style={styles.positionWeight}>
                  {formatPercent(p.allocationBefore)} → {formatPercent(p.allocationAfter)}
                </Text>
              </View>
            ))}
            {result.unaffectedPositions.length > 0 ? (
              <Text style={styles.hint}>Не затронуты: {result.unaffectedPositions.join(", ")}</Text>
            ) : null}
            {result.strategyComparison ? (
              <View style={styles.checkBlock}>
                <Text style={styles.sectionHeader}>Лимиты стратегии</Text>
                {result.strategyComparison.checks.map((check) => (
                  <Text key={check.label} style={styles.listLine}>
                    {STATUS_LABELS[check.status]} {check.label}
                    {check.valueBeforePercent !== null && check.valueAfterPercent !== null
                      ? ` (${formatPercent(check.valueBeforePercent)} → ${formatPercent(check.valueAfterPercent)})`
                      : ""}
                  </Text>
                ))}
              </View>
            ) : null}
            <Pressable style={styles.secondaryButton} onPress={() => void explain()} disabled={explaining}>
              <Text style={styles.secondaryButtonText}>
                {explaining ? "Формирую…" : "Объяснить словами"}
              </Text>
            </Pressable>
            {explanation ? (
              <View style={styles.explanation}>
                <Text style={styles.listLine}>{explanation.text}</Text>
                {explanation.fallback ? (
                  <Text style={styles.warnText}>Ответ без AI (детерминированная сводка).</Text>
                ) : null}
              </View>
            ) : null}
            <TextInput
              style={styles.input}
              placeholder="Название сценария"
              placeholderTextColor={palette.muted}
              maxLength={120}
              value={savedTitle}
              onChangeText={setSavedTitle}
            />
            <Pressable
              style={[
                styles.button,
                !savedTitle.trim() || !parameters || saving ? styles.buttonDisabled : null,
              ]}
              onPress={() => void save()}
              disabled={saving || !savedTitle.trim() || !parameters}
            >
              <Text style={styles.buttonText}>{saving ? "Сохраняю…" : "Сохранить"}</Text>
            </Pressable>
            {saveError ? <Text style={styles.errorText}>{saveError}</Text> : null}
          </View>
        ) : null}

        {saved.length > 0 ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Сохранённые сценарии</Text>
            {saved.map((s) => (
              <View key={s.id} style={styles.savedRow}>
                <Pressable
                  style={[styles.checkbox, selected.includes(s.id) ? styles.checkboxOn : null]}
                  onPress={() =>
                    setSelected((ids) =>
                      ids.includes(s.id) ? ids.filter((i) => i !== s.id) : ids.length < 3 ? [...ids, s.id] : ids,
                    )
                  }
                >
                  {selected.includes(s.id) ? <Text style={styles.checkMark}>✓</Text> : null}
                </Pressable>
                <View style={styles.savedInfo}>
                  <Text style={styles.savedTitle}>{s.title}</Text>
                  <Text style={[styles.savedMeta, { color: plColor(s.percentChange ?? 0) }]}>
                    {s.percentChange === null ? "—" : formatPercent(s.percentChange, true)} ·{" "}
                    {formatMinor(s.simulatedValue.amountMinor, s.simulatedValue.currency)}
                    {s.staleSnapshot ? " · снимок устарел" : ""}
                  </Text>
                </View>
                <Pressable style={styles.removeButton} onPress={() => void remove(s.id)}>
                  <Text style={styles.removeButtonText}>Удалить</Text>
                </Pressable>
              </View>
            ))}
            <Pressable
              style={[styles.secondaryButton, selected.length < 2 ? styles.buttonDisabled : null]}
              onPress={() => void runCompare()}
              disabled={selected.length < 2 || comparing}
            >
              <Text style={styles.secondaryButtonText}>
                {comparing ? "Сравниваю…" : `Сравнить выбранные (${selected.length})`}
              </Text>
            </Pressable>
            {compareError ? <Text style={styles.errorText}>{compareError}</Text> : null}
            {compare ? (
              <View>
                {!compare.sameSnapshot ? (
                  <Text style={styles.warnText}>
                    {compare.message ?? "Сценарии на разных снимках — сравнение ориентировочное."}
                  </Text>
                ) : null}
                {compare.rows.map((row) => (
                  <View key={row.scenarioId} style={styles.positionRow}>
                    <Text style={styles.positionTicker}>{row.title}</Text>
                    <Text style={[styles.positionChange, { color: plColor(row.percentChange ?? 0) }]}>
                      {row.percentChange === null ? "—" : formatPercent(row.percentChange, true)}
                    </Text>
                    <Text style={styles.positionWeight}>
                      {formatMinor(row.simulatedValue.amountMinor, row.simulatedValue.currency)}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: palette.background },
  screenHeader: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 4,
    gap: 12,
  },
  backButton: { paddingVertical: 6, paddingHorizontal: 10, borderRadius: 8, backgroundColor: palette.card },
  backButtonText: { color: palette.accent, fontSize: 14, fontWeight: "600" },
  title: { color: palette.text, fontSize: 18, fontWeight: "700", flex: 1 },
  content: { paddingHorizontal: 16, paddingBottom: 32, gap: 16 },
  card: {
    backgroundColor: palette.card,
    borderColor: palette.border,
    borderWidth: 1,
    borderRadius: 14,
    padding: 16,
    gap: 8,
  },
  cardTitle: { color: palette.text, fontSize: 16, fontWeight: "700" },
  sectionHeader: { color: palette.text, fontSize: 14, fontWeight: "700" },
  muted: { color: palette.muted, fontSize: 13 },
  hint: { color: palette.muted, fontSize: 11 },
  warnText: { color: palette.warn, fontSize: 13 },
  errorText: { color: palette.danger, fontSize: 13 },
  listLine: { color: palette.text, fontSize: 13 },
  input: {
    backgroundColor: palette.background,
    borderColor: palette.border,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: palette.text,
    fontSize: 14,
    minHeight: 44,
    textAlignVertical: "top",
  },
  button: {
    backgroundColor: palette.accent,
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: "center",
  },
  buttonDisabled: { opacity: 0.5 },
  buttonText: { color: "#04120c", fontSize: 14, fontWeight: "700" },
  secondaryButton: {
    borderColor: palette.border,
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: "center",
  },
  secondaryButtonText: { color: palette.text, fontSize: 14, fontWeight: "600" },
  grow: { flex: 1 },
  rowGap: { flexDirection: "row", gap: 8 },
  chipRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chip: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 6 },
  chipActive: { backgroundColor: "rgba(16,185,129,0.2)", borderColor: palette.accent, borderWidth: 1 },
  chipIdle: { backgroundColor: palette.background, borderColor: palette.border, borderWidth: 1 },
  chipText: { color: palette.muted, fontSize: 12 },
  chipTextActive: { color: palette.accent, fontWeight: "700" },
  shockCard: {
    borderColor: palette.border,
    borderWidth: 1,
    borderRadius: 12,
    padding: 10,
    gap: 6,
    backgroundColor: palette.background,
  },
  shockHeader: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  valueRow: { flexGrow: 0 },
  removeButton: {
    borderColor: "rgba(248,113,113,0.4)",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
    alignSelf: "flex-start",
  },
  removeButtonText: { color: palette.danger, fontSize: 11 },
  sliderRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  sliderValue: { fontSize: 14, fontWeight: "700", width: 64, textAlign: "right" },
  summaryRow: { flexDirection: "row", gap: 8 },
  summaryCell: { flex: 1, gap: 2 },
  summaryValue: { color: palette.text, fontSize: 15, fontWeight: "700" },
  positionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderTopColor: palette.border,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingVertical: 6,
  },
  positionTicker: { color: palette.text, fontSize: 13, fontWeight: "600", flex: 1 },
  positionChange: { fontSize: 12, fontWeight: "600" },
  positionWeight: { color: palette.muted, fontSize: 11 },
  checkBlock: { gap: 4 },
  explanation: {
    backgroundColor: palette.background,
    borderColor: palette.border,
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    gap: 6,
  },
  savedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderTopColor: palette.border,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingVertical: 8,
  },
  savedInfo: { flex: 1, gap: 2 },
  savedTitle: { color: palette.text, fontSize: 14, fontWeight: "600" },
  savedMeta: { fontSize: 12 },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderColor: palette.border,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  checkboxOn: { backgroundColor: "rgba(16,185,129,0.25)", borderColor: palette.accent },
  checkMark: { color: palette.accent, fontSize: 14, fontWeight: "700" },
});
