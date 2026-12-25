import { useEffect, useRef, useState } from "react";
import { contractUrl, shortHash } from "../format.js";
import type { ParsecState, StatsPayload } from "../types.js";
import type { AppView } from "../view.js";

const TELEGRAM_BOT_URL = "https://t.me/parsec_treasury_bot";

interface Telemetry {
  ledger: number | null;
  xlm: number | null;
  xlmTitle?: string;
  usdc: number | null;
  usdcHealthy: boolean | null;
  usdcTitle?: string;
}

function telemetryFromState(s: ParsecState | null): Telemetry | null {
  if (!s) return null;
  return {
    ledger: s.latestLedger,
    xlm: s.priceGuard?.priceUsd ?? null,
    xlmTitle: s.priceGuard ? `XLM/USD: ${s.priceGuard.sourcesUsed} source(s), ${s.priceGuard.spreadBps} bps spread` : undefined,
    usdc: s.usdcPriceGuard?.priceUsd ?? null,
    usdcHealthy: s.usdcPriceGuard ? s.usdcPriceGuard.depegHealthy : null,
    usdcTitle: s.usdcPriceGuard
      ? `USDC/USD: ${s.usdcPriceGuard.sourcesUsed} source(s), ${s.usdcPriceGuard.spreadBps} bps spread, depeg band $0.98 to $1.02`
      : undefined,
  };
}

function telemetryFromStats(p: StatsPayload | null): Telemetry | null {
  if (!p) return null;
  const xlm = p.prices.XLM;
  const usdc = p.prices.USDC;
  return {
    ledger: p.latestLedger,
    xlm: xlm?.priceUsd ?? null,
    xlmTitle: xlm ? `XLM/USD: ${xlm.sourcesUsed} source(s), ${xlm.spreadBps} bps spread (/api/stats)` : undefined,
    usdc: usdc?.priceUsd ?? null,
    usdcHealthy: usdc ? usdc.depegHealthy !== false : null,
    usdcTitle: usdc ? `USDC/USD: ${usdc.sourcesUsed} source(s), ${usdc.spreadBps} bps spread (/api/stats)` : undefined,
  };
}

/** One fixed-height line: a neutral skeleton until live data arrives, so the footer never jumps. */
function HeaderTelemetry({ data, loading, failed }: { data: Telemetry | null; loading: boolean; failed: boolean }) {
  if (!data) {
    return (
      <p className="flex h-4 items-center gap-2 whitespace-nowrap text-xs text-slate-400" data-testid="header-telemetry" aria-live="polite">
        {loading || !failed ? (
          <>
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-slate-400" />
            Loading live Testnet state...
          </>
        ) : (
          "Live Testnet state unavailable"
        )}
      </p>
    );
  }
  // Below sm the line may wrap, but only between whole segments; from sm up it stays one fixed-height line.
  return (
    <p className="min-h-4 text-xs leading-4 text-slate-400 sm:h-4 sm:whitespace-nowrap" data-testid="header-telemetry">
      <span className="whitespace-nowrap">
        Ledger{" "}
        <span className="mono-tabular text-slate-200" data-testid="header-ledger">
          {data.ledger === null ? "-" : data.ledger}
        </span>{" "}
        ·
      </span>{" "}
      <span className="whitespace-nowrap">
        Reflector XLM{" "}
        <span className="mono-tabular text-[#F59E0B]" title={data.xlmTitle} data-testid="header-xlm">
          {data.xlm === null ? "-" : `$${data.xlm.toFixed(4)}`}
        </span>{" "}
        ·
      </span>{" "}
      <span className="whitespace-nowrap">
        USDC{" "}
        <span
          className={`mono-tabular ${data.usdcHealthy === false ? "text-[#EF4444]" : "text-[#10B981]"}`}
          title={data.usdcTitle}
          data-testid="header-usdc"
        >
          {data.usdc === null ? "-" : `$${data.usdc.toFixed(4)}`}
        </span>
        {data.usdcHealthy !== null && (
          <span className="text-slate-400">{data.usdcHealthy ? " (depeg-guarded)" : " (DEPEG ALERT)"}</span>
        )}
      </span>
    </p>
  );
}

