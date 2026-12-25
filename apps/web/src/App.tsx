import { type ReactNode, Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { hash as sha256 } from "@stellar/stellar-sdk";
import {
  PARSEC_MLDSA_CONTEXT,
  buildPqActionMessage,
  buildPqWithdrawPayloadHash,
  bytesToHex,
  ed25519PublicKeyFromSeed,
  encodeSubAccountAddress,
  generateEphemeralEd25519Seed,
  hexToBytes,
  isValidMuxedContract,
  pqKeyCommitment,
  signVoucherBatch,
} from "@parsec/sdk/browser";
import { Hero } from "./components/Hero.js";
import { OwnAgents } from "./components/OwnAgents.js";
import { COPY, MISSION_TABS, MODE_STORAGE_KEY, type MissionTab, type UiMode, initialMode } from "./copy.js";
import { FleetRun } from "./components/FleetRun.js";
import { LockdownBanner } from "./components/LockdownBanner.js";
import { contractUrl, formatInt, formatXlm, shortHash } from "./format.js";
import { initTelegramMiniApp, isTelegramMiniApp } from "./telegramWebApp.js";
import type { BucketSnapshot, ParsecState, RedteamResult, SettleResult, StatsPayload } from "./types.js";

// Everything behind "All tools" and "Live Stats" loads when a visitor opens it.
const tools = () => import("./components/tools.js");
const DeployOwnVault = lazy(async () => ({ default: (await tools()).DeployOwnVault }));
const CardForYourContract = lazy(async () => ({ default: (await tools()).CardForYourContract }));
const X402Arena = lazy(async () => ({ default: (await tools()).X402Arena }));
const AgentQuickConnect = lazy(async () => ({ default: (await tools()).AgentQuickConnect }));
const CpuCostComparison = lazy(async () => ({ default: (await tools()).CpuCostComparison }));
const FleetCalculator = lazy(async () => ({ default: (await tools()).FleetCalculator }));
const StatsView = lazy(async () => ({ default: (await tools()).StatsView }));
const FleetTopology = lazy(async () => ({ default: (await tools()).FleetTopology }));
const LedgerCheck = lazy(async () => ({ default: (await tools()).LedgerCheck }));
const LiveSelfTest = lazy(async () => ({ default: (await tools()).LiveSelfTest }));
const MuxedAddressStudio = lazy(async () => ({ default: (await tools()).MuxedAddressStudio }));
const PolicyBuilder = lazy(async () => ({ default: (await tools()).PolicyBuilder }));
const PolicySimulator = lazy(async () => ({ default: (await tools()).PolicySimulator }));
const PqBenchmark = lazy(async () => ({ default: (await tools()).PqBenchmark }));
const ProofLedger = lazy(async () => ({ default: (await tools()).ProofLedger }));
const WebhookInspector = lazy(async () => ({ default: (await tools()).WebhookInspector }));
const WaterfallBar = lazy(async () => ({ default: (await tools()).WaterfallBar }));

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
const ED25519_BASELINE_FALLBACK = 820_000;
const TELEGRAM_BOT_URL = "https://t.me/parsec_treasury_bot";
const STREAM_TOKENS = 40;

/** `POST /api/mpp/session`: the registered ephemeral session and what its vouchers must match. */
interface MppSessionInfo {
  networkPassphrase: string;
  channelContract: string;
  channelId: string;
  startSeq: number;
  startStroops: string;
  rateStroopsPerToken: string;
  maxTokens: number;
  sessionId: string;
  serverCountersign: boolean;
}

/**
 * Ephemeral Ed25519 voucher key for this browser session: generated from the platform CSPRNG on
 * first use and kept only in memory. No voucher seed is shipped in this bundle; the API only ever
 * sees the public key (`POST /api/mpp/session`).
 */
let browserSessionSeed: Uint8Array | null = null;
function sessionVoucherSeed(): Uint8Array {
  browserSessionSeed ??= generateEphemeralEd25519Seed();
  return browserSessionSeed;
}

/** [attack id, label, expected verdict (technical), expected verdict (plain)] */
const ATTACKS: Array<[string, string, string, string]> = [
  [
    "over_usd_cap",
    "Rogue Agent: 10,000 XLM spend",
    "Expected TreasuryError::PerTxCapExceeded (#13)",
    "Blocked on-chain: over per-payment limit (#13)",
  ],
  [
    "unlisted_recipient",
    "Prompt Injection: unlisted recipient",
    "Expected TreasuryError::RecipientNotAllowlisted (#10)",
    "Blocked on-chain: recipient not on the allowlist (#10)",
  ],
  [
    "stale_oracle",
    "Oracle Attack: stale / missing feed",
    "Expected GuardError::InsufficientQuorum (#4)",
    "Blocked on-chain: price feed stale or missing (#4)",
  ],
  [
    "locked_vault_agent",
    "Post-Lockdown: agent spend",
    "Expected LockdownError::FleetEmergencyLockdown (#100)",
    "Blocked on-chain: wallets are frozen (#100)",
  ],
];

function Panel({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="space-y-4 rounded-xl border border-slate-800 bg-[#111622] p-5">
      <div className="flex items-start justify-between gap-3">
        <h2 className="text-sm font-semibold tracking-wide text-[#F4F1EA]">{title}</h2>
        {aside}
      </div>
      {children}
    </div>
  );
}

function ErrorNote({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div className="rounded-lg border border-[#EF4444]/40 bg-[#EF4444]/10 p-3 text-xs text-[#EF4444]">
      {message}
    </div>
  );
}

function TxLink({ label, hash, url }: { label: string; hash: string; url: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
      <span className="text-slate-400">{label}</span>
      <a href={url} target="_blank" rel="noreferrer" className="mono-tabular text-[#F59E0B] underline">
        {shortHash(hash, 12, 10)}
      </a>
    </div>
  );
}

/** Three claims of the page, each with the transaction that settles it. */
function checkLinks(state: ParsecState | null) {
  const proofs = state?.proofs ?? {};
  return [
    { key: "killSwitch", text: "One signature stopped two Parsec wallets and an account built on OpenZeppelin's contracts." },
    { key: "outsideSellers", text: "The agent bought from a shop run by another company, which settled through its own payment service, with the standard x402 client." },
    { key: "x402AgentPayment", text: "The same wallet paid an API, and refused both a payment over the limit and a payment to a stranger." },
  ].flatMap(({ key, text }) => (proofs[key] ? [{ key, text, url: proofs[key].explorerUrl }] : []));
}

type AppView = { view: "main" | "stats" | "tools" | "check" | "card"; snapshot: string | null };

/** Public `?tab=` deep-link names (used by the Telegram bot's Mini App buttons) and the tab each opens. */
const DEEP_LINK_TABS: Record<string, MissionTab | "proofs"> = {
  mpp: "stream",
  stream: "stream",
  redteam: "redteam",
  qday: "qday",
  lockdown: "qday",
  firewall: "redteam",
  x402: "redteam",
  deploy: "deploy",
  vault: "stream",
  muxed: "stream",
  recovery: "stream",
  proofs: "proofs",
};
const TAB_DEEP_LINK: Record<MissionTab, string> = { redteam: "redteam", qday: "qday", deploy: "deploy", stream: "mpp" };

/** Initial `?tab=` deep link: a lifecycle tab, or `proofs` to scroll to the Proof Ledger. */
function readDeepLinkTab(): MissionTab | "proofs" | null {
  const tab = (new URLSearchParams(window.location.search).get("tab") ?? "").toLowerCase();
  return DEEP_LINK_TABS[tab] ?? null;
}

function readView(): AppView {
  const params = new URLSearchParams(window.location.search);
  const stats = params.get("view") === "stats" || window.location.pathname.replace(/\/+$/, "") === "/stats";
  const snap = params.get("snapshot");
  const tools = params.get("view") === "tools" || readDeepLinkTab() !== null;
  const page = params.get("view");
  return { view: stats ? "stats" : page === "check" || page === "card" ? page : tools ? "tools" : "main", snapshot: stats && snap && /^[0-9a-f]{64}$/i.test(snap) ? snap.toLowerCase() : null };
}

function writeUrl(params: Record<string, string | null>, push: boolean) {
  const url = new URL(window.location.href);
  if (url.pathname.replace(/\/+$/, "") === "/stats") url.pathname = "/";
  for (const [k, v] of Object.entries(params)) {
    if (v === null) url.searchParams.delete(k);
    else url.searchParams.set(k, v);
  }
  const next = `${url.pathname}${url.search}${url.hash}`;
  if (push) window.history.pushState(null, "", next);
  else window.history.replaceState(null, "", next);
}

function ModeToggle({ mode, onChange }: { mode: UiMode; onChange: (m: UiMode) => void }) {
  return (
    <div role="radiogroup" aria-label="Display mode" className="flex shrink-0 rounded-md border border-slate-700 bg-[#090C12] p-0.5">
      {(["plain", "technical"] as const).map((m) => (
        <button
          key={m}
          type="button"
          role="radio"
          aria-checked={mode === m}
          data-testid={`mode-${m}`}
          onClick={() => onChange(m)}
          className={`whitespace-nowrap rounded px-2.5 py-1 text-xs font-medium ${
            mode === m ? "bg-[#F59E0B] text-[#090C12]" : "text-slate-300 hover:text-[#F4F1EA]"
          }`}
        >
          {m === "plain" ? "Plain" : "Technical"}
        </button>
      ))}
    </div>
  );
}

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

export default function App() {
  const [mode, setModeState] = useState<UiMode>(initialMode);
  const [appView, setAppView] = useState<AppView>(readView);
  const copy = COPY[mode];
  const [state, setState] = useState<ParsecState | null>(null);
  const [stateError, setStateError] = useState<string | null>(null);
  const [loadingState, setLoadingState] = useState(true);
  // `?tab=` deep link (Telegram Mini App buttons): read once on first render.
  const [deepLink] = useState(readDeepLinkTab);
  const [inTelegram] = useState(isTelegramMiniApp);
  const [activeTab, setActiveTabState] = useState<MissionTab>(() =>
    deepLink && deepLink !== "proofs" ? deepLink : "redteam"
  );
  const [fleetDrawerOpen, setFleetDrawerOpen] = useState(deepLink === "qday");
  const [statsPayload, setStatsPayload] = useState<StatsPayload | null>(null);
  const onLiveStats = useCallback((p: StatsPayload) => setStatsPayload(p), []);

  // MPP streaming
  const [prompt, setPrompt] = useState("What does Parsec protect an AI agent's wallet against?");
  const [streaming, setStreaming] = useState(false);
  const [streamText, setStreamText] = useState("");
  const [streamSource, setStreamSource] = useState<{ source: string; model: string | null } | null>(null);
  const [streamSeq, setStreamSeq] = useState(0);
  const [streamStartSeq, setStreamStartSeq] = useState<number | null>(null);
  const [cursorSource, setCursorSource] = useState<string | null>(null);
  const [cumulativeStroops, setCumulativeStroops] = useState("0");
  const [usdCost, setUsdCost] = useState<string | null>(null);
  const [meteringPrice, setMeteringPrice] = useState<number | null>(null);
  const [voucherSigHex, setVoucherSigHex] = useState("");
  const [settling, setSettling] = useState(false);
  const [settleResult, setSettleResult] = useState<SettleResult | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  /** Who signed the vouchers of the last stream: this browser (client) or the legacy server path. */
  const [voucherSigner, setVoucherSigner] = useState<"client" | "server" | null>(null);
  /** `POST /api/mpp/session` id of this browser's ephemeral voucher key (sent again on settle). */
  const [mppSessionId, setMppSessionId] = useState<string | null>(null);

  // Red-team arena
  const [redteamBusy, setRedteamBusy] = useState<string | null>(null);
  const [redteamResult, setRedteamResult] = useState<RedteamResult | null>(null);
  const [redteamError, setRedteamError] = useState<string | null>(null);
  const [policyBuilderOpen, setPolicyBuilderOpen] = useState(false);
  const [webhookInspectorOpen, setWebhookInspectorOpen] = useState(false);

  // Q-Day fleet lockdown. The shared demo fleet's guardian key stays on the API server
  // (PARSEC_FLEET_GUARDIAN_SEED_HEX); this bundle never contains it.
  const [qdayBusy, setQdayBusy] = useState(false);
  const [qdayMetrics, setQdayMetrics] = useState<{
    action: "lockdown" | "restore";
    signedBy: string;
    txHash: string;
    explorerUrl: string;
    cpuInstructions: number;
    ed25519BaselineCpu: number;
    fleetVaultsLocked: number;
  } | null>(null);
  const [qdayError, setQdayError] = useState<string | null>(null);
  /** Result of the local ephemeral-key ML-DSA-65 signing test (nothing is sent). */
  const [pqTest, setPqTest] = useState<{
    signingMs: number;
    verifyMs: number;
    sigBytes: number;
    pkBytes: number;
    verified: boolean;
    tamperRejected: boolean;
    paramSet: number;
    pkHashHex: string;
    actionTag: string;
  } | null>(null);
  const [pqTestBusy, setPqTestBusy] = useState(false);
  const [pqTestError, setPqTestError] = useState<string | null>(null);
  /** ISO time of the scheduled demo auto-restore (lockdown signed with the server guardian key). */
  const [autoRestoreAt, setAutoRestoreAt] = useState<string | null>(null);

  // W... studio and offline recovery
  const [studioContract, setStudioContract] = useState("");
  const [studioId, setStudioId] = useState("4021");
  const [depositStroops, setDepositStroops] = useState("10000000");
  const [depositBusy, setDepositBusy] = useState(false);
  const [depositResult, setDepositResult] = useState<{
    txHash: string;
    explorerUrl: string;
    subAccountW: string;
    buckets: BucketSnapshot;
  } | null>(null);
  const [depositError, setDepositError] = useState<string | null>(null);
  const [parity, setParity] = useState<{ localHex: string; onChainHex: string; match: boolean } | null>(null);
  const [parityError, setParityError] = useState<string | null>(null);

  const refreshState = useCallback(async (opts: { fresh?: boolean } = {}) => {
    try {
      // `fresh` bypasses the API's 15-second state cache (manual refresh).
      const res = await fetch(opts.fresh ? "/api/state?fresh=1" : "/api/state");
      if (!res.ok) {
        throw new Error(`State endpoint returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as ParsecState;
      setState(data);
      setStateError(null);
      setStudioContract((prev) => prev || data.contracts.treasuryVaults[0] || "");
    } catch (err) {
      setStateError(err instanceof Error ? err.message : "Unable to load Testnet telemetry");
    } finally {
      setLoadingState(false);
    }
  }, []);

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

  const setActiveTab = (tab: MissionTab) => {
    setActiveTabState(tab);
    writeUrl({ tab: TAB_DEEP_LINK[tab] }, false);
  };

  // Deep links land on their section once the first live state has rendered (stable layout).
  const deepLinkScrolled = useRef(false);
  useEffect(() => {
    if (deepLinkScrolled.current || !deepLink || loadingState || appView.view !== "tools") return;
    deepLinkScrolled.current = true;
    const target = document.getElementById(deepLink === "proofs" ? "proof-ledger" : "mission-tabs");
    target?.scrollIntoView({ block: "start" });
  }, [deepLink, loadingState, appView.view]);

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

  const openView = (view: AppView["view"], snapshot: string | null = null) => {
    writeUrl({ view: view === "main" ? null : view, snapshot, ...(view === "tools" ? {} : { tab: null }) }, true);
    setAppView({ view, snapshot });
    window.scrollTo({ top: 0 });
  };

  const generatedW = useMemo(() => {
    if (!studioContract || !studioId) return "";
    try {
      return encodeSubAccountAddress(studioContract, studioId);
    } catch {
      return "Invalid contract ID or 64-bit unsigned integer";
    }
  }, [studioContract, studioId]);

  const lockdownActive = Boolean(state?.fleet?.lockdownActive);

  // When the page opens on a locked fleet, show the pending demo auto-restore time (if any).
  useEffect(() => {
    if (!lockdownActive) {
      setAutoRestoreAt(null);
      return;
    }
    let cancelled = false;
    fetch("/api/demo/qday-auto-restore")
      .then((r) => (r.ok ? r.json() : null))
      .then((s: { restoreAt?: string | null } | null) => {
        if (!cancelled && s?.restoreAt) setAutoRestoreAt(s.restoreAt);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [lockdownActive]);
  const vaultAlpha = state?.vaults[0] ?? null;
  const channelRecipientW =
    state?.channel?.recipientAddress && state.channel.recipientMuxedId
      ? encodeSubAccountAddress(state.channel.recipientAddress, state.channel.recipientMuxedId)
      : (state?.sampleMuxedAddress ?? "");
  const xlmPrice = meteringPrice ?? state?.priceGuard?.priceUsd ?? null;

  const applyStreamSession = (payload: { startSeq: number; cursorSource: string; xlmPriceUsd: number | null }) => {
    setStreamStartSeq(payload.startSeq);
    setCursorSource(payload.cursorSource);
    setMeteringPrice(payload.xlmPriceUsd);
  };

  const applyStreamTick = (payload: {
    token: string;
    seq: number;
    cumulativeStroops: string;
    usdCost: string | null;
    xlmPriceUsd: number | null;
    voucherSigHex: string;
  }) => {
    setStreamText((prev) => prev + payload.token);
    setStreamSeq(payload.seq);
    setCumulativeStroops(payload.cumulativeStroops);
    setUsdCost(payload.usdCost);
    setMeteringPrice(payload.xlmPriceUsd);
    setVoucherSigHex(payload.voucherSigHex);
  };

  /** Legacy server-signed stream, used only when no session key can be registered. */
  const startServerSignedStream = () => {
    const url = `/api/mpp/stream?prompt=${encodeURIComponent(prompt)}&maxTokens=${STREAM_TOKENS}`;
    const es = new EventSource(url);
    es.addEventListener("session", (ev) => applyStreamSession(JSON.parse((ev as MessageEvent).data)));
    es.onmessage = (ev) => applyStreamTick(JSON.parse(ev.data));
    es.addEventListener("done", (ev) => {
      setStreamSource(JSON.parse((ev as MessageEvent).data));
      es.close();
      setStreaming(false);
    });
    es.onerror = () => {
      es.close();
      setStreaming(false);
      setStreamError("SSE stream interrupted before completion.");
    };
  };

  /**
   * Client-signed stream: this browser signs one Ed25519 voucher per token with its own
   * ephemeral session key, and the server verifies each signature against the registered public
   * key before it releases the matching token. Settlement is countersigned by the channel key.
   */
  const startClientSignedStream = async (session: MppSessionInfo) => {
    const vouchers = signVoucherBatch({
      networkPassphrase: session.networkPassphrase,
      contractId: session.channelContract,
      channelId: session.channelId,
      rateStroopsPerToken: session.rateStroopsPerToken,
      startSeq: session.startSeq,
      startStroops: session.startStroops,
      count: Math.min(STREAM_TOKENS, session.maxTokens),
      ed25519Seed32: sessionVoucherSeed(),
    });
    const res = await fetch("/api/mpp/stream", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({
        prompt,
        channelId: session.channelId,
        startSeq: session.startSeq,
        startStroops: session.startStroops,
        sessionId: session.sessionId,
        vouchers,
      }),
    });
    if (!res.ok || !res.body) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error || `Stream request failed (HTTP ${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let split = buffer.indexOf("\n\n");
      while (split !== -1) {
        const block = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        split = buffer.indexOf("\n\n");
        let event = "message";
        const data: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
        if (data.length === 0) continue;
        const payload = JSON.parse(data.join("\n"));
        if (event === "session") applyStreamSession(payload);
        else if (event === "done") setStreamSource(payload);
        else if (event === "rejected") {
          setStreamError(`Server rejected voucher seq ${payload.seq} (${payload.reason}); no token released.`);
        } else if (event === "message") applyStreamTick(payload);
      }
    }
  };

  const startStream = async () => {
    setStreamError(null);
    setSettleResult(null);
    setStreamText("");
    setStreamSource(null);
    setUsdCost(null);
    setStreaming(true);
    try {
      const sessionRes = await fetch("/api/mpp/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionPkHex: bytesToHex(ed25519PublicKeyFromSeed(sessionVoucherSeed())) }),
      });
      const session = sessionRes.status === 201 ? ((await sessionRes.json()) as MppSessionInfo) : null;
      if (session?.sessionId) {
        setMppSessionId(session.sessionId);
        setVoucherSigner("client");
        await startClientSignedStream(session);
        setStreaming(false);
        return;
      }
      setVoucherSigner("server");
      startServerSignedStream();
    } catch (err) {
      setStreaming(false);
      setStreamError(err instanceof Error ? err.message : "Stream failed");
    }
  };

  const settleOnChain = async () => {
    if (!voucherSigHex || streamSeq === 0) return;
    setSettling(true);
    setStreamError(null);
    try {
      const res = await fetch("/api/mpp/settle", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          channelId: state?.activeChannelId || "1",
          cumulativeStroops,
          seq: streamSeq,
          signatureHex: voucherSigHex,
          ...(voucherSigner === "client" && mppSessionId ? { sessionId: mppSessionId } : {}),
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.error || "Settlement failed");
      }
      setMppSessionId(null);
      setSettleResult(body as SettleResult);
      setVoucherSigHex("");
      await refreshState();
    } catch (err) {
      setStreamError(err instanceof Error ? err.message : "Settlement failed");
    } finally {
      setSettling(false);
    }
  };

  const triggerRedteam = async (attack: string) => {
    setRedteamBusy(attack);
    setRedteamError(null);
    try {
      const res = await fetch("/api/demo/redteam", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ attack }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.error || "Red-team request failed");
      }
      setRedteamResult(body as RedteamResult);
    } catch (err) {
      setRedteamError(err instanceof Error ? err.message : "Red-team request failed");
    } finally {
      setRedteamBusy(null);
    }
  };

  /**
   * Shared demo lockdown / restore. The API signs `fleet_lock` / `fleet_rest` with its server-held
   * Testnet guardian key (and nothing else), so a public visitor can never sign
   * `pq_rotate_guardian`, `pq_withdraw` or `propose_fleet_upgrade` for the shared fleet.
   */
  const executeQdayAction = async (restore: boolean) => {
    if (!state?.contracts.fleetManagerId || !state.fleet) {
      setQdayError("Fleet Manager contract is not loaded yet.");
      return;
    }
    setQdayBusy(true);
    setQdayError(null);
    try {
      const res = await fetch(restore ? "/api/qday/restore" : "/api/qday/lockdown", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ useDemoGuardian: true }),
      });
      const body = await res.json();
      if (!restore && res.status === 409 && body.code === "FleetAlreadyLocked") {
        // Someone else already locked the shared fleet: show its pending restore, not an error.
        setAutoRestoreAt(typeof body.restoreAt === "string" ? body.restoreAt : null);
        await refreshState();
        return;
      }
      if (!restore && res.status === 429 && body.code === "LockdownCooldownActive") {
        throw new Error(
          `The shared fleet was restored moments ago; the demo lockdown is available again in ${body.retryAfterSecs ?? "a few"}s.`
        );
      }
      if (!res.ok) {
        throw new Error(body.error || "Q-Day transaction failed");
      }
      setQdayMetrics({
        action: restore ? "restore" : "lockdown",
        signedBy: body.signedBy === "server-guardian" ? "API server guardian (ML-DSA-65)" : "caller",
        txHash: body.txHash,
        explorerUrl: body.explorerUrl,
        cpuInstructions: body.cpuInstructions,
        ed25519BaselineCpu: body.ed25519BaselineCpu,
        fleetVaultsLocked: body.fleetVaultsLocked,
      });
      setAutoRestoreAt(restore ? null : typeof body.autoRestoreAt === "string" ? body.autoRestoreAt : null);
      await refreshState();
    } catch (err) {
      setQdayError(err instanceof Error ? err.message : "Q-Day action failed");
    } finally {
      setQdayBusy(false);
    }
  };

  /**
   * Local proof that ML-DSA-65 signing runs in this browser: a fresh random keypair signs the
   * exact Parsec `fleet_lock` message for the live fleet manager, verifies it, and checks that a
   * one-bit tamper is rejected. The ephemeral key is not the fleet guardian; nothing is sent.
   * The ML-DSA implementation is loaded on first use, so it stays out of the main bundle.
   */
  const runBrowserPqTest = async () => {
    setPqTestBusy(true);
    setPqTestError(null);
    try {
      const { ml_dsa65 } = await import("@noble/post-quantum/ml-dsa.js");
      const seed = new Uint8Array(32);
      crypto.getRandomValues(seed);
      const kp = ml_dsa65.keygen(seed);
      const actionTag = "fleet_lock";
      const msg = buildPqActionMessage({
        networkPassphrase: TESTNET_PASSPHRASE,
        contractId: state?.contracts.fleetManagerId || "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
        actionTag,
        nonce: BigInt(state?.fleet?.pqNonce || "0"),
        payloadHash: new Uint8Array(sha256(new TextEncoder().encode("FLEET_LOCKDOWN"))),
      });
      const opts = { context: PARSEC_MLDSA_CONTEXT };
      const s0 = performance.now();
      const signature = ml_dsa65.sign(msg, kp.secretKey, opts);
      const signingMs = Number((performance.now() - s0).toFixed(2));
      const t0 = performance.now();
      const verified = ml_dsa65.verify(signature, msg, kp.publicKey, opts);
      const verifyMs = Number((performance.now() - t0).toFixed(2));
      const tampered = msg.slice();
      tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0x01;
      const tamperRejected = !ml_dsa65.verify(signature, tampered, kp.publicKey, opts);
      const commitment = pqKeyCommitment("ml-dsa-65", kp.publicKey);
      setPqTest({
        signingMs,
        verifyMs,
        sigBytes: signature.length,
        pkBytes: kp.publicKey.length,
        verified,
        tamperRejected,
        paramSet: commitment.paramSet,
        pkHashHex: commitment.pkHashHex,
        actionTag,
      });
    } catch (err) {
      setPqTestError(err instanceof Error ? err.message : "ML-DSA-65 signing test failed");
    } finally {
      setPqTestBusy(false);
    }
  };  const executeMuxedDeposit = async () => {
    setDepositBusy(true);
    setDepositError(null);
    try {
      const res = await fetch("/api/demo/deposit-muxed", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ muxedId: studioId, amountStroops: depositStroops }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.error || "Deposit failed");
      }
      setDepositResult(body);
      await refreshState();
    } catch (err) {
      setDepositError(err instanceof Error ? err.message : "Deposit failed");
    } finally {
      setDepositBusy(false);
    }
  };

  const withdrawProof = state?.proofs?.pqWithdraw;
  const recoveryCliProof = state?.proofs?.pqWithdrawRecoveryCli;

  const verifyRecoveryParity = () => {
    setParityError(null);
    setParity(null);
    try {
      if (!withdrawProof?.withdrawParams || !withdrawProof.payloadHashHex) {
        throw new Error("No recorded pq_withdraw proof with payload parameters in deployments/testnet.json.");
      }
      const localHex = bytesToHex(buildPqWithdrawPayloadHash(withdrawProof.withdrawParams));
      setParity({
        localHex,
        onChainHex: withdrawProof.payloadHashHex,
        match: localHex === withdrawProof.payloadHashHex,
      });
    } catch (err) {
      setParityError(err instanceof Error ? err.message : "Parity check failed");
    }
  };

  const mldsaCpu = qdayMetrics?.cpuInstructions || state?.mldsaLockdownCpuInstructions || 0;
  const mldsaSource = qdayMetrics?.cpuInstructions
    ? `live ${qdayMetrics.action === "restore" ? "restore_fleet_normal" : "activate_fleet_lockdown"} simulation`
    : "recorded activate_fleet_lockdown deployment proof";
  const ed25519Baseline = state?.ed25519BaselineCpu ?? ED25519_BASELINE_FALLBACK;

  const plainMode = mode === "plain";
  const statePending = loadingState && !state;
  const stateTelemetry = telemetryFromState(state);
  const statsTelemetry = telemetryFromStats(statsPayload);
  // On ?view=stats the freshest numbers come from /api/stats; elsewhere /api/state wins and stats is the fallback.
  const headerTelemetry =
    appView.view === "stats" ? (statsTelemetry ?? stateTelemetry) : (stateTelemetry ?? statsTelemetry);

  return (
    <div className="parsec-shell min-h-screen bg-[#090C12] text-[#F4F1EA]">
      <header className="parsec-header border-b border-slate-800/80 bg-[#0D111A]" data-testid="app-header">
        <div
          className={`mx-auto flex max-w-7xl flex-wrap items-center justify-between px-4 sm:px-6 ${
            inTelegram ? "gap-2 py-2.5" : "gap-3 py-3.5"
          }`}
        >
          <div className="flex min-w-0 items-center gap-3">
            <img src="/favicon.svg" alt="" width={32} height={32} className="shrink-0" />
            <div className="min-w-0">
              <div className="flex items-center gap-2.5">
                <span className="text-lg font-semibold tracking-[0.12em] sm:tracking-[0.2em]">PARSEC</span>
                <span className="whitespace-nowrap rounded-full border border-slate-700 px-2 py-0.5 text-xs text-slate-300">Testnet</span>
              </div>
            </div>
          </div>
          <nav
            aria-label="Header"
            data-testid="header-nav"
            className="flex shrink-0 items-center gap-2 text-xs"
          >
            <ModeToggle mode={mode} onChange={setModeState} />
            <button
              type="button"
              data-testid="open-live-stats"
              aria-pressed={appView.view === "stats"}
              onClick={() => openView(appView.view === "stats" ? "main" : "stats")}
              className={`whitespace-nowrap rounded-md border px-2.5 py-1.5 font-medium max-sm:hidden ${
                appView.view === "stats"
                  ? "border-slate-500 bg-slate-800 text-[#F4F1EA]"
                  : "border-slate-700 text-slate-300 hover:text-[#F4F1EA]"
              }`}
            >
              Live Stats
            </button>
            <button
              type="button"
              aria-pressed={appView.view === "tools"}
              onClick={() => openView(appView.view === "tools" ? "main" : "tools")}
              className={`whitespace-nowrap rounded-md border px-2.5 py-1.5 font-medium max-sm:hidden ${
                appView.view === "tools"
                  ? "border-slate-500 bg-slate-800 text-[#F4F1EA]"
                  : "border-slate-700 text-slate-300 hover:text-[#F4F1EA]"
              }`}
            >
              All tools
            </button>
          </nav>
        </div>
      </header>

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
          frozen={lockdownActive}
          freezing={qdayBusy}
          freezeError={qdayError}
          onFreeze={() => void executeQdayAction(false)}
          onUnfreeze={() => void executeQdayAction(true)}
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
          lockdownActive={lockdownActive}
          autoRestoreAt={autoRestoreAt}
          busy={qdayBusy}
          error={qdayError}
          plain={plainMode}
          onRestore={() => void executeQdayAction(true)}
        />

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
      <main className="mx-auto max-w-7xl space-y-4 px-4 py-5 sm:px-6" data-testid="tools-view">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold sm:text-3xl">{copy.toolsTitle}</h1>
          <button type="button" onClick={() => openView("main")} className="text-sm font-medium text-[#F59E0B] underline">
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
                  lockdownActive
                    ? "border-[#EF4444]/50 bg-[#EF4444]/10 text-[#EF4444]"
                    : "border-[#10B981]/50 bg-[#10B981]/10 text-[#10B981]"
                }`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${lockdownActive ? "bg-[#EF4444]" : "bg-[#10B981]"}`} />
                {plainMode
                  ? lockdownActive
                    ? "ALL WALLETS FROZEN"
                    : "ALL WALLETS ACTIVE"
                  : lockdownActive
                    ? "QUANTUM LOCKDOWN"
                    : "FLEET NORMAL"}
              </span>
              {state && state.vaults.length > 0 ? (
                state.vaults.map((v) => {
                  const locked = v.isLockdownImage ?? lockdownActive;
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
            <FleetTopology state={state} mode={mode} loading={loadingState} />
            <section className="grid gap-4 md:grid-cols-3">
              {statePending ? (
                <div className="rounded-xl border border-slate-800 bg-[#111622] p-6 text-sm text-slate-400 md:col-span-3">
                  Loading live Testnet state...
                </div>
              ) : state && state.vaults.length > 0 ? (
                state.vaults.map((v) => {
                  const locked = v.isLockdownImage ?? lockdownActive;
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
        {activeTab === "stream" && (
          <section className="grid gap-6 lg:grid-cols-2">
            <Panel title={copy.panels.stream}>
              <label className="block text-xs text-slate-400">
                Prompt
                <input
                  type="text"
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-sm text-[#F4F1EA] focus:border-[#F59E0B] focus:outline-none"
                />
              </label>
              <div className="space-y-1.5 rounded-lg bg-[#090C12] p-3 text-xs">
                <div className="flex justify-between gap-3">
                  <span className="text-slate-400">Channel #{state?.activeChannelId ?? "1"} recipient (fixed on-chain)</span>
                  <span className="mono-tabular text-[#F59E0B]">{shortHash(channelRecipientW, 10, 8)}</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-slate-400">On-chain cursor</span>
                  <span className="mono-tabular text-slate-200">
                    last_seq {state?.channel?.lastSeq ?? "-"} · settled{" "}
                    {formatXlm(state?.channel?.settledStroops)} / {formatXlm(state?.channel?.depositStroops)} XLM
                  </span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-slate-400">Metering rate</span>
                  <span className="mono-tabular text-slate-200">
                    10,000 stroops/token · {xlmPrice !== null ? `$${xlmPrice.toFixed(4)} XLM/USD (Reflector)` : "price unavailable"}
                  </span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-slate-400">Voucher signer</span>
                  <span className="mono-tabular text-right text-slate-200">
                    {voucherSigner === "server" ? "server (legacy fallback)" : "your browser, server verifies"}
                  </span>
                </div>
              </div>
              <p className="text-[11px] leading-relaxed text-slate-400">
                Client-signed monotonic Ed25519 voucher batch (verified per token before release). Your browser
                generates a fresh Ed25519 session key, registers only its public key, and signs one voucher per token;
                the API checks each signature before it releases that token. On settle the API countersigns the last
                verified voucher with the private channel key. No voucher seed is published or bundled. A hosted language
                model writes the text; if it is unavailable, a fixed text is streamed and labelled as such.
              </p>
              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  disabled={streaming}
                  onClick={() => void startStream()}
                  className="rounded-lg bg-[#F59E0B] px-4 py-2 text-xs font-semibold text-[#090C12] hover:bg-[#F59E0B]/90 disabled:opacity-50"
                >
                  {streaming ? "Streaming..." : `Stream up to ${STREAM_TOKENS} Tokens (0 gas per token)`}
                </button>
                <button
                  type="button"
                  disabled={settling || streaming || !voucherSigHex}
                  onClick={() => void settleOnChain()}
                  className="rounded-lg border border-[#10B981]/60 bg-[#10B981]/15 px-4 py-2 text-xs font-semibold text-[#10B981] hover:bg-[#10B981]/25 disabled:opacity-40"
                >
                  {settling ? "Settling + reconciling..." : "Settle On-Chain"}
                </button>
              </div>
              <ErrorNote message={streamError} />
              {settleResult && (
                <div className="space-y-2 rounded-lg border border-[#10B981]/40 bg-[#10B981]/10 p-3.5">
                  <div className="text-xs font-semibold text-[#10B981]">
                    Settled {formatInt(settleResult.deltaStroops)} stroops to{" "}
                    <span className="mono-tabular">{shortHash(settleResult.subAccountW, 8, 8)}</span>
                  </div>
                  <TxLink label="1. settle_voucher (SAC -> W...)" hash={settleResult.txHash} url={settleResult.explorerUrl} />
                  {settleResult.reconcileTxHash && settleResult.reconcileExplorerUrl ? (
                    <TxLink
                      label="2. reconcile_direct_muxed_deposit (70/20/10)"
                      hash={settleResult.reconcileTxHash}
                      url={settleResult.reconcileExplorerUrl}
                    />
                  ) : (
                    <div className="text-xs text-[#EF4444]">
                      Reconcile not applied: {settleResult.reconcileError ?? "no delta"}
                    </div>
                  )}
                </div>
              )}
            </Panel>

            <Panel title={copy.panels.meter}>
              <div className="grid grid-cols-3 gap-3 rounded-lg bg-[#090C12] p-3 text-xs">
                <div>
                  <div className="text-slate-400">Voucher seq</div>
                  <div className="mono-tabular text-base font-semibold text-[#F59E0B]">#{streamSeq}</div>
                  {streamStartSeq !== null && (
                    <div className="text-[10px] text-slate-400">
                      resumed from {streamStartSeq} ({cursorSource})
                    </div>
                  )}
                </div>
                <div>
                  <div className="text-slate-400">Cumulative stroops</div>
                  <div className="mono-tabular text-base font-semibold">{formatInt(cumulativeStroops)}</div>
                </div>
                <div>
                  <div className="text-slate-400">This stream (USD)</div>
                  <div className="mono-tabular text-base font-semibold text-[#10B981]">
                    {usdCost !== null ? `$${usdCost}` : "-"}
                  </div>
                </div>
              </div>
              <div className="min-h-28 rounded-lg border border-slate-800 bg-[#090C12] p-3 text-sm text-slate-200">
                {streamText || "Start a stream to receive tokens, each paired with a signed Ed25519 voucher."}
              </div>
              {streamSource && (
                <div className="text-xs text-slate-400" data-testid="stream-source">
                  {streamSource.model ? `Written by ${streamSource.model}` : `Source: ${streamSource.source}`}
                </div>
              )}
              <div className="mono-tabular text-xs text-slate-400">
                Latest Ed25519 voucher sig: <span className="text-slate-300">{shortHash(voucherSigHex, 16, 12)}</span>
              </div>
              <div className="space-y-2 border-t border-slate-800 pt-3">
                <div className="text-xs text-slate-400">
                  {vaultAlpha?.name ?? "Vault Alpha"} waterfall (updates after settlement)
                </div>
                <WaterfallBar buckets={vaultAlpha?.buckets ?? settleResult?.updatedBuckets ?? null} locked={lockdownActive} />
              </div>
            </Panel>

            <div className="min-w-0 lg:col-span-2">
              <Panel
                title={copy.panels.studio}
                aside={
                  <span className="whitespace-nowrap rounded bg-[#F59E0B]/15 px-2 py-0.5 text-[10px] font-semibold text-[#F59E0B]">
                    LOCAL · 0 XLM
                  </span>
                }
              >
                <MuxedAddressStudio state={state} mode={mode} />
              </Panel>
            </div>
          </section>
        )}

        {activeTab === "redteam" && (
          <section className="grid gap-6 lg:grid-cols-2">
            <div className="min-w-0 lg:col-span-2">
              <Panel
                title={copy.panels.x402}
                aside={
                  <span className="whitespace-nowrap rounded bg-[#10B981]/15 px-2 py-0.5 text-[10px] font-semibold text-[#10B981]">
                    LIVE x402 v2
                  </span>
                }
              >
                <X402Arena state={state} mode={mode} />
              </Panel>
            </div>
            <div className="min-w-0 lg:col-span-2">
              <Panel
                title={copy.panels.calculator}
                aside={
                  <span className="whitespace-nowrap rounded bg-[#F59E0B]/15 px-2 py-0.5 text-[10px] font-semibold text-[#F59E0B]">
                    LIVE REFLECTOR PRICE
                  </span>
                }
              >
                <FleetCalculator mode={mode} xlmPriceUsd={state?.priceGuard?.priceUsd ?? null} />
              </Panel>
            </div>
            <div className="min-w-0 space-y-6">
              <Panel
                title={copy.panels.simulator}
                aside={
                  <span className="whitespace-nowrap rounded bg-[#10B981]/15 px-2 py-0.5 text-[10px] font-semibold text-[#10B981]">
                    SOROBAN SIMULATION
                  </span>
                }
              >
                <PolicySimulator xlmPriceUsd={state?.priceGuard?.priceUsd ?? null} />
              </Panel>
              <Panel title={copy.panels.redteam}>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {ATTACKS.map(([attack, label, expectedTechnical, expectedPlain]) => (
                    <button
                      key={attack}
                      type="button"
                      disabled={redteamBusy !== null}
                      onClick={() => void triggerRedteam(attack)}
                      className="rounded-lg border border-slate-700 bg-[#090C12] px-3.5 py-3 text-left text-xs hover:border-[#EF4444]/60 disabled:opacity-50"
                    >
                      <div className="font-medium text-slate-200">
                        {redteamBusy === attack ? "Simulating..." : label}
                      </div>
                      <div className="mono-tabular mt-1 text-[10px] text-slate-400">
                        {mode === "plain" ? expectedPlain : expectedTechnical}
                      </div>
                    </button>
                  ))}
                </div>
                <p className="text-xs text-slate-400">
                  The agent is registered on Vault Alpha with a guardian-signed policy: $1.00 per tx, $5.00 per
                  day, allowlist = sponsor only.
                </p>
                <ErrorNote message={redteamError} />
              </Panel>
            </div>

            <div className="min-w-0 space-y-6">
              <Panel title={copy.panels.verdict}>
                {redteamResult ? (
                  <div className="space-y-3 text-xs">
                    <div
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 ${
                        redteamResult.rejected
                          ? "border-[#EF4444]/40 bg-[#EF4444]/10"
                          : "border-[#F59E0B]/40 bg-[#F59E0B]/10"
                      }`}
                    >
                      <span className={`font-semibold ${redteamResult.rejected ? "text-[#EF4444]" : "text-[#F59E0B]"}`}>
                        {redteamResult.rejected ? "BLOCKED ON-CHAIN" : "PRECONDITION NOT MET"}
                      </span>
                      <span className="mono-tabular text-[#F4F1EA]">
                        {redteamResult.errorName && redteamResult.errorName !== "NONE"
                          ? `${redteamResult.errorName} (${redteamResult.errorCode.replace("ContractError ", "")})`
                          : redteamResult.errorCode}
                      </span>
                    </div>
                    <p className="text-slate-300">{redteamResult.explanation}</p>
                    <pre className="mono-tabular max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-[#090C12] p-3 text-[11px] text-slate-400">
                      {redteamResult.diagnostic}
                    </pre>
                  </div>
                ) : (
                  <p className="text-xs text-slate-400">
                    Each scenario simulates the real call against the deployed Testnet contracts and decodes the
                    returned contract error into its Rust enum name.
                  </p>
                )}
              </Panel>
              <Panel title={copy.panels.connect}>
                <AgentQuickConnect />
              </Panel>
              <Panel
                title={copy.panels.webhooks}
                aside={
                  <button
                    type="button"
                    aria-expanded={webhookInspectorOpen}
                    onClick={() => setWebhookInspectorOpen((v) => !v)}
                    className="whitespace-nowrap rounded-md border border-[#F59E0B]/50 bg-[#F59E0B]/10 px-2.5 py-1 text-[11px] font-medium text-[#F59E0B] hover:bg-[#F59E0B]/20"
                  >
                    {webhookInspectorOpen ? "Hide" : "Show"}
                  </button>
                }
              >
                {webhookInspectorOpen ? (
                  <WebhookInspector mode={mode} />
                ) : (
                  <p className="text-xs text-slate-400">
                    HMAC-SHA256 signed alerts for blocked spends and fleet kill-switch actions.
                  </p>
                )}
              </Panel>
            </div>

            <div className="min-w-0 lg:col-span-2">
              <Panel
                title={copy.panels.builder}
                aside={
                  <button
                    type="button"
                    aria-expanded={policyBuilderOpen}
                    onClick={() => setPolicyBuilderOpen((v) => !v)}
                    className="whitespace-nowrap rounded-md border border-[#F59E0B]/50 bg-[#F59E0B]/10 px-2.5 py-1 text-[11px] font-medium text-[#F59E0B] hover:bg-[#F59E0B]/20"
                  >
                    {policyBuilderOpen ? "Hide Builder" : "Open Builder"}
                  </button>
                }
              >
                {policyBuilderOpen ? (
                  <PolicyBuilder
                    sponsorPublicKey={state?.sponsorPublicKey ?? withdrawProof?.withdrawParams?.recipient ?? null}
                    defaultVaultId={state?.contracts.treasuryVaults[0] ?? null}
                  />
                ) : (
                  <p className="text-xs text-slate-400">
                    Pick ML-DSA-44/65/87, USD caps, cooldown, bucket split and allowlist. The browser generates a
                    guardian key, signs <code className="mono-tabular text-slate-200">pq_set_agent_policy</code>, and
                    exports <code className="mono-tabular text-[#F59E0B]">parsec-policy.json</code> plus the CLI call.
                  </p>
                )}
              </Panel>
            </div>
          </section>
        )}

        {activeTab === "qday" && (
          <section className="grid gap-6 lg:grid-cols-2">
            <Panel title={copy.panels.freeze}>
              <p className="text-xs text-slate-400">
                Normal upgrades need an ML-DSA signature, an explicit{" "}
                <code className="mono-tabular text-slate-200">FleetUpgradeProposed</code> event and a timelock.
                Emergency lockdown repoints the shared{" "}
                <code className="mono-tabular text-slate-200">ExternalRef</code> to the pre-registered{" "}
                <code className="mono-tabular text-[#F59E0B]">parsec_lockdown_wasm</code> in one ledger, O(1)
                for every vault in the fleet.
              </p>
              <p className="text-[11px] leading-relaxed text-slate-400">
                The shared demo fleet&apos;s guardian key is held by the API server, not shipped to browsers, so
                visitors cannot rotate the guardian, withdraw, or propose upgrades. The API signs only{" "}
                <code className="mono-tabular text-slate-200">fleet_lock</code> and{" "}
                <code className="mono-tabular text-slate-200">fleet_rest</code> and restores a lockdown after 60 seconds.
              </p>
              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  disabled={qdayBusy || lockdownActive}
                  onClick={() => void executeQdayAction(false)}
                  className="rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-semibold text-white hover:bg-[#EF4444]/90 disabled:opacity-40"
                >
                  {qdayBusy && !lockdownActive ? "Signing and broadcasting..." : `Lock All ${state?.fleet?.fleetSize ?? state?.fleetSize ?? 3} Vaults (1 Ledger)`}
                </button>
                <button
                  type="button"
                  disabled={qdayBusy || !lockdownActive}
                  onClick={() => void executeQdayAction(true)}
                  className="rounded-lg border border-[#10B981]/60 bg-[#10B981]/15 px-4 py-2 text-xs font-semibold text-[#10B981] hover:bg-[#10B981]/25 disabled:opacity-40"
                >
                  {qdayBusy && lockdownActive ? "Restoring..." : "Restore Normal Fleet"}
                </button>
              </div>
              {lockdownActive && (
                <div className="rounded-lg border border-[#F59E0B]/40 bg-[#F59E0B]/10 p-3 text-xs text-[#F4F1EA]">
                  <div className="font-semibold text-[#F59E0B]">Shared demo safeguard</div>
                  <p className="mt-1 text-slate-300">
                    {autoRestoreAt
                      ? `This lockdown used the server-held demo guardian key, so the server signs restore_fleet_normal automatically at ${new Date(autoRestoreAt).toLocaleTimeString()}. Restore now with the button above to cancel the timer.`
                      : "The fleet is frozen. Use Restore Normal Fleet above. A lockdown signed with the server-held demo guardian key is also restored by the server 60 seconds later, so the next visitor never finds a frozen demo."}
                  </p>
                </div>
              )}
              <ErrorNote message={qdayError} />
              {qdayMetrics && (
                <div className="space-y-2 rounded-lg bg-[#090C12] p-3 text-xs">
                  <div className="flex justify-between gap-3">
                    <span className="text-slate-400">Signed by</span>
                    <span className="mono-tabular text-slate-200">{qdayMetrics.signedBy}</span>
                  </div>
                  <TxLink
                    label={qdayMetrics.action === "restore" ? "restore_fleet_normal" : "activate_fleet_lockdown"}
                    hash={qdayMetrics.txHash}
                    url={qdayMetrics.explorerUrl}
                  />
                </div>
              )}
              <div className="space-y-2 border-t border-slate-800 pt-3">
                <button
                  type="button"
                  disabled={pqTestBusy}
                  onClick={() => void runBrowserPqTest()}
                  className="rounded-lg border border-[#F59E0B]/60 bg-[#F59E0B]/10 px-4 py-2 text-xs font-semibold text-[#F59E0B] hover:bg-[#F59E0B]/20 disabled:opacity-40"
                >
                  {pqTestBusy ? "Signing..." : "Test Browser ML-DSA-65 Signing (Local Ephemeral Key)"}
                </button>
                <p className="text-[11px] text-slate-400">
                  Generates a fresh ML-DSA-65 keypair in this browser, signs the Parsec fleet_lock payload, verifies it
                  locally and checks that a one-bit tamper is rejected. Nothing is sent and the key is not the fleet guardian.
                </p>
                <ErrorNote message={pqTestError} />
                {pqTest && (
                  <div className="grid grid-cols-2 gap-3 rounded-lg bg-[#090C12] p-3 text-xs">
                    <div>
                      <div className="text-slate-400">Browser sign latency</div>
                      <div className="mono-tabular text-sm font-semibold text-[#F59E0B]">{pqTest.signingMs} ms</div>
                    </div>
                    <div>
                      <div className="text-slate-400">Signature / public key</div>
                      <div className="mono-tabular text-sm font-semibold">
                        {formatInt(pqTest.sigBytes)} B / {formatInt(pqTest.pkBytes)} B
                      </div>
                    </div>
                    <div>
                      <div className="text-slate-400">Local verify ({pqTest.verifyMs} ms)</div>
                      <div className={`mono-tabular text-sm font-semibold ${pqTest.verified ? "text-[#10B981]" : "text-[#EF4444]"}`}>
                        {pqTest.verified ? "VALID" : "INVALID"}
                      </div>
                    </div>
                    <div>
                      <div className="text-slate-400">Tampered message</div>
                      <div className={`mono-tabular text-sm font-semibold ${pqTest.tamperRejected ? "text-[#10B981]" : "text-[#EF4444]"}`}>
                        {pqTest.tamperRejected ? "REJECTED" : "ACCEPTED"}
                      </div>
                    </div>
                    <div className="col-span-2">
                      <div className="text-slate-400">
                        On-chain commitment format (param_set {pqTest.paramSet}, pk_hash = SHA-256(pk), action {pqTest.actionTag})
                      </div>
                      <div className="mono-tabular break-all text-slate-200">{pqTest.pkHashHex}</div>
                    </div>
                  </div>
                )}
              </div>
            </Panel>

            <div className="min-w-0 space-y-6">
              <Panel title={copy.panels.pqCost}>
                <CpuCostComparison mldsaCpu={mldsaCpu} mldsaSource={mldsaSource} ed25519BaselineCpu={ed25519Baseline} />
                <div className="space-y-1 text-xs text-slate-400">
                  <div className="flex justify-between">
                    <span>Fleet guardian nonce</span>
                    <span className="mono-tabular text-slate-200">{state?.fleet?.pqNonce ?? "-"}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Normal image</span>
                    <span className="mono-tabular text-slate-200">{shortHash(state?.fleet?.normalWasmHash, 10, 8)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>Lockdown image</span>
                    <span className="mono-tabular text-slate-200">{shortHash(state?.fleet?.lockdownWasmHash, 10, 8)}</span>
                  </div>
                </div>
                <p className="text-xs text-slate-400">
                  After locking, run the Post-Lockdown preset in Tab 1 ({copy.tabs.redteam[0].replace(/^1\. /, "")}) to see LockdownError #100 live.
                </p>
              </Panel>
              <Panel title={copy.panels.bench}>
                <PqBenchmark />
              </Panel>
            </div>
          </section>
        )}

        {activeTab === "deploy" && (
          <section className="grid gap-6">
            <Panel title={copy.panels.deploy}>
              <DeployOwnVault state={state} mode={mode} />
            </Panel>
          </section>
        )}

        {activeTab === "stream" && (
          <section className="grid gap-6 lg:grid-cols-2">
            <Panel title={copy.panels.deposit}>
              <label className="block text-xs text-slate-400">
                Treasury contract (C...)
                <input
                  type="text"
                  value={studioContract}
                  onChange={(e) => setStudioContract(e.target.value)}
                  className="mono-tabular mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-xs"
                />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="block text-xs text-slate-400">
                  64-bit sub-account ID
                  <input
                    type="text"
                    value={studioId}
                    onChange={(e) => setStudioId(e.target.value)}
                    className="mono-tabular mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-xs"
                  />
                </label>
                <label className="block text-xs text-slate-400">
                  Deposit (stroops)
                  <input
                    type="text"
                    value={depositStroops}
                    onChange={(e) => setDepositStroops(e.target.value)}
                    className="mono-tabular mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-xs"
                  />
                </label>
              </div>
              <div className="space-y-1 rounded-lg bg-[#090C12] p-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">Derived W... address</span>
                  <span className={isValidMuxedContract(generatedW) ? "text-[#10B981]" : "text-[#EF4444]"}>
                    {isValidMuxedContract(generatedW) ? (plainMode ? "VALID ADDRESS" : "VALID CAP-84") : "INVALID"}
                  </span>
                </div>
                <div className="mono-tabular break-all text-[#F59E0B]">{generatedW}</div>
              </div>
              <button
                type="button"
                disabled={depositBusy || !isValidMuxedContract(generatedW) || lockdownActive}
                onClick={() => void executeMuxedDeposit()}
                className="rounded-lg bg-[#F59E0B] px-4 py-2 text-xs font-semibold text-[#090C12] hover:bg-[#F59E0B]/90 disabled:opacity-40"
              >
                {depositBusy ? "Depositing..." : "Live deposit_muxed -> 70/20/10 split"}
              </button>
              {lockdownActive && (
                <p className="text-xs text-[#EF4444]">Deposits are disabled while the fleet runs the lockdown image.</p>
              )}
              <ErrorNote message={depositError} />
              {depositResult && (
                <div className="space-y-2 rounded-lg border border-[#10B981]/40 bg-[#10B981]/10 p-3">
                  <TxLink label="deposit_muxed" hash={depositResult.txHash} url={depositResult.explorerUrl} />
                  <WaterfallBar buckets={depositResult.buckets} compact />
                </div>
              )}
            </Panel>

            <Panel title={copy.panels.recovery}>
              <p className="text-xs text-slate-400">
                If this interface disappears, the self-contained{" "}
                <code className="mono-tabular text-slate-200">parsec-recovery.html</code> opens via{" "}
                <code className="mono-tabular text-slate-200">file://</code> with zero CDNs and signs{" "}
                <code className="mono-tabular text-[#F59E0B]">pq_withdraw</code> or{" "}
                <code className="mono-tabular text-[#F59E0B]">pq_detach_from_fleet</code> with ML-DSA-44/65/87,
                then prints the exact <code className="mono-tabular">stellar contract invoke</code> command.
              </p>
              <div className="flex flex-wrap gap-3">
                <a
                  href="/api/recovery-html"
                  className="rounded-lg border border-[#F59E0B]/60 bg-[#F59E0B]/15 px-4 py-2 text-xs font-semibold text-[#F59E0B] hover:bg-[#F59E0B]/25"
                >
                  Download Offline Recovery (0 CDN)
                </a>
                <button
                  type="button"
                  onClick={verifyRecoveryParity}
                  className="rounded-lg border border-slate-600 bg-[#090C12] px-4 py-2 text-xs font-semibold text-slate-200 hover:border-[#10B981]/60"
                >
                  Verify Offline Recovery Signature Parity
                </button>
              </div>
              <ErrorNote message={parityError} />
              {parity && (
                <div
                  className={`space-y-1.5 rounded-lg border p-3 text-xs ${
                    parity.match ? "border-[#10B981]/40 bg-[#10B981]/10" : "border-[#EF4444]/40 bg-[#EF4444]/10"
                  }`}
                >
                  <div className={`font-semibold ${parity.match ? "text-[#10B981]" : "text-[#EF4444]"}`}>
                    {parity.match
                      ? "MATCH: browser payload hash equals the hash accepted on-chain"
                      : "MISMATCH: payload layouts diverge"}
                  </div>
                  <div className="mono-tabular break-all text-slate-400">browser: {parity.localHex}</div>
                  <div className="mono-tabular break-all text-slate-400">on-chain: {parity.onChainHex}</div>
                </div>
              )}
              <div className="space-y-1.5 rounded-lg bg-[#090C12] p-3">
                {withdrawProof ? (
                  <TxLink label="pq_withdraw (SDK signer)" hash={withdrawProof.txHash} url={withdrawProof.explorerUrl} />
                ) : (
                  <div className="text-xs text-slate-400">No pq_withdraw proof recorded.</div>
                )}
                {recoveryCliProof && (
                  <TxLink
                    label="pq_withdraw (recovery HTML signer + CLI)"
                    hash={recoveryCliProof.txHash}
                    url={recoveryCliProof.explorerUrl}
                  />
                )}
              </div>
            </Panel>
          </section>
        )}

        <div id="proof-ledger" className="scroll-mt-3" data-testid="proof-ledger">
          <ProofLedger state={state} mode={mode} defaultOpen={deepLink === "proofs"} />
        </div>
      </main>
      )}
      </Suspense>
      <footer className="border-t border-slate-800/80 bg-[#0D111A]" data-testid="app-footer">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-4 text-xs sm:px-6">
          <HeaderTelemetry data={headerTelemetry} loading={loadingState} failed={Boolean(stateError)} />
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                openView(appView.view === "stats" ? "main" : "stats");
                window.scrollTo(0, 0);
              }}
              className="whitespace-nowrap rounded-md border border-slate-700 bg-[#111622] px-2.5 py-1.5 text-slate-200 hover:border-[#F59E0B]/60 sm:hidden"
            >
              {appView.view === "stats" ? "Back to the agents" : "Live Stats"}
            </button>
            {appView.view !== "card" && (
              <button
                type="button"
                onClick={() => {
                  openView("card");
                  window.scrollTo(0, 0);
                }}
                className="whitespace-nowrap rounded-md border border-slate-700 bg-[#111622] px-2.5 py-1.5 text-slate-200 hover:border-[#F59E0B]/60"
              >
                Stop card for your contract
              </button>
            )}
            <ContractsMenu state={state} onRefresh={() => void refreshState({ fresh: true })} />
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
    </div>
  );
}
