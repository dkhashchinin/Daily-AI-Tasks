import React, { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { ApiError } from "@investai/api-client";
import type {
  PortfolioAnalysisResponse,
  PortfolioResponse,
} from "@investai/contracts";

import { api, DEMO_QUESTION } from "./src/api";
import { ChatScreen } from "./src/Chat";
import { ScenarioLabScreen } from "./src/ScenarioLab";
import {
  formatMinor,
  formatPercent,
  formatQty,
  formatSignedMinor,
} from "./src/format";

const palette = {
  background: "#0b1220",
  card: "#111a2e",
  border: "#1e2a45",
  text: "#e7edf7",
  muted: "#8fa0bd",
  accent: "#10b981",
  danger: "#f87171",
};

const ANALYSIS_SECTIONS = [
  { key: "overview" as const, title: "Общая характеристика", isBullets: false },
  { key: "strengths" as const, title: "Сильные стороны", isBullets: true },
  { key: "risks" as const, title: "Основные риски", isBullets: true },
  { key: "concentration" as const, title: "Концентрация", isBullets: true },
  { key: "attention" as const, title: "На что обратить внимание", isBullets: true },
  { key: "limitations" as const, title: "Ограничения", isBullets: true },
];

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.kind === "timeout") {
      return "Сервер не ответил за отведённое время. Попробуйте ещё раз.";
    }
    if (err.kind === "http" && err.status && err.status >= 400 && err.status < 500) {
      return err.message;
    }
    if (err.kind === "network") {
      return `${fallback} (${err.message})`;
    }
  }
  return fallback;
}

export default function App() {
  return (
    <SafeAreaProvider>
      <Main />
    </SafeAreaProvider>
  );
}

