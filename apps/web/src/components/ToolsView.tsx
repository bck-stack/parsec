import { useEffect, useRef, useState } from "react";
import { COPY, MISSION_TABS, type MissionTab, type UiMode } from "../copy.js";
import { contractUrl, formatXlm, shortHash } from "../format.js";
import type { ParsecState } from "../types.js";
import type { FleetOrders } from "../useFleetOrder.js";
import { useMeteredStream } from "../useMeteredStream.js";
import { TAB_DEEP_LINK, readDeepLinkTab, writeUrl } from "../view.js";
import { DeployOwnVault } from "./DeployOwnVault.js";
import { FirewallTab } from "./FirewallTab.js";
import { FleetTopology } from "./FleetTopology.js";
import { LiveSelfTest } from "./LiveSelfTest.js";
import { LockdownTab } from "./LockdownTab.js";
import { ProofLedger } from "./ProofLedger.js";
import { StreamTab } from "./StreamTab.js";
import { VaultFilesTab } from "./VaultFilesTab.js";
import { WaterfallBar } from "./WaterfallBar.js";
import { Panel } from "./ui.js";

/** Every contract function with a control of its own: the page behind "All tools". */
export function ToolsView({ state, loading, mode, orders, refresh, onBack }: {
  state: ParsecState | null;
  loading: boolean;
  mode: UiMode;
  orders: FleetOrders;
  refresh: () => Promise<void>;
  onBack: () => void;
}) {
  const copy = COPY[mode];
  const plainMode = mode === "plain";
  const statePending = loading && !state;
  // `?tab=` deep link (Telegram Mini App buttons): read once on first render.
  const [deepLink] = useState(readDeepLinkTab);
  const [activeTab, setActiveTabState] = useState<MissionTab>(() => (deepLink && deepLink !== "proofs" ? deepLink : "redteam"));
  const [fleetDrawerOpen, setFleetDrawerOpen] = useState(deepLink === "qday");
  const stream = useMeteredStream(state, refresh);

  const setActiveTab = (tab: MissionTab) => {
    setActiveTabState(tab);
    writeUrl({ tab: TAB_DEEP_LINK[tab] }, false);
  };

  // Deep links land on their section once the first live state has rendered (stable layout).
  const deepLinkScrolled = useRef(false);
  useEffect(() => {
    if (deepLinkScrolled.current || !deepLink || loading) return;
    deepLinkScrolled.current = true;
    const target = document.getElementById(deepLink === "proofs" ? "proof-ledger" : "mission-tabs");
    target?.scrollIntoView({ block: "start" });
  }, [deepLink, loading]);

  return (
    <main className="mx-auto max-w-7xl space-y-4 px-4 py-5 sm:px-6" data-testid="tools-view">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold sm:text-3xl">{copy.toolsTitle}</h1>
        <button type="button" onClick={() => onBack()} className="text-sm font-medium text-[#F59E0B] underline">
          Back to the agents
        </button>
      </div>
      <LiveSelfTest mode={mode} />

      <section
        data-testid="fleet-strip"
        className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-slate-800 bg-[#0D111A] px-4 py-2.5 text-xs"
      >
        {statePending ? (
          <span className="inline-flex items-center gap-2 text-slate-400" aria-live="polite">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-slate-400" />
            Loading live Testnet state...
          </span>
        ) : (
          <>
            <span
              className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-0.5 text-[11px] font-semibold ${
                orders.lockdownActive
                  ? "border-[#EF4444]/50 bg-[#EF4444]/10 text-[#EF4444]"
                  : "border-[#10B981]/50 bg-[#10B981]/10 text-[#10B981]"
              }`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${orders.lockdownActive ? "bg-[#EF4444]" : "bg-[#10B981]"}`} />
              {plainMode
                ? orders.lockdownActive
                  ? "ALL WALLETS FROZEN"
                  : "ALL WALLETS ACTIVE"
                : orders.lockdownActive
                  ? "QUANTUM LOCKDOWN"
                  : "FLEET NORMAL"}
            </span>
            {state && state.vaults.length > 0 ? (
              state.vaults.map((v) => {
                const locked = v.isLockdownImage ?? orders.lockdownActive;
                return (
                  <a
                    key={v.contractId}
                    href={contractUrl(v.contractId)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 whitespace-nowrap text-slate-300 hover:text-[#F4F1EA]"
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${locked ? "bg-[#EF4444]" : "bg-[#10B981]"}`} />
                    <span className="font-medium text-slate-200">{v.name}</span>
                    <span className="mono-tabular text-slate-400">{formatXlm(v.buckets?.total_tracked)} XLM</span>
                  </a>
                );
              })
            ) : (
              <span className="text-slate-400">
                No fleet vaults detected yet. Deploy via <code className="mono-tabular text-[#F59E0B]">pnpm deploy:testnet</code>.
              </span>
            )}
          </>
        )}
        <button
          type="button"
          data-testid="fleet-drawer-toggle"
          aria-expanded={fleetDrawerOpen}
          aria-controls="fleet-drawer"
          onClick={() => setFleetDrawerOpen((v) => !v)}
          className="ml-auto whitespace-nowrap rounded-md border border-slate-700 bg-[#111622] px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:border-[#F59E0B]/60"
        >
          {fleetDrawerOpen
            ? plainMode
              ? "Hide wallet map"
              : "Hide fleet topology"
            : plainMode
              ? "Show wallet map & balances"
              : "Show CAP-85 topology & vault waterfalls"}
        </button>
      </section>

      {fleetDrawerOpen && (
        <div id="fleet-drawer" className="space-y-4" data-testid="fleet-drawer">
          <FleetTopology state={state} mode={mode} loading={loading} />
          <section className="grid gap-4 md:grid-cols-3">
            {statePending ? (
              <div className="rounded-xl border border-slate-800 bg-[#111622] p-6 text-sm text-slate-400 md:col-span-3">
                Loading live Testnet state...
              </div>
            ) : state && state.vaults.length > 0 ? (
              state.vaults.map((v) => {
                const locked = v.isLockdownImage ?? orders.lockdownActive;
                return (
                  <div key={v.contractId} className="space-y-3 rounded-xl border border-slate-800 bg-[#111622] p-4">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold">{v.name}</span>
                      <span
                        className={`rounded px-2 py-0.5 text-[11px] font-semibold ${
                          locked ? "bg-[#EF4444]/15 text-[#EF4444]" : "bg-[#10B981]/15 text-[#10B981]"
                        }`}
                      >
                        {plainMode ? (locked ? "FROZEN" : "ACTIVE") : locked ? "LOCKDOWN IMAGE" : "TREASURY IMAGE"}
                      </span>
                    </div>
                    <div className="mono-tabular flex items-center justify-between gap-2 text-xs text-slate-400">
                      <a href={contractUrl(v.contractId)} target="_blank" rel="noreferrer" className="truncate text-[#F59E0B] hover:underline">
                        {shortHash(v.contractId, 6, 5)}
                      </a>
                      <span className="shrink-0 whitespace-nowrap">
                        {formatXlm(v.buckets?.total_tracked)} XLM
                      </span>
                    </div>
                    <WaterfallBar buckets={v.buckets} locked={locked} compact />
                  </div>
                );
              })
            ) : (
              <div className="rounded-xl border border-slate-800 bg-[#111622] p-5 text-sm text-slate-400 md:col-span-3">
                No fleet vaults detected yet. Deploy via{" "}
                <code className="mono-tabular text-[#F59E0B]">pnpm deploy:testnet</code>.
              </div>
            )}
          </section>
        </div>
      )}

      <nav
        id="mission-tabs"
        aria-label={copy.lifecycle}
        className="scroll-mt-3 space-y-2 border-b border-slate-800 pb-3"
        data-testid="lifecycle-tabs"
      >
        <div className="text-[11px] font-medium uppercase tracking-[0.18em] text-slate-400">
          {copy.lifecycle}
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {MISSION_TABS
            .map((id) => [id, ...copy.tabs[id]] as [MissionTab, string, string])
            .map(([id, label, caption]) => (
            <button
              key={id}
              type="button"
              aria-current={activeTab === id ? "step" : undefined}
              data-testid={"tab-" + id}
              onClick={() => setActiveTab(id)}
              className={`min-w-0 rounded-lg px-3 py-2 text-left transition ${
                activeTab === id
                  ? "border border-[#F59E0B]/60 bg-[#F59E0B]/15"
                  : "border border-slate-800 bg-[#111622] hover:border-slate-700"
              }`}
            >
              <div
                className={`truncate whitespace-nowrap text-xs font-semibold ${
                  activeTab === id ? "text-[#F59E0B]" : "text-slate-200"
                }`}
              >
                {label}
              </div>
              <div className="mono-tabular truncate whitespace-nowrap text-[10px] text-slate-400" title={caption}>
                {caption}
              </div>
            </button>
          ))}
        </div>
      </nav>
      {activeTab === "stream" && <StreamTab state={state} mode={mode} stream={stream} />}
      {activeTab === "redteam" && <FirewallTab state={state} mode={mode} />}
      {activeTab === "qday" && <LockdownTab state={state} mode={mode} orders={orders} />}
      {activeTab === "deploy" && (
        <section className="grid gap-6">
          <Panel title={copy.panels.deploy}>
            <DeployOwnVault state={state} mode={mode} />
          </Panel>
        </section>
      )}

      {activeTab === "stream" && <VaultFilesTab state={state} mode={mode} refresh={refresh} />}

      <div id="proof-ledger" className="scroll-mt-3" data-testid="proof-ledger">
        <ProofLedger state={state} mode={mode} defaultOpen={deepLink === "proofs"} />
      </div>
    </main>
  );
}
