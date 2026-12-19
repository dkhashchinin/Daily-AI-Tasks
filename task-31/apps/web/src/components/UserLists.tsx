import { useEffect, useState } from "react";
import type { NotesResponse, PriceAlertsResponse, WatchlistResponse } from "@investai/contracts";
import { apiClient } from "../api/client";

type ListsState =
  | { status: "loading" }
  | { status: "loaded"; watchlist: WatchlistResponse; notes: NotesResponse; alerts: PriceAlertsResponse }
  | { status: "hidden" };

function formatRub(minor: number): string {
  return `${(Math.round(minor) / 100).toLocaleString("ru-RU", { minimumFractionDigits: 2 })} ₽`;
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });
}

export function UserLists({ refreshKey = 0 }: { refreshKey?: number }) {
  const [state, setState] = useState<ListsState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    Promise.all([apiClient.getWatchlist(), apiClient.getNotes(), apiClient.getPriceAlerts()])
      .then(([watchlist, notes, alerts]) => {
        if (!cancelled) setState({ status: "loaded", watchlist, notes, alerts });
      })
      .catch(() => {
        if (!cancelled) setState({ status: "hidden" });
      });
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  if (state.status !== "loaded") return null;

  const empty =
    state.watchlist.items.length === 0 &&
    state.notes.items.length === 0 &&
    state.alerts.items.length === 0;

  return (
    <div className="card">
      <h2 className="text-lg font-semibold text-white">Данные помощника</h2>
      <p className="mt-1 text-sm text-slate-400">
        Результаты изменяющих действий помощника (список наблюдения, дневник, уведомления о цене).
      </p>

      {empty && (
        <p className="mt-4 text-sm text-slate-500">
          Пока пусто. Попросите помощника добавить актив в наблюдение, создать заметку или уведомление о цене —
          результаты появятся здесь.
        </p>
      )}

      {state.watchlist.items.length > 0 && (
        <div className="mt-4">
          <h3 className="section-title">Список наблюдения</h3>
          <ul className="space-y-2">
            {state.watchlist.items.map((item) => (
              <li
                key={item.id}
                className="flex items-center justify-between rounded-xl border border-slate-800/80 bg-slate-950/40 px-4 py-2.5 text-sm"
              >
                <span>
                  <span className="font-mono text-emerald-300">{item.ticker}</span>
                  <span className="ml-2 text-slate-300">{item.name}</span>
                </span>
                <span className="text-xs text-slate-500">{formatDate(item.createdAt)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {state.notes.items.length > 0 && (
        <div className="mt-4">
          <h3 className="section-title">Дневник</h3>
          <ul className="space-y-2">
            {state.notes.items.map((note) => (
              <li key={note.id} className="rounded-xl border border-slate-800/80 bg-slate-950/40 px-4 py-2.5 text-sm">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-slate-200">{note.title}</span>
                  <span className="text-xs text-slate-500">{formatDate(note.createdAt)}</span>
                </div>
                <p className="mt-1 whitespace-pre-wrap text-slate-400">{note.body}</p>
              </li>
            ))}
          </ul>
        </div>
      )}

      {state.alerts.items.length > 0 && (
        <div className="mt-4">
          <h3 className="section-title">Уведомления о цене</h3>
          <ul className="space-y-2">
            {state.alerts.items.map((alert) => (
              <li
                key={alert.id}
                className="flex items-center justify-between rounded-xl border border-slate-800/80 bg-slate-950/40 px-4 py-2.5 text-sm"
              >
                <span>
                  <span className="font-mono text-emerald-300">{alert.ticker}</span>
                  <span className="ml-2 text-slate-300">
                    {alert.direction === "above" ? "выше" : "ниже"} {formatRub(alert.price.amountMinor)}
                  </span>
                </span>
                <span className="text-xs text-slate-500">{formatDate(alert.createdAt)}</span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-slate-500">
            Уведомления сохранены; автоматическое срабатывание появится позже.
          </p>
        </div>
      )}
    </div>
  );
}
