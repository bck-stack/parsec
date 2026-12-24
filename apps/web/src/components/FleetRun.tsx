import { useCallback, useEffect, useRef, useState } from "react";
import type { UiMode } from "../copy.js";
import { shortHash } from "../format.js";
import type { ProofTx } from "../types.js";

interface FleetAgent {
  vaultId: string;
  agent: string;
  paid: number;
  lastTxHash: string | null;
  lastLedger: number | null;
  refusal: { code: number; name: string; txHash: string | null } | null;
}

export interface FleetView {
  enabled: boolean;
  paymentXlm: number;
  fleetSize: number | null;
  agents: Array<{ vaultId: string; agent: string }>;
  run: { running: boolean; startedAt: string; payments: number; agents: FleetAgent[] } | null;
  lastOrder: { type: "freeze" | "unfreeze"; txHash: string; ledger: number | null; at: string } | null;
}

const POLL_MS = 1_500;
const txUrl = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;

function Tile({ index, agent, frozen, live }: { index: number; agent: FleetAgent | null; frozen: boolean; live: boolean }) {
  const stopped = agent?.refusal ?? null;
  const tone = stopped ? "#EF4444" : live && agent?.paid ? "#10B981" : "#64748B";
  const link = stopped?.txHash ?? agent?.lastTxHash ?? null;
  return (
    <li className="min-w-0 rounded-xl border bg-[#090C12] p-3" style={{ borderColor: `${tone}66` }} data-testid="fleet-agent">
      <div className="flex items-center gap-2 text-xs text-slate-300">
        <span className={`h-2 w-2 shrink-0 rounded-full ${live && !stopped ? "animate-pulse" : ""}`} style={{ backgroundColor: tone }} />
        Wallet {index + 1}
      </div>
      <div className="mono-tabular mt-1 text-2xl font-semibold text-slate-100">{agent?.paid ?? 0}</div>
      <div className="text-xs" style={{ color: stopped ? tone : undefined }}>
        {stopped ? `Refused #${stopped.code}` : frozen ? "Frozen" : agent?.paid ? (agent.paid === 1 ? "payment" : "payments") : live ? "Paying..." : "ready"}
      </div>
      {link && (
        <a className="mono-tabular text-xs text-slate-400 underline" href={txUrl(link)} target="_blank" rel="noreferrer">
          {stopped?.txHash ? "failed " : ""}
          {shortHash(link, 4, 4)}
        </a>
      )}
    </li>
  );
}

/** The run on record, for a copy of the project that has no agent keys. */
function RecordedRun({ proof }: { proof: ProofTx }) {
  return (
    <section className="min-w-0 space-y-3 rounded-2xl border border-slate-700 bg-[#111622] p-4 sm:p-6" data-testid="fleet-recorded">
      <h2 className="text-lg font-semibold text-[#F4F1EA] sm:text-xl">One signature stopped {proof.agents?.length ?? 8} paying wallets</h2>
      <p className="text-sm text-slate-300">
        {proof.paymentsBefore ?? 0} payments reached Stellar Testnet. Then one order froze the fleet, and every wallet refused its next payment. This is the recorded run, because this copy has no agent keys.
      </p>
      <p className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
        <a className="text-[#F59E0B] underline" href={proof.explorerUrl} target="_blank" rel="noreferrer">
          See the order
        </a>
        <a className="text-[#F59E0B] underline" href="https://parsec-treasury.onrender.com" target="_blank" rel="noreferrer">
          Run it live
        </a>
      </p>
    </section>
  );
}

/**
 * First scene of the page: several agent keys pay at the same moment from their own fleet vaults, and one
 * signed order stops them all. An API that does not hold the agents' keys shows the recorded run instead.
 */