function Main() {
  const [data, setData] = useState<PortfolioResponse | null>(null);
  const [portfolioError, setPortfolioError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const [analysis, setAnalysis] = useState<PortfolioAnalysisResponse | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [scenarioOpen, setScenarioOpen] = useState(false);
  const [listsKey, setListsKey] = useState(0);
  const [lists, setLists] = useState<{
    watchlist: { ticker: string; name: string }[];
    notes: { title: string; body: string }[];
    alerts: { ticker: string; name: string; direction: "above" | "below"; priceMinor: number; currency: string }[];
  } | null>(null);
  const [listsError, setListsError] = useState<string | null>(null);

  const loadLists = useCallback(async () => {
    setListsError(null);
    try {
      const [watchlist, notes, alerts] = await Promise.all([api.getWatchlist(), api.getNotes(), api.getPriceAlerts()]);
      setLists({
        watchlist: watchlist.items.map((i) => ({ ticker: i.ticker, name: i.name })),
        notes: notes.items.map((i) => ({ title: i.title, body: i.body })),
        alerts: alerts.items.map((i) => ({
          ticker: i.ticker,
          name: i.name,
          direction: i.direction,
          priceMinor: i.price.amountMinor,
          currency: i.price.currency,
        })),
      });
    } catch {
      setListsError("Данные помощника недоступны.");
    }
  }, []);

  useEffect(() => {
    void loadLists();
  }, [loadLists, listsKey]);

  const loadPortfolio = useCallback(async (silent: boolean) => {
    if (silent) {
      setRefreshing(true);
    } else {
      setLoading(true);
      setPortfolioError(null);
    }
    try {
      const result = await api.getPortfolio();
      setData(result);
      setPortfolioError(null);
    } catch (err) {
      setPortfolioError(errorMessage(err, "Не удалось загрузить портфель. Проверьте подключение."));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadPortfolio(false);
  }, [loadPortfolio]);

  const runAnalysis = useCallback(async () => {
    setAnalyzing(true);
    setAnalysisError(null);
    try {
      const result = await api.analyzePortfolio({ question: DEMO_QUESTION });
      setAnalysis(result);
    } catch (err) {
      setAnalysisError(errorMessage(err, "AI-анализ временно недоступен. Попробуйте позже."));
    } finally {
      setAnalyzing(false);
    }
  }, []);

  const metrics = data?.summary.positions ?? [];

  const renderPosition = useCallback(({ item }: { item: (typeof metrics)[number] }) => {
    const plPositive = item.profitOrLoss.amountMinor > 0;
    const plNegative = item.profitOrLoss.amountMinor < 0;
    const plColor = plPositive ? palette.accent : plNegative ? palette.danger : palette.muted;
    return (
      <View style={styles.positionCard}>
        <View style={styles.positionHeader}>
          <View style={styles.positionTitle}>
            <Text style={styles.ticker}>{item.ticker}</Text>
            <Text style={styles.positionName} numberOfLines={1}>
              {item.name}
            </Text>
          </View>
          <View style={styles.positionValue}>
            <Text style={styles.value}>{formatMinor(item.marketValue.amountMinor, item.marketValue.currency)}</Text>
            <Text style={styles.weight}>{formatPercent(item.weightPercent)} портфеля</Text>
          </View>
        </View>
        <View style={styles.positionMeta}>
          <Text style={styles.metaText}>
            {item.assetType} · {formatQty(item.quantity)} шт
          </Text>
          <Text style={[styles.plText, { color: plColor }]}>
            {formatSignedMinor(item.profitOrLoss.amountMinor, item.profitOrLoss.currency)} ·{" "}
            {formatPercent(item.profitOrLossPercent, true)}
          </Text>
        </View>
      </View>
    );
  }, []);

  if (loading) {
    return (
      <SafeAreaView style={styles.container}>
        <StatusBar barStyle="light-content" />
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={palette.accent} />
          <Text style={styles.muted}>Загружаем портфель…</Text>
        </View>
      </SafeAreaView>
    );
  }

  if (portfolioError || !data) {
    return (
      <SafeAreaView style={styles.container}>
        <StatusBar barStyle="light-content" />
        <View style={styles.centered}>
          <Text style={styles.errorText}>{portfolioError ?? "Портфель недоступен"}</Text>
          <Pressable style={styles.button} onPress={() => void loadPortfolio(false)}>
            <Text style={styles.buttonText}>Обновить</Text>
          </Pressable>
        </View>
      </SafeAreaView>
    );
  }

  const { portfolio, summary } = data;
  const plPositive = summary.profitOrLoss.amountMinor > 0;
  const plColor = plPositive ? palette.accent : palette.danger;

  if (chatOpen) {
    return <ChatScreen onBack={() => { setChatOpen(false); setListsKey((k) => k + 1); }} />;
  }

  if (scenarioOpen) {
    return <ScenarioLabScreen onBack={() => setScenarioOpen(false)} />;
  }

  const hasLists =
    !!lists && (lists.watchlist.length > 0 || lists.notes.length > 0 || lists.alerts.length > 0);

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="light-content" />
      <View style={styles.header}>
        <Text style={styles.title}>InvestAI</Text>
        <Text style={styles.subtitle}>
          {portfolio.name}
          {portfolio.isDemo ? " · демонстрационные данные" : ""}
        </Text>
      </View>
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void Promise.all([loadPortfolio(true), loadLists()])}
            tintColor={palette.accent}
          />
        }
      >
        <View style={styles.card}>
          <Text style={styles.muted}>Общая стоимость</Text>
          <Text style={styles.bigValue}>
            {formatMinor(summary.totalValue.amountMinor, summary.totalValue.currency)}
          </Text>
          <Text style={styles.muted}>
            Вложено: {formatMinor(summary.investedValue.amountMinor, summary.investedValue.currency)}
          </Text>
          <Text style={[styles.pl, { color: plColor }]}>
            {formatSignedMinor(summary.profitOrLoss.amountMinor, summary.profitOrLoss.currency)} ·{" "}
            {formatPercent(summary.profitOrLossPercent, true)} к вложенной сумме
          </Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Структура портфеля</Text>
          {summary.assetAllocation.map((item) => (
            <View key={item.key} style={styles.allocRow}>
              <Text style={styles.allocLabel}>{item.label}</Text>
              <Text style={styles.allocValue}>
                {formatPercent(item.weightPercent)} ·{" "}
                {formatMinor(item.value.amountMinor, item.value.currency)}
              </Text>
            </View>
          ))}
        </View>

        <FlatList
          data={metrics}
          keyExtractor={(item) => item.positionId}
          renderItem={renderPosition}
          scrollEnabled={false}
          ListHeaderComponent={
            <Text style={styles.sectionTitle}>Позиции · {String(summary.positionsCount)}</Text>
          }
        />

        <Pressable style={styles.card} onPress={() => setScenarioOpen(true)}>
          <Text style={styles.cardTitle}>Лаборатория сценариев</Text>
          <Text style={styles.muted}>
            «Что будет, если…»: распознайте сценарий словами, двигайте ползунки шоков и сравните с лимитами вашей стратегии.
          </Text>
          <View style={styles.button}>
            <Text style={styles.buttonText}>Открыть лабораторию</Text>
          </View>
        </Pressable>

        <Pressable style={styles.card} onPress={() => setChatOpen(true)}>
          <Text style={styles.cardTitle}>AI-помощник</Text>
          <Text style={styles.muted}>
            Отвечает на вопросы о портфеле и стратегии. Изменяющие действия — после подтверждения.
          </Text>
          <View style={styles.button}>
            <Text style={styles.buttonText}>Открыть чат</Text>
          </View>
        </Pressable>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Данные помощника</Text>
          <Text style={styles.muted}>
            Результаты изменяющих действий помощника (наблюдение, дневник, уведомления о цене).
          </Text>
          {listsError ? <Text style={styles.errorText}>{listsError}</Text> : null}
          {lists && !hasLists ? (
            <Text style={styles.muted}>
              Пока пусто. Попросите помощника добавить актив в наблюдение, создать заметку или
              уведомление о цене — результаты появятся здесь.
            </Text>
          ) : null}
          {lists && lists.watchlist.length > 0 ? (
            <View style={styles.listBlock}>
              <Text style={styles.sectionHeader}>Список наблюдения</Text>
              {lists.watchlist.map((item) => (
                <Text key={item.ticker} style={styles.listLine}>
                  • {item.ticker} — {item.name}
                </Text>
              ))}
            </View>
          ) : null}
          {lists && lists.notes.length > 0 ? (
            <View style={styles.listBlock}>
              <Text style={styles.sectionHeader}>Дневник</Text>
              {lists.notes.map((note, i) => (
                <Text key={String(i)} style={styles.listLine}>
                  • {note.title}: {note.body}
                </Text>
              ))}
            </View>
          ) : null}
          {lists && lists.alerts.length > 0 ? (
            <View style={styles.listBlock}>
              <Text style={styles.sectionHeader}>Уведомления о цене</Text>
              {lists.alerts.map((alert, i) => (
                <Text key={String(i)} style={styles.listLine}>
                  • {alert.ticker} {alert.direction === "above" ? "выше" : "ниже"}{" "}
                  {formatMinor(alert.priceMinor, alert.currency)}
                </Text>
              ))}
            </View>
          ) : null}
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>AI-анализ портфеля</Text>
          <Text style={styles.muted}>
            Модель получит уже рассчитанные показатели портфеля и подготовит структурированный разбор.
          </Text>
          {analyzing && (
            <View style={styles.centeredInline}>
              <ActivityIndicator color={palette.accent} />
              <Text style={styles.muted}>Модель анализирует портфель…</Text>
            </View>
          )}
          {analysisError ? <Text style={styles.errorText}>{analysisError}</Text> : null}
          {!analyzing ? (
            <Pressable style={styles.button} onPress={() => void runAnalysis()}>
              <Text style={styles.buttonText}>
                {analysis ? "Повторить анализ" : "Проанализировать портфель"}
              </Text>
            </Pressable>
          ) : null}
          {analysis ? (
            <View style={styles.analysis}>
              {ANALYSIS_SECTIONS.map((section) => {
                const value: string | string[] = analysis.analysis[section.key];
                const bullets: string[] = Array.isArray(value) ? value : [value];
                return (
                  <View key={section.key} style={styles.section}>
                    <Text style={styles.sectionHeader}>{section.title}</Text>
                    {bullets.map((bullet, idx) => (
                      <Text key={String(idx)} style={styles.bullet}>
                        {section.isBullets ? "• " : ""}
                        {bullet}
                      </Text>
                    ))}
                  </View>
                );
              })}
              <Text style={styles.muted}>
                Модель: {analysis.model} · {String(analysis.latencyMs)} мс
              </Text>
            </View>
          ) : null}
        </View>

        <Text style={styles.disclaimer}>
          InvestAI — демонстрационный проект. Анализ носит информационный характер, не является
          индивидуальной инвестиционной рекомендацией и не гарантирует доходность.
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: palette.background },
  centered: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24 },
  centeredInline: { alignItems: "center", gap: 8, paddingVertical: 12 },
  content: { paddingHorizontal: 16, paddingBottom: 32, gap: 16 },
  header: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4 },
  title: { color: palette.text, fontSize: 24, fontWeight: "700" },
  subtitle: { color: palette.muted, fontSize: 13, marginTop: 2 },
  card: {
    backgroundColor: palette.card,
    borderColor: palette.border,
    borderWidth: 1,
    borderRadius: 14,
    padding: 16,
    gap: 6,
  },
  cardTitle: { color: palette.text, fontSize: 17, fontWeight: "700", marginBottom: 4 },
  sectionTitle: { color: palette.text, fontSize: 17, fontWeight: "700", marginBottom: 8 },
  bigValue: { color: palette.text, fontSize: 28, fontWeight: "700" },
  muted: { color: palette.muted, fontSize: 13 },
  pl: { fontSize: 15, fontWeight: "600" },
  positionCard: {
    backgroundColor: palette.card,
    borderColor: palette.border,
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    marginBottom: 10,
  },
  positionHeader: { flexDirection: "row", justifyContent: "space-between" },
  positionTitle: { flex: 1, marginRight: 8 },
  positionValue: { alignItems: "flex-end" },
  ticker: { color: palette.text, fontSize: 16, fontWeight: "700" },
  positionName: { color: palette.muted, fontSize: 12, marginTop: 2, flexShrink: 1 },
  value: { color: palette.text, fontSize: 15, fontWeight: "600" },
  weight: { color: palette.muted, fontSize: 12, marginTop: 2 },
  positionMeta: { flexDirection: "row", justifyContent: "space-between", marginTop: 8 },
  metaText: { color: palette.muted, fontSize: 12 },
  plText: { fontSize: 12, fontWeight: "600" },
  allocRow: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 3 },
  allocLabel: { color: palette.text, fontSize: 14 },
  allocValue: { color: palette.muted, fontSize: 13 },
  button: {
    backgroundColor: palette.accent,
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: "center",
    marginTop: 10,
  },
  buttonText: { color: "#0b1220", fontWeight: "700", fontSize: 15 },
  analysis: { marginTop: 12, gap: 10 },
  section: { gap: 4 },
  sectionHeader: { color: palette.text, fontSize: 14, fontWeight: "700" },
  listBlock: { marginTop: 10, gap: 4 },
  listLine: { color: palette.text, fontSize: 13, lineHeight: 18 },
  bullet: { color: palette.text, fontSize: 13, lineHeight: 19 },
  errorText: { color: palette.danger, fontSize: 13 },
  disclaimer: { color: palette.muted, fontSize: 11, lineHeight: 16, paddingHorizontal: 4 },
});
