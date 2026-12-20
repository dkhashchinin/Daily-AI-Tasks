import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { ApiError } from "@investai/api-client";
import type { AgentActionResponse, AgentChatResponse, PendingAction } from "@investai/contracts";

import { api } from "./api";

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

interface ChatEntry {
  id: string;
  role: "user" | "assistant";
  text: string;
}

const QUICK_PROMPTS = [
  "Покажи 3 самые убыточные акции портфеля",
  "Соответствует ли мой портфель моей стратегии?",
  "Создай заметку в дневнике",
];

export function ChatScreen({ onBack }: { onBack: () => void }) {
  const [entries, setEntries] = useState<ChatEntry[]>([
    {
      id: "welcome",
      role: "assistant",
      text:
        "Здравствуйте! Я ваш AI-помощник. Могу показать портфель, найти убыточные позиции, " +
        "ответить на вопросы о стратегии со ссылками на базу знаний, добавить актив в наблюдение, " +
        "создать заметку или уведомление о цене. Изменяющие действия — только после вашего подтверждения.",
    },
  ]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastMeta, setLastMeta] = useState<AgentChatResponse | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [actionBusy, setActionBusy] = useState<"confirm" | "cancel" | null>(null);
  const scrollRef = useRef<ScrollView>(null);

  useEffect(() => {
    scrollRef.current?.scrollToEnd({ animated: true });
  }, [entries, pending, sending]);

  const send = useCallback(
    async (message: string) => {
      const trimmed = message.trim();
      if (!trimmed || sending) return;
      setSending(true);
      setError(null);
      setPending(null);
      setEntries((prev) => [...prev, { id: `u-${Date.now()}`, role: "user", text: trimmed }]);
      setInput("");
      try {
        const res = await api.agentChat({
          message: trimmed,
          ...(sessionId ? { sessionId } : {}),
        });
        setSessionId(res.sessionId);
        setLastMeta(res);
        setEntries((prev) => [...prev, { id: `a-${Date.now()}`, role: "assistant", text: res.message }]);
        setPending(res.pendingAction);
      } catch (err) {
        const apiError = err instanceof ApiError ? err : null;
        // Task 4 §11: on 429/AI-unavailable show the deterministic auto-report.
        if (apiError && (apiError.status === 429 || [502, 503, 504].includes(apiError.status ?? 0))) {
          try {
            const report = await api.getAutoReport();
            const rub = (minor: number) =>
              (minor / 100).toLocaleString("ru-RU", { style: "currency", currency: "RUB" });
            const largest = report.largestPosition
              ? `${report.largestPosition.name} — ${report.largestPosition.weightPercent.toFixed(1)}%`
              : "нет данных";
            const warnings = report.concentrationWarnings
              .map((w) => `• ${w.name} (${w.ticker}) — ${w.weightPercent.toFixed(1)}%`)
              .join("\n");
            setEntries((prev) => [
              ...prev,
              {
                id: `a-${Date.now()}`,
                role: "assistant",
                text:
                  `${report.notice}\n\n` +
                  `Всего: ${rub(report.totalValue.amountMinor)}\n` +
                  `Прибыль/убыток: ${rub(report.profitOrLoss.amountMinor)} (${report.profitOrLossPercent.toFixed(1)}%)\n` +
                  `Позиций: ${report.positionsCount}; крупнейшая: ${largest}` +
                  (warnings ? `\n\nВысокая концентрация:\n${warnings}` : ""),
              },
            ]);
            setError(
              apiError.status === 429
                ? `Достигнут лимит сообщений. Повторите через ${apiError.body?.retryAfterSeconds ?? 60} сек — пока показан автоотчёт портфеля.`
                : "AI временно недоступен — показан автоотчёт портфеля.",
            );
            return;
          } catch {
            // auto-report also failed → plain error below
          }
        }
        setError(
          err instanceof ApiError || err instanceof Error
            ? err.message
            : "Не удалось отправить сообщение. Попробуйте позже.",
        );
      } finally {
        setSending(false);
      }
    },
    [sending, sessionId],
  );

  const resolveAction = useCallback(
    async (kind: "confirm" | "cancel") => {
      if (!pending || actionBusy) return;
      setActionBusy(kind);
      setError(null);
      try {
        const res: AgentActionResponse =
          kind === "confirm"
            ? await api.confirmAgentAction(pending.id)
            : await api.cancelAgentAction(pending.id);
        setEntries((prev) => [
          ...prev,
          { id: `a-${Date.now()}`, role: "assistant", text: res.agentMessage || res.message },
        ]);
        setPending(null);
      } catch (err) {
        setError(
          err instanceof ApiError || err instanceof Error
            ? err.message
            : "Не удалось обработать действие.",
        );
        setPending(null);
      } finally {
        setActionBusy(null);
      }
    },
    [pending, actionBusy],
  );

  return (
    <SafeAreaView style={styles.screen}>
      <StatusBar barStyle="light-content" />

      <View style={styles.header}>
        <Pressable onPress={onBack} hitSlop={10}>
          <Text style={styles.backText}>← Назад</Text>
        </Pressable>
        <Text style={styles.title}>AI-помощник</Text>
        <View style={styles.headerSpacer} />
      </View>

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        keyboardVerticalOffset={Platform.OS === "ios" ? 0 : 0}
      >
        <ScrollView
          ref={scrollRef}
          style={styles.log}
          contentContainerStyle={styles.logContent}
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: false })}
        >
          {entries.map((e) => (
            <View
              key={e.id}
              style={[styles.bubbleRow, e.role === "user" ? styles.rowEnd : styles.rowStart]}
            >
              <Text style={[styles.bubble, e.role === "user" ? styles.bubbleUser : styles.bubbleAssistant]}>
                {e.text}
              </Text>
            </View>
          ))}

          {pending ? (
            <View style={styles.confirmCard}>
              <Text style={styles.confirmTitle}>Требуется подтверждение</Text>
              <Text style={styles.confirmText}>{pending.description}</Text>
              <View style={styles.buttonRow}>
                <Pressable
                  style={[styles.actionButton, styles.confirmButton]}
                  disabled={actionBusy !== null}
                  onPress={() => void resolveAction("confirm")}
                >
                  <Text style={styles.actionButtonText}>
                    {actionBusy === "confirm" ? "Выполняем…" : "Подтвердить"}
                  </Text>
                </Pressable>
                <Pressable
                  style={[styles.actionButton, styles.cancelButton]}
                  disabled={actionBusy !== null}
                  onPress={() => void resolveAction("cancel")}
                >
                  <Text style={styles.actionButtonTextCancel}>
                    {actionBusy === "cancel" ? "Отменяем…" : "Отменить"}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {sending ? <Text style={styles.muted}>Помощник думает…</Text> : null}

          {lastMeta && lastMeta.toolCalls.length > 0 && !sending ? (
            <View style={styles.toolCard}>
              <Text style={styles.toolTitle}>Что сделал помощник</Text>
              {lastMeta.toolCalls.map((tc, i) => (
                <Text key={String(i)} style={styles.toolLine}>
                  {tc.ok ? "✓" : "✗"} {tc.name}
                  {tc.error ? ` — ${tc.error}` : ` — ${String(tc.durationMs)} мс`}
                </Text>
              ))}
            </View>
          ) : null}

          {lastMeta?.diagnostics && !sending ? (
            <Text style={styles.muted}>
              Модель: {lastMeta.model} · маршрут: {lastMeta.diagnostics.route}
              {lastMeta.diagnostics.costRub != null
                ? ` · ${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 4 }).format(lastMeta.diagnostics.costRub)} ₽`
                : ""}
              {` · вызовов: ${lastMeta.diagnostics.modelCalls}`}
            </Text>
          ) : null}
        </ScrollView>

        {error ? <Text style={styles.errorText}>{error}</Text> : null}

        <View style={styles.quickRow}>
          {QUICK_PROMPTS.map((q) => (
            <Pressable
              key={q}
              style={styles.chip}
              disabled={sending}
              onPress={() => void send(q)}
            >
              <Text style={styles.chipText}>{q}</Text>
            </Pressable>
          ))}
        </View>

        <View style={styles.inputRow}>
          <TextInput
            style={styles.input}
            value={input}
            onChangeText={setInput}
            placeholder="Спросите о портфеле или попросите действие…"
            placeholderTextColor={palette.muted}
            multiline
            editable={!sending}
          />
          <Pressable
            style={[styles.sendButton, sending || input.trim().length === 0 ? styles.disabled : null]}
            disabled={sending || input.trim().length === 0}
            onPress={() => void send(input)}
          >
            {sending ? (
              <ActivityIndicator size="small" color="#0b1220" />
            ) : (
              <Text style={styles.sendText}>Отправить</Text>
            )}
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = {
  screen: { flex: 1, backgroundColor: palette.background },
  flex: { flex: 1 },
  header: {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 8,
    borderBottomColor: palette.border,
    borderBottomWidth: 1,
  },
  backText: { color: palette.accent, fontSize: 15, fontWeight: "600" as const },
  title: { color: palette.text, fontSize: 17, fontWeight: "700" as const, flex: 1, textAlign: "center" as const },
  headerSpacer: { width: 62 },
  log: { flex: 1 },
  logContent: { paddingHorizontal: 16, paddingVertical: 12, gap: 8 },
  muted: { color: palette.muted, fontSize: 13 },
  bubbleRow: { flexDirection: "row" as const },
  rowEnd: { justifyContent: "flex-end" as const },
  rowStart: { justifyContent: "flex-start" as const },
  bubble: {
    maxWidth: "88%" as const,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 14,
    lineHeight: 20,
  },
  bubbleUser: { backgroundColor: palette.accent, color: "#0b1220" },
  bubbleAssistant: { backgroundColor: "#182441", color: palette.text },
  confirmCard: {
    borderColor: palette.warn,
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 6,
  },
  confirmTitle: { color: palette.warn, fontSize: 14, fontWeight: "700" as const },
  confirmText: { color: palette.text, fontSize: 14 },
  buttonRow: { flexDirection: "row" as const, gap: 8, marginTop: 4 },
  actionButton: {
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 16,
    flex: 1,
    alignItems: "center" as const,
  },
  confirmButton: { backgroundColor: palette.accent },
  cancelButton: { backgroundColor: "#22304f" },
  actionButtonText: { color: "#0b1220", fontWeight: "700" as const, fontSize: 14 },
  actionButtonTextCancel: { color: palette.text, fontWeight: "600" as const, fontSize: 14 },
  toolCard: {
    borderColor: palette.border,
    backgroundColor: "#0d1526",
    borderRadius: 10,
    padding: 10,
    gap: 2,
  },
  toolTitle: { color: palette.muted, fontSize: 11, fontWeight: "700" as const, marginBottom: 2 },
  toolLine: { color: palette.muted, fontSize: 12 },
  errorText: { color: palette.danger, fontSize: 13, paddingHorizontal: 16 },
  quickRow: {
    flexDirection: "row" as const,
    flexWrap: "wrap" as const,
    gap: 8,
    paddingHorizontal: 16,
    paddingTop: 8,
  },
  chip: {
    borderColor: palette.border,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  chipText: { color: palette.muted, fontSize: 12 },
  inputRow: {
    flexDirection: "row" as const,
    gap: 8,
    alignItems: "flex-end" as const,
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 10,
  },
  input: {
    flex: 1,
    borderColor: palette.border,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: palette.text,
    fontSize: 14,
    minHeight: 44,
    maxHeight: 120,
  },
  sendButton: {
    backgroundColor: palette.accent,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  disabled: { opacity: 0.6 },
  sendText: { color: "#0b1220", fontWeight: "700" as const, fontSize: 14 },
};
