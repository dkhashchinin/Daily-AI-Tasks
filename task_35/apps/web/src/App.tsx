import { useEffect, useState } from "react";
import type { PortfolioResponse } from "@investai/contracts";
import { apiClient } from "./api/client";
import { ApiError } from "@investai/api-client";
import { Header } from "./components/Header";
import { SummaryCards } from "./components/SummaryCards";
import { AllocationSection } from "./components/AllocationSection";
import { PositionsTable } from "./components/PositionsTable";
import { ScenarioLabPanel } from "./components/ScenarioLabPanel";
import { AnalysisPanel } from "./components/AnalysisPanel";
import { ChatPanel } from "./components/ChatPanel";
import { UserLists } from "./components/UserLists";
import { Disclaimer } from "./components/Disclaimer";

type LoadState =
  | { status: "loading" }
  | { status: "success"; data: PortfolioResponse }
  | { status: "error"; message: string };

export default function App() {
  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [listsKey, setListsKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    apiClient
      .getPortfolio()
      .then((data) => {
        if (!cancelled) setLoadState({ status: "success", data });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message =
          err instanceof ApiError
            ? err.message
            : "Не удалось загрузить портфель. Проверьте подключение к серверу.";
        setLoadState({ status: "error", message });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="mx-auto min-h-screen w-full max-w-5xl px-4 py-8 sm:px-6">
      <Header data={loadState.status === "success" ? loadState.data : null} />

      {loadState.status === "loading" && <SummaryCards data={null} />}

      {loadState.status === "error" && (
        <div className="rounded-2xl border border-rose-500/40 bg-rose-500/10 p-5 text-sm text-rose-300">
          {loadState.message}
        </div>
      )}

      {loadState.status === "success" && (
        <main className="space-y-8">
          <SummaryCards data={loadState.data} />
          <AllocationSection
            assetAllocation={loadState.data.summary.assetAllocation}
            sectorAllocation={loadState.data.summary.sectorAllocation}
          />
          <PositionsTable data={loadState.data} />
          <ScenarioLabPanel />
          <ChatPanel onActionResolved={() => setListsKey((k) => k + 1)} />
          <UserLists refreshKey={listsKey} />
          <AnalysisPanel />
        </main>
      )}

      <Disclaimer />
    </div>
  );
}