/** Secondary explorer links live in a popover that opens above the footer. */
function ContractsMenu({ state, onRefresh }: { state: ParsecState | null; onRefresh: () => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const links: Array<[string, string | undefined]> = state
    ? [
        ["Fleet Manager", state.contracts.fleetManagerId],
        ["Price Guard", state.contracts.priceGuardId],
        ["MPP Channel", state.contracts.channelId],
        ...state.contracts.treasuryVaults.map(
          (id, i) => [state.vaults[i]?.name ?? ["Vault Alpha", "Vault Beta", "Vault Gamma"][i] ?? `Vault ${i + 1}`, id] as [string, string]
        ),
      ]
    : [];

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="contracts-menu"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-slate-700 bg-[#111622] px-2.5 py-1.5 text-slate-200 hover:border-[#F59E0B]/60"
      >
        Contracts
        <svg viewBox="0 0 12 12" className={`h-2.5 w-2.5 transition ${open ? "rotate-180" : ""}`} aria-hidden="true">
          <path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      </button>
      {open && (
        <div
          role="menu"
          className="absolute bottom-full left-0 z-30 mb-2 w-72 max-w-[calc(100vw-2rem)] space-y-1 rounded-lg border border-slate-700 bg-[#0D111A] p-2 shadow-xl shadow-black/40"
        >
          <div className="px-2 pb-1 pt-0.5 text-[10px] font-medium uppercase tracking-[0.16em] text-slate-400">
            Stellar Expert (Testnet)
          </div>
          {links.length === 0 ? (
            <div className="px-2 py-1.5 text-slate-400">Loading live Testnet state...</div>
          ) : (
            links
              .filter(([, id]) => Boolean(id))
              .map(([label, id]) => (
                <a
                  key={`${label}-${id}`}
                  role="menuitem"
                  href={contractUrl(id as string)}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center justify-between gap-3 rounded-md px-2 py-1.5 text-slate-200 hover:bg-[#111622]"
                >
                  <span>{label}</span>
                  <span className="mono-tabular text-[11px] text-[#F59E0B]">{shortHash(id, 5, 4)}</span>
                </a>
              ))
          )}
          <div className="border-t border-slate-800 pt-1">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onRefresh();
                setOpen(false);
              }}
              className="w-full rounded-md px-2 py-1.5 text-left text-slate-300 hover:bg-[#111622]"
            >
              Refresh live state
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function SiteFooter({ state, stats, loading, stateError, view, onOpen, onRefresh, inTelegram }: {
  state: ParsecState | null;
  stats: StatsPayload | null;
  loading: boolean;
  stateError: string | null;
  view: AppView["view"];
  onOpen: (view: AppView["view"]) => void;
  onRefresh: () => void;
  inTelegram: boolean;
}) {
  const fromState = telemetryFromState(state);
  const fromStats = telemetryFromStats(stats);
  // On the stats view the freshest numbers come from /api/stats; elsewhere /api/state wins and stats is the fallback.
  const headerTelemetry = view === "stats" ? (fromStats ?? fromState) : (fromState ?? fromStats);
  return (
  <footer className="border-t border-slate-800/80 bg-[#0D111A]" data-testid="app-footer">
    <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-4 text-xs sm:px-6">
      <HeaderTelemetry data={headerTelemetry} loading={loading} failed={Boolean(stateError)} />
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => {
            onOpen(view === "stats" ? "main" : "stats");
            window.scrollTo(0, 0);
          }}
          className="whitespace-nowrap rounded-md border border-slate-700 bg-[#111622] px-2.5 py-1.5 text-slate-200 hover:border-[#F59E0B]/60 sm:hidden"
        >
          {view === "stats" ? "Back to the agents" : "Live Stats"}
        </button>
        {view !== "card" && (
          <button
            type="button"
            onClick={() => {
              onOpen("card");
              window.scrollTo(0, 0);
            }}
            className="whitespace-nowrap rounded-md border border-slate-700 bg-[#111622] px-2.5 py-1.5 text-slate-200 hover:border-[#F59E0B]/60"
          >
            Stop card for your contract
          </button>
        )}
        <ContractsMenu state={state} onRefresh={() => onRefresh()} />
        {/* Inside the Telegram Mini App the user is already in the bot, so the external link is hidden. */}
        {!inTelegram && (
          <a
            href={TELEGRAM_BOT_URL}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="telegram-bot-link"
            aria-label="Telegram Bot @parsec_treasury_bot (opens in a new tab)"
            title="@parsec_treasury_bot: read-only live checks (/fleet, /check, /stats, /proofs)"
            className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-slate-700 bg-[#111622] px-2.5 py-1.5 text-slate-200 hover:border-[#F59E0B]/60"
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-current">
              <path d="M21.9 4.3 18.7 19.4c-.2 1-.9 1.3-1.7.8l-4.8-3.6-2.3 2.2c-.3.3-.5.5-1 .5l.3-4.9 8.9-8c.4-.3-.1-.5-.6-.2L6.5 13.1l-4.7-1.5c-1-.3-1-1 .2-1.5L20.5 3c.9-.3 1.6.2 1.4 1.3Z" />
            </svg>
            Telegram Bot
          </a>
        )}
        {/* In Telegram the offline recovery download stays in tab 4 (vault). */}
        {!inTelegram && (
          <a
            href="/api/recovery-html"
            className="whitespace-nowrap rounded-md border border-slate-700 bg-[#111622] px-2.5 py-1.5 text-slate-200 hover:border-[#F59E0B]/60"
          >
            Offline Recovery File
          </a>
        )}
      </div>
    </div>
  </footer>
  );
}
