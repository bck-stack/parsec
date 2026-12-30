import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useState } from "react";
import { FleetRun } from "./components/FleetRun.js";
import { Hero } from "./components/Hero.js";
import { LockdownBanner } from "./components/LockdownBanner.js";
import { OwnAgents } from "./components/OwnAgents.js";
import { SiteFooter } from "./components/SiteFooter.js";
import { TerminalLine } from "./components/TerminalLine.js";
import { SiteHeader } from "./components/SiteHeader.js";
import { ErrorNote } from "./components/ui.js";
import { COPY, MODE_STORAGE_KEY, type UiMode, initialMode } from "./copy.js";
import { initTelegramMiniApp, isTelegramMiniApp } from "./telegramWebApp.js";
import type { ParsecState, StatsPayload } from "./types.js";
import { useFleetOrder } from "./useFleetOrder.js";
import { type AppView, readView, writeUrl } from "./view.js";

// Everything behind "All tools" and "Live Stats" loads when a visitor opens it.
const tools = () => import("./components/tools.js");
const AddressCheck = lazy(async () => ({ default: (await tools()).AddressCheck }));
const CardForYourContract = lazy(async () => ({ default: (await tools()).CardForYourContract }));
const LedgerCheck = lazy(async () => ({ default: (await tools()).LedgerCheck }));
const ProtectAccount = lazy(async () => ({ default: (await tools()).ProtectAccount }));
const SignatureAlarm = lazy(async () => ({ default: (await tools()).SignatureAlarm }));
const StatsView = lazy(async () => ({ default: (await tools()).StatsView }));
const ToolsView = lazy(async () => ({ default: (await tools()).ToolsView }));

const QUESTIONS = [
  { view: "address", title: "What could one stolen key take from you?", text: "From an ordinary Stellar account: everything, in one transaction. Enter any address and read the answer from the ledger.", open: "Look up an address" },
  { view: "alarm", title: "And when somebody breaks the signatures?", text: "Two keys that nobody has stand as an alarm. The first valid signature under one of them stops every agent and pays whoever brought it.", open: "See the alarm, hold a drill" },
] as const;

/** Three claims of the page, each with the transaction that settles it. */
function checkLinks(state: ParsecState | null) {
  const proofs = state?.proofs ?? {};
  return [
    { key: "killSwitch", text: "One signature stopped two Parsec wallets and an account built on OpenZeppelin's contracts." },
    { key: "outsideSellers", text: "The agent bought from a shop run by another company, which settled through its own payment service, with the standard x402 client." },
    { key: "x402AgentPayment", text: "The same wallet paid an API, and refused both a payment over the limit and a payment to a stranger." },
  ].flatMap(({ key, text }) => (proofs[key] ? [{ key, text, url: proofs[key].explorerUrl }] : []));
}

