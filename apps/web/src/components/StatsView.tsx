import { useCallback, useEffect, useState } from "react";
import { type LiveGuardRun, STATS_HASH_FIELD, canonicalJson, sha256Hex } from "@parsec/sdk/browser";
import { COPY, type UiMode } from "../copy.js";
import { contractUrl, copyText, formatInt, formatXlm, shortHash } from "../format.js";
import type { PriceSourceView, StatsPayload } from "../types.js";

type VerifyState = { status: "idle" } | { status: "verified" | "mismatch"; computed: string; via: string };

async function browserSha256(text: string): Promise<{ hex: string; via: string }> {
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    return { hex, via: "crypto.subtle.digest" };
  }
  return { hex: sha256Hex(text), via: "SDK sha256 (no crypto.subtle)" };
}

function Counter({ label, value, sub, tone = "text-[#F4F1EA]", testId }: { label: string; value: string; sub: string; tone?: string; testId?: string }) {
  return (
    <div className="min-w-0 space-y-1 rounded-lg border border-slate-800 bg-[#111622] p-3">
      <div className="truncate text-[11px] font-medium uppercase tracking-wide text-slate-400">{label}</div>
      <div className={`mono-tabular truncate text-xl font-semibold ${tone}`} data-testid={testId}>
        {value}
      </div>
      <div className="truncate text-[11px] text-slate-400" title={sub}>
        {sub}
      </div>
    </div>
  );
}

/** "4 min", "3.2 h": how old a price is. */
function age(secs: number): string {
  if (secs < 90) return `${Math.max(0, Math.round(secs))} s`;
  return secs < 5_400 ? `${Math.round(secs / 60)} min` : `${(secs / 3_600).toFixed(1)} h`;
}