export function FleetRun({
  mode,
  frozen,
  freezing,
  freezeError,
  onFreeze,
  onUnfreeze,
  recorded,
}: {
  mode: UiMode;
  frozen: boolean;
  freezing: boolean;
  freezeError: string | null;
  onFreeze: () => void;
  onUnfreeze: () => void;
  recorded?: ProofTx;
}) {
  const plain = mode === "plain";
  const [view, setView] = useState<FleetView | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  const load = useCallback(async () => {
    const res = await fetch("/api/fleet/agents").catch(() => null);
    if (res?.ok && alive.current) setView((await res.json()) as FleetView);
  }, []);
  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, [load]);

  const run = view?.run ?? null;
  const live = Boolean(run?.running);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(t);
  }, [live, load]);

  if (!view) return null;
  if (!view.enabled) return recorded ? <RecordedRun proof={recorded} /> : null;

  const start = async () => {
    setStarting(true);
    setError(null);
    try {
      const res = await fetch("/api/fleet/agents/run", { method: "POST" });
      const body = (await res.json()) as FleetView & { error?: string };
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      setView(body);
    } catch (err) {
      setError(err instanceof Error ? err.message : "The agents could not start");
    } finally {
      setStarting(false);
    }
  };

  const count = view.agents.length;
  const stopped = run?.agents.filter((a) => a.refusal).length ?? 0;
  const order = run && view.lastOrder && view.lastOrder.at >= run.startedAt ? view.lastOrder : null;
  const freeze = order?.type === "freeze" ? order : null;
  const lastPaid = Math.max(0, ...(run?.agents.map((a) => a.lastLedger ?? 0) ?? []));
  const heading = frozen ? `One signature stopped all ${view.fleetSize ?? count} wallets.` : live ? `${count} wallets are paying. Stop them.` : `Start ${count} wallets, then stop them all.`;
  const button = "w-full rounded-xl px-5 py-3.5 text-base font-semibold disabled:opacity-60";

  return (
    <section className="min-w-0 space-y-4 rounded-2xl border border-slate-700 bg-[#111622] p-4 shadow-2xl shadow-black/40 sm:p-6" data-testid="fleet-run">
      <div>
        <h2 className="text-lg font-semibold text-[#F4F1EA] sm:text-xl">{heading}</h2>
        <p className="mt-1 text-sm text-slate-400">
          {plain
            ? `Each wallet has an agent key of its own that pays ${view.paymentXlm} XLM again and again. Test money, real transactions. Then stop all ${view.fleetSize ?? count} wallets of this fleet with one signature.`
            : `Every agent key signs its own agent_spend from its own Stellar account and its own CAP-85 vault. activate_fleet_lockdown (ML-DSA-65) moves one ExternalRef, and all ${view.fleetSize ?? count} vaults answer #100 from that ledger on.`}
        </p>
      </div>
      {frozen ? (
        <button type="button" onClick={onUnfreeze} disabled={freezing} className={`${button} border border-[#10B981]/60 bg-[#10B981]/10 text-[#10B981] hover:bg-[#10B981]/20`} data-testid="fleet-unfreeze">
          {freezing ? "Signing..." : "Let them pay again"}
        </button>
      ) : live ? (
        <button type="button" onClick={onFreeze} disabled={freezing} className={`${button} bg-[#EF4444] text-white hover:bg-[#F87171]`} data-testid="fleet-freeze">
          {freezing ? "Signing and sending the order..." : `Stop all ${view.fleetSize ?? count} wallets`}
        </button>
      ) : (
        <button type="button" onClick={() => void start()} disabled={starting} className={`${button} bg-[#F59E0B] text-[#090C12] hover:bg-[#FBBF24]`} data-testid="fleet-start">
          {starting ? "Starting..." : run ? `Start the ${count} wallets again` : `Start ${count} wallets`}
        </button>
      )}
      <div aria-live="polite" className="min-h-10 text-sm text-slate-300" data-testid="fleet-status">
        {freeze && run ? (
          <>
            <strong className="text-[#F4F1EA]">
              {stopped} of {count} payments refused by their own wallet contract.
            </strong>{" "}
            {freeze.ledger !== null && lastPaid > 0 && (
              <>
                The order is in ledger {freeze.ledger.toLocaleString("en-US")}, the last payment in {lastPaid.toLocaleString("en-US")}.{" "}
              </>
            )}
            <a className="text-[#F59E0B] underline" href={txUrl(freeze.txHash)} target="_blank" rel="noreferrer">
              One transaction did it
            </a>
          </>
        ) : run && run.payments > 0 ? (
          `${run.payments} payments on Stellar Testnet in this run${live ? ", more every few seconds." : "."}`
        ) : live ? (
          "The first payments reach the ledger in about 5 seconds."
        ) : null}
        {(error ?? freezeError) && <p className="text-[#EF4444]">{error ?? freezeError}</p>}
      </div>
      <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {view.agents.map((a, i) => (
          <Tile key={a.vaultId} index={i} agent={run?.agents[i] ?? null} frozen={frozen} live={live} />
        ))}
      </ul>
    </section>
  );
}