export default function App() {
  const [mode, setMode] = useState<UiMode>(initialMode);
  const [appView, setAppView] = useState<AppView>(readView);
  const copy = COPY[mode];
  const [state, setState] = useState<ParsecState | null>(null);
  const [stateError, setStateError] = useState<string | null>(null);
  const [loadingState, setLoadingState] = useState(true);
  const [inTelegram] = useState(isTelegramMiniApp);
  const [statsPayload, setStatsPayload] = useState<StatsPayload | null>(null);
  const onLiveStats = useCallback((p: StatsPayload) => setStatsPayload(p), []);

  const refreshState = useCallback(async (opts: { fresh?: boolean } = {}) => {
    try {
      // `fresh` bypasses the API's 15-second state cache (manual refresh).
      const res = await fetch(opts.fresh ? "/api/state?fresh=1" : "/api/state");
      if (!res.ok) {
        throw new Error(`State endpoint returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as ParsecState;
      setState(data);
      // The first visitor after a quiet hour sees the last known state at once, and the new one a moment later.
      if (res.headers?.get("X-Parsec-Cache") === "STALE") setTimeout(() => void refreshState(), 5_000);
      setStateError(null);
    } catch (err) {
      setStateError(err instanceof Error ? err.message : "Unable to load Testnet telemetry");
    } finally {
      setLoadingState(false);
    }
  }, []);

  const orders = useFleetOrder(state, refreshState);

  // Signing and the stop card arrive while the visitor reads, so they also work when a
  // new version went live in between. A file that fails here is asked for again on that click.
  useEffect(() => {
    const t = setTimeout(() => void Promise.allSettled([import("./signPayment.js"), import("./components/StopCard.js")]), 3_000);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    void refreshState();
  }, [refreshState]);

  // Telegram Mini App bridge: before first paint so `data-tg` styles apply without a flash.
  useLayoutEffect(() => {
    initTelegramMiniApp();
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(MODE_STORAGE_KEY, mode);
    } catch {
      // Storage can be blocked; the URL parameter still carries the mode.
    }
    writeUrl({ mode }, false);
  }, [mode]);

  useEffect(() => {
    const onPop = () => setAppView(readView());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const openView = (view: AppView["view"], snapshot: string | null = null, address: string | null = null) => {
    writeUrl({ view: view === "main" ? null : view, snapshot, ...(view === "tools" ? {} : { tab: null }), address, agent: null }, true);
    setAppView({ view, snapshot });
    window.scrollTo({ top: 0 });
  };

  return (
    <div className="parsec-shell min-h-screen bg-[#090C12] text-[#F4F1EA]">
      <SiteHeader mode={mode} onMode={setMode} view={appView.view} onOpen={openView} inTelegram={inTelegram} />

      <Suspense fallback={<main className="mx-auto min-h-[60vh] max-w-7xl px-4 py-10 text-sm text-slate-400 sm:px-6">Loading...</main>}>
      {appView.view === "stats" ? (
        <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6">
          <StatsView
            mode={mode}
            snapshotSha={appView.snapshot}
            onBack={() => openView("main")}
            onClearSnapshot={() => openView("stats")}
            onLivePayload={onLiveStats}
          />
        </main>
      ) : appView.view === "check" ? (
        <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6">
          <LedgerCheck state={state} stateError={stateError} onBack={() => openView("main")} />
        </main>
      ) : appView.view === "address" ? (
        <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6">
          <AddressCheck state={state} onBack={() => openView("main")} onProtect={(id) => openView("protect", null, id)} />
        </main>
      ) : appView.view === "protect" ? (
        <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6">
          <ProtectAccount state={state} onBack={() => openView("main")} />
        </main>
      ) : appView.view === "alarm" ? (
        <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6">
          <SignatureAlarm mode={mode} onBack={() => openView("main")} />
        </main>
      ) : appView.view === "card" ? (
        <main className="mx-auto max-w-3xl px-4 py-6 sm:px-6">
          <CardForYourContract />
        </main>
      ) : appView.view === "main" ? (
      <main className="mx-auto max-w-7xl space-y-4 px-4 py-5 sm:px-6">
        <Hero mode={mode} title={copy.heroTitle} subtitle={copy.heroSubtitle} />
        <OwnAgents mode={mode} />
        <FleetRun
          mode={mode}
          frozen={orders.lockdownActive}
          freezing={orders.busy}
          freezeError={orders.error}
          onFreeze={() => void orders.stop()}
          onUnfreeze={() => void orders.restore()}
        />
        <ul className="grid gap-x-10 gap-y-3 px-1 py-4 text-sm text-slate-300 sm:grid-cols-3" data-testid="hero-points">
          {copy.heroPoints.map(([title, text]) => (
            <li key={title}>
              <strong className="font-semibold text-[#F4F1EA]">{title}</strong> {text}
            </li>
          ))}
        </ul>
        <ErrorNote message={stateError} />

        <LockdownBanner
          lockdownActive={orders.lockdownActive}
          autoRestoreAt={orders.autoRestoreAt}
          busy={orders.busy}
          error={orders.error}
          plain={mode === "plain"}
          onRestore={() => void orders.restore()}
        />

        <p className="px-1 text-sm text-slate-300">
          Your agent already has an account?{" "}
          <button type="button" className="font-medium text-[#F59E0B] underline" onClick={() => openView("protect")} data-testid="open-protect-view">
            Keep it, and add the limits to it
          </button>
        </p>
        {!inTelegram && <TerminalLine />}

        <div className="grid gap-4 md:grid-cols-2">
          {QUESTIONS.map(({ view, title, text, open }) => (
            <section key={view} className="flex flex-col items-start rounded-2xl border border-slate-800 bg-[#0D111A] p-5 sm:p-6">
              <h2 className="text-lg font-semibold sm:text-xl">{title}</h2>
              <p className="mb-4 mt-2 text-sm leading-relaxed text-slate-300">{text}</p>
              <button type="button" onClick={() => openView(view)} data-testid={`open-${view}`} className="mt-auto rounded-xl border border-slate-600 px-4 py-2.5 text-sm font-semibold text-slate-100 hover:border-slate-400">
                {open}
              </button>
            </section>
          ))}
        </div>

        <section className="rounded-2xl border border-slate-800 bg-[#0D111A] p-5 sm:p-6" data-testid="checkable">
          <h2 className="text-lg font-semibold sm:text-xl">{copy.checkTitle}</h2>
          <ul className="mt-4 grid gap-x-8 gap-y-4 text-sm text-slate-300 md:grid-cols-3">
            {checkLinks(state).map(({ key, text, url }) => (
              <li key={key} className="min-w-0">
                {text}{" "}
                <a className="whitespace-nowrap text-[#F59E0B] underline" href={url} target="_blank" rel="noreferrer">
                  See the transaction
                </a>
              </li>
            ))}
          </ul>
          <div className="mt-5 flex flex-wrap gap-3">
          <button
            type="button"
            onClick={() => openView("check")}
            data-testid="open-check"
            className="rounded-xl bg-[#F59E0B] px-4 py-2.5 text-sm font-semibold text-[#090C12] hover:bg-[#F59E0B]/90"
          >
            {copy.openCheck}
          </button>
          <button
            type="button"
            onClick={() => openView("tools")}
            data-testid="open-tools"
            className="rounded-xl border border-slate-600 px-4 py-2.5 text-sm font-semibold text-slate-100 hover:border-slate-400"
          >
            {copy.openTools}
          </button>
          </div>
        </section>
      </main>
      ) : (
        <ToolsView state={state} loading={loadingState} mode={mode} orders={orders} refresh={refreshState} onBack={() => openView("main")} />
      )}
      </Suspense>
      <SiteFooter
        state={state}
        stats={statsPayload}
        loading={loadingState}
        stateError={stateError}
        view={appView.view}
        onOpen={openView}
        onRefresh={() => void refreshState({ fresh: true })}
        inTelegram={inTelegram}
      />
    </div>
  );
}