/** Every source behind the price guard, with the age of its last answer. */
function PriceSources({ sources, at }: { sources: PriceSourceView[]; at: number }) {
  if (sources.length === 0) return null;
  return (
    <section className="space-y-2" data-testid="price-sources">
      <h2 className="text-sm font-semibold text-[#F4F1EA]">Where the prices come from</h2>
      <div className="overflow-hidden rounded-lg border border-slate-800">
        <table className="w-full text-left text-xs">
          <thead className="bg-[#090C12] text-[10px] uppercase tracking-wide text-slate-400">
            <tr>
              <th className="px-2.5 py-2 font-medium">Source</th>
              <th className="px-2.5 py-2 font-medium">Price</th>
              <th className="px-2.5 py-2 font-medium">Age</th>
              <th className="px-2.5 py-2 font-medium">Counts up to</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800">
            {sources.map((s) => {
              const old = s.updatedAt === null ? null : at - s.updatedAt;
              const counts = old !== null && old <= s.maxAgeSecs;
              return (
                <tr key={s.contractId + s.asset}>
                  <td className="px-2.5 py-1.5">
                    <a className="text-slate-200 underline decoration-slate-600 hover:text-[#F59E0B]" href={contractUrl(s.contractId)} target="_blank" rel="noreferrer">
                      {s.name}
                    </a>{" "}
                    <span className="text-slate-400">{s.asset}</span>
                  </td>
                  <td className="mono-tabular px-2.5 py-1.5 text-[#F59E0B]">{s.priceUsd === null ? "-" : `$${s.priceUsd.toFixed(4)}`}</td>
                  <td className={`mono-tabular whitespace-nowrap px-2.5 py-1.5 ${counts ? "text-[#10B981]" : "text-[#EF4444]"}`}>{old === null ? "no answer" : age(old)}</td>
                  <td className="mono-tabular whitespace-nowrap px-2.5 py-1.5 text-slate-400">{age(s.maxAgeSecs)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-slate-400">Two have to agree within the limit. An older price does not count, and without two that agree no agent can pay.</p>
    </section>
  );
}

function timeUtc(iso: string | null | undefined): string {
  if (!iso) return "-";
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}

/** `/?view=stats`: live cumulative counters, the heartbeat run log, and browser SHA-256 verification. */
export function StatsView({
  mode,
  snapshotSha,
  onBack,
  onClearSnapshot,
  onLivePayload,
}: {
  mode: UiMode;
  snapshotSha: string | null;
  onBack: () => void;
  onClearSnapshot: () => void;
  /** Called with every live (not frozen) `/api/stats` payload so the header telemetry stays current. */
  onLivePayload?: (payload: StatsPayload) => void;
}) {
  const copy = COPY[mode].panels;
  const plain = mode === "plain";
  const [payload, setPayload] = useState<StatsPayload | null>(null);
  const [frozenAt, setFrozenAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [verify, setVerify] = useState<VerifyState>({ status: "idle" });
  const [checkBusy, setCheckBusy] = useState(false);
  const [lastRun, setLastRun] = useState<LiveGuardRun | null>(null);
  const [link, setLink] = useState<{ url: string; copied: boolean } | null>(null);
  const [linkBusy, setLinkBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(snapshotSha ? `/api/snapshot/${snapshotSha}` : "/api/stats");
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      if (snapshotSha) {
        setPayload(body.snapshot as StatsPayload);
        setFrozenAt(body.frozenAt as string);
      } else {
        setPayload(body as StatsPayload);
        setFrozenAt(null);
        onLivePayload?.(body as StatsPayload);
      }
      setVerify({ status: "idle" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to load stats");
    } finally {
      setLoading(false);
    }
  }, [snapshotSha, onLivePayload]);

  useEffect(() => {
    void load();
  }, [load]);

  const runCheck = async () => {
    setCheckBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/stats/check", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      setLastRun(body.run as LiveGuardRun);
      if (snapshotSha) onClearSnapshot();
      else await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Live guard check failed");
    } finally {
      setCheckBusy(false);
    }
  };

  const verifyIntegrity = async () => {
    if (!payload) return;
    const { [STATS_HASH_FIELD]: _claimed, ...rest } = payload;
    void _claimed;
    const { hex, via } = await browserSha256(canonicalJson(rest));
    setVerify({ status: hex === payload.sha256 ? "verified" : "mismatch", computed: hex, via });
  };

  const copySnapshotLink = async () => {
    setLinkBusy(true);
    setError(null);
    try {
      let url: string;
      if (snapshotSha) {
        url = `${window.location.origin}/?view=stats&snapshot=${snapshotSha}`;
      } else {
        const res = await fetch("/api/snapshot");
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        url = `${window.location.origin}/?view=stats&snapshot=${body.sha256 as string}`;
      }
      const copied = await copyText(url);
      setLink({ url, copied });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Snapshot failed");
    } finally {
      setLinkBusy(false);
    }
  };

  const hb = payload?.heartbeat;
  const xlm = payload?.prices.XLM;
  const usdc = payload?.prices.USDC;
  const btn =
    "whitespace-nowrap rounded-lg px-3.5 py-2 text-xs font-semibold disabled:opacity-50";

  return (
    <section className="space-y-5" data-testid="stats-view">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-4xl space-y-1">
          <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">{copy.statsTitle}</h1>
          <p className="text-sm text-slate-400">{copy.statsSubtitle}</p>
        </div>
        <button type="button" onClick={onBack} className={`${btn} border border-slate-700 bg-[#111622] text-slate-200 hover:border-slate-500`}>
          Back to Mission Control
        </button>
      </div>

      {snapshotSha && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#F59E0B]/40 bg-[#F59E0B]/10 px-3 py-2 text-xs">
          <span className="min-w-0 truncate text-[#F59E0B]">
            FROZEN SNAPSHOT <span className="mono-tabular">{shortHash(snapshotSha, 12, 10)}</span> frozen at{" "}
            <span className="mono-tabular">{timeUtc(frozenAt)} UTC</span>
          </span>
          <button type="button" onClick={onClearSnapshot} className="whitespace-nowrap text-[#F59E0B] underline">
            Show live stats
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={checkBusy}
          onClick={() => void runCheck()}
          className={`${btn} bg-[#F59E0B] text-[#090C12] hover:bg-[#F59E0B]/90`}
        >
          {checkBusy ? "Checking live guard..." : "Run Live Guard Check Now"}
        </button>
        <button
          type="button"
          disabled={!payload}
          onClick={() => void verifyIntegrity()}
          className={`${btn} border border-[#10B981]/60 bg-[#10B981]/15 text-[#10B981] hover:bg-[#10B981]/25`}
        >
          Verify SHA-256 Integrity
        </button>
        <button
          type="button"
          disabled={linkBusy || !payload}
          onClick={() => void copySnapshotLink()}
          className={`${btn} border border-[#F59E0B]/50 bg-[#F59E0B]/10 text-[#F59E0B] hover:bg-[#F59E0B]/20`}
        >
          {linkBusy ? "Freezing..." : "Copy Frozen Snapshot Link"}
        </button>
        {!snapshotSha && (
          <button
            type="button"
            disabled={loading}
            onClick={() => void load()}
            className={`${btn} border border-slate-700 bg-[#090C12] text-slate-300 hover:border-slate-500`}
          >
            {loading ? "Loading..." : "Refresh"}
          </button>
        )}
        {verify.status !== "idle" && (
          <span
            data-testid="sha-verify-badge"
            className={`mono-tabular whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-bold ${
              verify.status === "verified" ? "bg-[#10B981]/15 text-[#10B981]" : "bg-[#EF4444]/15 text-[#EF4444]"
            }`}
          >
            {verify.status === "verified" ? "SHA-256 VERIFIED" : "SHA-256 MISMATCH"}
          </span>
        )}
      </div>

      {error && <div className="rounded-lg border border-[#EF4444]/40 bg-[#EF4444]/10 p-3 text-xs text-[#EF4444]">{error}</div>}

      {link && (
        <div className="space-y-1 rounded-lg border border-slate-800 bg-[#090C12] p-3 text-xs">
          <div className="text-slate-400">
            {link.copied ? "Copied to clipboard:" : "Frozen snapshot link (copy manually):"}{" "}
            <span className="text-slate-400">kept in this API process, up to 50 snapshots</span>
          </div>
          <input
            readOnly
            data-testid="snapshot-link"
            value={link.url}
            onFocus={(e) => e.currentTarget.select()}
            className="mono-tabular w-full rounded-md border border-slate-700 bg-[#111622] px-2 py-1 text-[11px] text-[#F59E0B]"
          />
        </div>
      )}

      {!payload && loading && <div className="text-sm text-slate-400">Loading live Stellar Testnet stats...</div>}

      {payload && hb && (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Counter
              label={plain ? "Live Stellar block" : "Live ledger"}
              value={payload.latestLedger === null ? "-" : formatInt(payload.latestLedger)}
              sub={`Protocol ${payload.protocolVersion ?? "-"} · ${payload.network}`}
              testId="stats-ledger"
            />
            <Counter
              label={plain ? "Smart contracts live" : "Deployed contracts"}
              value={String(payload.contracts.deployed)}
              sub="price guard, adapters, fleet manager, channel, vaults"
              testId="stats-contracts"
            />
            <Counter label={plain ? "Recorded proofs" : "Proof txs"} value={String(payload.proofs.count)} sub="all SUCCESS on Testnet" testId="stats-proofs" />
            <Counter
              label={plain ? "Guard checks run" : "Heartbeat runs"}
              value={formatInt(hb.totalRuns)}
              tone={hb.totalVerified === hb.totalRuns ? "text-[#10B981]" : "text-[#EF4444]"}
              sub={`${hb.recordedRuns} recorded + ${hb.sessionRuns} this session · ${hb.totalVerified} verified`}
              testId="stats-runs"
            />
            <Counter
              label={plain ? "Bad spends blocked" : "Blocked attempts"}
              value={formatInt(payload.blocked.total)}
              tone="text-[#EF4444]"
              sub={`${payload.blocked.heartbeatCapBlocks} heartbeat #13 + ${payload.blocked.sessionSpendBlocks + payload.blocked.sessionRedteamBlocks} session`}
              testId="stats-blocked"
            />
            <Counter
              label={plain ? "Storage kept alive" : "TTL status"}
              value={payload.ttl.status}
              tone={payload.ttl.total !== undefined && payload.ttl.healthy === payload.ttl.total ? "text-[#10B981]" : "text-[#F59E0B]"}
              sub={
                payload.ttl.minRemainingDays !== undefined && payload.ttl.minRemainingDays !== null
                  ? `min ${formatInt(payload.ttl.minRemainingLedgers)} ledgers (~${payload.ttl.minRemainingDays} days)`
                  : "instances, WASM and live data"
              }
              testId="stats-ttl"
            />
            <Counter
              label={plain ? "Pay-per-use meter" : "MPP channel cursor"}
              value={payload.mpp.lastSeq === null ? "-" : `seq ${payload.mpp.lastSeq}`}
              sub={`settled ${formatXlm(payload.mpp.settledStroops)} / ${formatXlm(payload.mpp.depositStroops)} XLM · ${payload.mpp.sessionSettlements} session`}
              testId="stats-mpp"
            />
            <Counter
              label="XLM / USDC"
              value={xlm ? `$${xlm.priceUsd.toFixed(4)}` : "-"}
              tone="text-[#F59E0B]"
              sub={usdc ? `USDC $${usdc.priceUsd.toFixed(4)} ${usdc.depegHealthy ? "(depeg-guarded)" : "(DEPEG ALERT)"}` : "USDC -"}
              testId="stats-prices"
            />
          </div>

          <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#090C12] p-3 text-xs">
            <div className="flex flex-wrap justify-between gap-2">
              <span className="text-slate-400">{snapshotSha ? "Snapshot SHA-256 (claimed)" : "Payload SHA-256 (claimed by the API)"}</span>
              <span className="text-slate-400">generated {timeUtc(payload.generatedAt)} UTC</span>
            </div>
            <div className="mono-tabular break-all text-[#F4F1EA]" data-testid="stats-sha256">
              {payload.sha256}
            </div>
            {verify.status !== "idle" && (
              <div className={`mono-tabular break-all ${verify.status === "verified" ? "text-[#10B981]" : "text-[#EF4444]"}`}>
                browser ({verify.via}): {verify.computed}
              </div>
            )}
            <div className="text-slate-400">
              Price fingerprint <span className="mono-tabular text-slate-300">{shortHash(payload.prices.fingerprint, 16, 8)}</span>
              {" · "}
              {payload.liveErrors.length === 0 ? "all live sources answered" : `live errors: ${payload.liveErrors.join("; ")}`}
            </div>
          </div>

          <PriceSources sources={payload.prices.sources ?? []} at={Date.parse(payload.generatedAt) / 1_000} />

          {lastRun && (
            <div
              className={`space-y-1.5 rounded-lg border p-3 text-xs ${
                lastRun.verified ? "border-[#10B981]/40 bg-[#10B981]/10" : "border-[#EF4444]/40 bg-[#EF4444]/10"
              }`}
              data-testid="last-guard-check"
            >
              <div className={`font-semibold ${lastRun.verified ? "text-[#10B981]" : "text-[#EF4444]"}`}>
                Session check S{lastRun.run}: {lastRun.passed}/{lastRun.total} {lastRun.verified ? "PASS" : "FAIL"} at ledger{" "}
                {formatInt(lastRun.latestLedger)} in {lastRun.elapsedMs} ms · 0 XLM
              </div>
              <ul className="grid gap-x-4 gap-y-0.5 md:grid-cols-2">
                {lastRun.checks.map((c) => (
                  <li key={c.name} className="flex min-w-0 gap-2">
                    <span className={c.pass ? "text-[#10B981]" : "text-[#EF4444]"}>{c.pass ? "PASS" : "FAIL"}</span>
                    <span className="truncate text-slate-300" title={`${c.name}: ${c.detail}`}>
                      {c.name}: <span className="mono-tabular text-slate-400">{c.detail}</span>
                    </span>
                  </li>
                ))}
              </ul>
              <div className="mono-tabular break-all text-slate-400">fingerprint {lastRun.fingerprint}</div>
            </div>
          )}

          <div className="space-y-2">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-sm font-semibold text-[#F4F1EA]">
                {plain ? "Guard check history" : "Verifiable heartbeat run log"}{" "}
                <span className="text-xs font-normal text-slate-400">
                  ({hb.recordedValidFingerprints}/{hb.recordedRuns} recorded fingerprints re-verified by the API · {hb.file})
                </span>
              </h2>
              {hb.ledgerRange && (
                <span className="mono-tabular text-xs text-slate-400">
                  ledgers {formatInt(hb.ledgerRange[0])} to {formatInt(hb.ledgerRange[1])}
                </span>
              )}
            </div>
            <div className="overflow-hidden rounded-lg border border-slate-800">
              <table className="w-full table-fixed text-left text-xs" data-testid="run-log">
                <thead className="bg-[#090C12] text-[10px] uppercase tracking-wide text-slate-400">
                  <tr>
                    <th className="w-[6%] max-sm:w-[14%] px-2.5 py-2 font-medium">Run</th>
                    <th className="w-[17%] max-sm:w-[30%] px-2.5 py-2 font-medium">Finished (UTC)</th>
                    <th className="w-[10%] max-sm:hidden px-2.5 py-2 font-medium">Ledger</th>
                    <th className="w-[9%] max-sm:hidden px-2.5 py-2 font-medium">XLM</th>
                    <th className="w-[9%] max-sm:hidden px-2.5 py-2 font-medium">USDC</th>
                    <th className="w-[8%] max-sm:w-[18%] px-2.5 py-2 font-medium">Checks</th>
                    <th className="w-[41%] max-sm:w-auto px-2.5 py-2 font-medium">SHA-256 fingerprint</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                  {hb.runLog.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-2.5 py-3 text-slate-400">
                        No runs yet. Run pnpm heartbeat or press Run Live Guard Check Now.
                      </td>
                    </tr>
                  ) : (
                    hb.runLog.map((r) => (
                      <tr key={`${r.id}-${r.fingerprint}`} className={r.source === "api-session" ? "bg-[#F59E0B]/5" : undefined}>
                        <td className="mono-tabular truncate px-2.5 py-1.5 text-slate-300">{r.id}</td>
                        <td className="mono-tabular truncate px-2.5 py-1.5 text-slate-400"><span className="sm:hidden">{timeUtc(r.finishedAt).slice(5, 16)}</span>
                          <span className="max-sm:hidden">{timeUtc(r.finishedAt)}</span>
                        </td>
                        <td className="mono-tabular truncate max-sm:hidden px-2.5 py-1.5 text-slate-300">{formatInt(r.latestLedger)}</td>
                        <td className="mono-tabular truncate max-sm:hidden px-2.5 py-1.5 text-[#F59E0B]">${r.xlmUsd.toFixed(4)}</td>
                        <td className="mono-tabular truncate max-sm:hidden px-2.5 py-1.5 text-slate-300">${r.usdcUsd.toFixed(4)}</td>
                        <td className={`mono-tabular truncate px-2.5 py-1.5 ${r.verified ? "text-[#10B981]" : "text-[#EF4444]"}`}>
                          {r.passed}/{r.total}
                        </td>
                        <td className="mono-tabular truncate px-2.5 py-1.5 text-slate-400" title={r.fingerprint}>
                          <span className={r.fingerprintValid ? "text-[#10B981]" : "text-[#EF4444]"}>{r.fingerprintValid ? "OK " : "BAD "}</span>
                          {r.fingerprint}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
