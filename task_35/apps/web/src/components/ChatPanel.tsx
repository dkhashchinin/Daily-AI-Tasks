import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgentActionResponse,
  AgentChatResponse,
  PendingAction,
} from "@investai/contracts";
import { apiClient } from "../api/client";
import { ApiError } from "@investai/api-client";

interface ChatEntry {
  id: string;
  role: "user" | "assistant";
  text: string;
}

interface ConfirmState {
  action: PendingAction;
  busy: "confirm" | "cancel" | null;
}

function ToolCallsBlock({ toolCalls }: { toolCalls: AgentChatResponse["toolCalls"] }) {
  if (toolCalls.length === 0) return null;
  return (
    <div className="mt-3 rounded-xl border border-slate-700/60 bg-slate-900/50 p-3">
      <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">
        Что сделал помощник
      </p>
      <ul className="space-y-1 text-xs text-slate-400">
        {toolCalls.map((tc, i) => (
          <li key={i} className="flex items-start gap-2">
            <span className={tc.ok ? "text-emerald-400" : "text-rose-400"}>{tc.ok ? "✓" : "✗"}</span>
            <span>
              <span className="font-mono text-slate-300">{tc.name}</span>
              {tc.error ? ` — ${tc.error}` : ` — ${tc.durationMs} мс`}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ConfirmationCard({
  action,
  busy,
  onConfirm,
  onCancel,
}: {
  action: PendingAction;
  busy: ConfirmState["busy"];
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const minutesLeft = Math.max(0, Math.ceil((new Date(action.expiresAt).getTime() - Date.now()) / 60000));
  return (
    <div className="mt-3 rounded-xl border border-amber-400/50 bg-amber-400/10 p-4">
      <p className="text-sm font-semibold text-amber-200">Требуется подтверждение</p>
      <p className="mt-1 text-sm text-slate-200">{action.description}</p>
      <p className="mt-1 text-xs text-slate-400">
        Действие будет выполнено только после подтверждения. Запрос действителен {minutesLeft} мин.
      </p>
      <div className="mt-3 flex gap-3">
        <button
          type="button"
          onClick={onConfirm}
          disabled={busy !== null}
          className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {busy === "confirm" ? "Выполняем…" : "Подтвердить"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy !== null}
          className="rounded-lg border border-slate-500/60 px-4 py-2 text-sm font-medium text-slate-200 transition hover:bg-slate-700/40 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {busy === "cancel" ? "Отменяем…" : "Отменить"}
        </button>
      </div>
    </div>
  );
}

export function ChatPanel({ onActionResolved }: { onActionResolved?: () => void }) {
  const [entries, setEntries] = useState<ChatEntry[]>([
    {
      id: "welcome",
      role: "assistant",
      text:
        "Здравствуйте! Я ваш AI-помощник по инвестициям. Могу показать портфель, найти убыточные позиции, " +
        "ответить на вопросы о вашей стратегии со ссылками на базу знаний, добавить актив в наблюдение, " +
        "создать заметку или уведомление о цене. Изменяющие действия я выполняю только после вашего подтверждения.",
    },
  ]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastMeta, setLastMeta] = useState<AgentChatResponse | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [entries, confirmState]);

  const send = useCallback(
    async (message: string) => {
      const trimmed = message.trim();
      if (!trimmed || sending) return;
      setSending(true);
      setError(null);
      setConfirmState(null);
      setEntries((prev) => [...prev, { id: `u-${Date.now()}`, role: "user", text: trimmed }]);
      setInput("");
      try {
        const res = await apiClient.agentChat({
          message: trimmed,
          ...(sessionId ? { sessionId } : {}),
        });
        setSessionId(res.sessionId);
        setLastMeta(res);
        setEntries((prev) => [...prev, { id: `a-${Date.now()}`, role: "assistant", text: res.message }]);
        if (res.pendingAction) {
          setConfirmState({ action: res.pendingAction, busy: null });
        }
      } catch (err) {
        const apiError = err instanceof ApiError ? err : null;
        // Task 4 §11: on 429/AI-unavailable the chat falls back to the
        // deterministic auto-report so the user still gets portfolio facts.
        if (apiError && (apiError.status === 429 || [502, 503, 504].includes(apiError.status ?? 0))) {
          try {
            const report = await apiClient.getAutoReport();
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
                  `Всего в портфеле: ${(report.totalValue.amountMinor / 100).toLocaleString("ru-RU", { style: "currency", currency: "RUB" })}\n` +
                  `Прибыль/убыток: ${(report.profitOrLoss.amountMinor / 100).toLocaleString("ru-RU", { style: "currency", currency: "RUB" })} (${report.profitOrLossPercent.toFixed(1)}%)\n` +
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
            // auto-report also failed → fall through to the plain error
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
      if (!confirmState || confirmState.busy) return;
      const actionId = confirmState.action.id;
      setConfirmState({ ...confirmState, busy: kind });
      setError(null);
      try {
        const res: AgentActionResponse =
          kind === "confirm"
            ? await apiClient.confirmAgentAction(actionId)
            : await apiClient.cancelAgentAction(actionId);
        setEntries((prev) => [
          ...prev,
          { id: `a-${Date.now()}`, role: "assistant", text: res.agentMessage || res.message },
        ]);
        setConfirmState(null);
        onActionResolved?.();
      } catch (err) {
        const message =
          err instanceof ApiError || err instanceof Error
            ? err.message
            : "Не удалось обработать действие.";
        setError(message);
        setConfirmState(null);
      }
    },
    [confirmState, onActionResolved],
  );

  const quick = [
    "Покажи 3 самые убыточные акции портфеля",
    "Соответствует ли мой портфель моей стратегии?",
    "Создай уведомление о цене Сбербанка",
  ];

  return (
    <div className="card flex flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold text-white">AI-помощник</h2>
          <p className="mt-1 text-sm text-slate-400">
            Отвечает на вопросы о портфеле и вашей стратегии. Изменяющие действия — только после подтверждения.
          </p>
        </div>
        {lastMeta && (
          <span className="rounded-lg border border-slate-700/60 px-3 py-1 text-xs text-slate-500">
            модель: {lastMeta.model}
            {lastMeta.diagnostics ? (
              <>
                {" · маршрут: "}
                {lastMeta.diagnostics.route === "direct" ? "прямой" : lastMeta.diagnostics.route}
                {lastMeta.diagnostics.costRub != null
                  ? ` · ${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 4 }).format(lastMeta.diagnostics.costRub)} ₽`
                  : ""}
                {lastMeta.diagnostics.queueWaitMs > 500 ? ` · ожидание ${(lastMeta.diagnostics.queueWaitMs / 1000).toFixed(1)} с` : ""}
              </>
            ) : null}
          </span>
        )}
      </div>

      <div
        ref={scrollRef}
        className="mt-4 max-h-[28rem] min-h-[16rem] space-y-3 overflow-y-auto rounded-xl border border-slate-800/80 bg-slate-950/50 p-4"
      >
        {entries.map((e) => (
          <div key={e.id} className={e.role === "user" ? "flex justify-end" : "flex justify-start"}>
            <div
              className={
                e.role === "user"
                  ? "max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-emerald-500/90 px-4 py-2.5 text-sm text-slate-950"
                  : "max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-bl-md bg-slate-800/80 px-4 py-2.5 text-sm text-slate-100"
              }
            >
              {e.text}
            </div>
          </div>
        ))}

        {confirmState && (
          <ConfirmationCard
            action={confirmState.action}
            busy={confirmState.busy}
            onConfirm={() => resolveAction("confirm")}
            onCancel={() => resolveAction("cancel")}
          />
        )}

        {sending && (
          <div className="flex justify-start">
            <div className="rounded-2xl rounded-bl-md bg-slate-800/80 px-4 py-2.5 text-sm text-slate-400">
              Помощник думает…
            </div>
          </div>
        )}

        {lastMeta && lastMeta.toolCalls.length > 0 && !sending && (
          <ToolCallsBlock toolCalls={lastMeta.toolCalls} />
        )}
      </div>

      {error && (
        <div className="mt-3 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-sm text-rose-300">
          {error}
        </div>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        {quick.map((q) => (
          <button
            key={q}
            type="button"
            onClick={() => send(q)}
            disabled={sending}
            className="rounded-full border border-slate-600/60 px-3 py-1.5 text-xs text-slate-300 transition hover:border-emerald-400/60 hover:text-emerald-300 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {q}
          </button>
        ))}
      </div>

      <form
        className="mt-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send(input);
        }}
      >
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Спросите о портфеле, стратегии или попросите создать заметку…"
          className="flex-1 rounded-xl border border-slate-700/70 bg-slate-900/70 px-4 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-emerald-400/60 focus:outline-none"
        />
        <button
          type="submit"
          disabled={sending || input.trim().length === 0}
          className="rounded-xl bg-emerald-500 px-5 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
        >
          Отправить
        </button>
      </form>
    </div>
  );
}
