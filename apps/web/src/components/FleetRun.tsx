import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { UiMode } from "../copy.js";
import { txUrl } from "../format.js";
import recordedRun from "../recorded-run.json";
import { LedgerGrid, type FleetMark, type FleetOrderMark } from "./LedgerGrid.js";

interface FleetAgent {
  vaultId: string;
  agent: string;
  paid: number;
  lastTxHash: string | null;
  lastLedger: number | null;
  refusal: { code: number; name: string; txHash: string | null } | null;
  marks: FleetMark[];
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
/** A replayed ledger takes a tenth of a real one. */
const REPLAY_MS = 480;
const LIVE_SITE = "https://parsec-treasury.onrender.com";

const RECORDED = recordedRun as { at: string; order: { txHash: string; ledger: number }; wallets: Array<{ vaultId: string; marks: FleetMark[] }> };
const RECORDED_MARKS = RECORDED.wallets.flatMap((w) => w.marks);
const RECORDED_ORDER: FleetOrderMark = { type: "freeze", ...RECORDED.order };
const RECORDED_ORDERS = [RECORDED_ORDER];
const RECORDED_FIRST = Math.min(...RECORDED_MARKS.map((m) => m.ledger));
const RECORDED_LAST = Math.max(RECORDED_ORDER.ledger, ...RECORDED_MARKS.map((m) => m.ledger));
export const RECORDED_PAYMENTS = RECORDED_MARKS.filter((m) => m.paid).length;

const calm = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** A real run from the ledger, so that the first screen shows a stop before anyone presses a button. */
function RecordedRun() {
  const [upTo, setUpTo] = useState(() => (calm() ? RECORDED_LAST : RECORDED_FIRST));
  const done = upTo >= RECORDED_LAST;
  useEffect(() => {
    if (done) return;
    const t = setTimeout(() => setUpTo((l) => l + 1), REPLAY_MS);
    return () => clearTimeout(t);
  }, [upTo, done]);
  const stopped = upTo >= RECORDED_ORDER.ledger;
  const rows = RECORDED.wallets.map((w, i) => {
    const seen = w.marks.filter((m) => m.ledger <= upTo);
    return { name: `Wallet ${i + 1}`, marks: w.marks, result: stopped ? "stopped" : `${seen.filter((m) => m.paid).length} paid`, refused: stopped };
  });
  return (
    <div data-testid="fleet-recorded">
      <LedgerGrid rows={rows} orders={RECORDED_ORDERS} upTo={upTo} label={`Recorded run: ${RECORDED_PAYMENTS} payments by ${rows.length} wallets, then one signature, then no payment`} />
      <p className="mt-3 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm text-slate-400">
        <span>
          Recorded on Stellar Testnet, {new Date(RECORDED.at).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })}. Every green cell is a payment you can open.
        </span>
        {!calm() && (
          // It keeps its place while the run plays, so nothing below it moves when it appears.
          <button type="button" className={`font-semibold text-slate-200 underline underline-offset-4 hover:text-white ${done ? "" : "invisible"}`} onClick={() => setUpTo(RECORDED_FIRST)} data-testid="fleet-replay">
            Play it again
          </button>
        )}
      </p>
    </div>
  );
}

/**
 * One order for many wallets. Before a run it replays one from the ledger. Then several keys pay at the
 * same moment from their own fleet vaults, and one signed order stops the whole fleet. An API that does not
 * hold those keys keeps the replay and links to the site that does.
 */
export function FleetRun({
  mode,
  frozen,
  freezing,
  freezeError,
  onFreeze,
  onUnfreeze,
}: {
  mode: UiMode;
  frozen: boolean;
  freezing: boolean;
  freezeError: string | null;
  onFreeze: () => void;
  onUnfreeze: () => void;
}) {
  const plain = mode === "plain";
  const [view, setView] = useState<FleetView | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The visitor saw this run live. A finished run of somebody else does not replace the recorded one. */
  const [watched, setWatched] = useState(false);
  /** Orders of the shown run. The API keeps the latest only. */
  const [earlier, setEarlier] = useState<{ startedAt?: string; orders: FleetOrderMark[] }>({ orders: [] });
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
    setWatched(true);
    const t = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(t);
  }, [live, load]);

  const startedAt = run?.startedAt;
  const latest = view?.lastOrder;
  const orders = useMemo(() => {
    const seen = earlier.startedAt === startedAt ? earlier.orders : [];
    if (!latest || latest.ledger === null || !startedAt || latest.at < startedAt || seen.some((o) => o.txHash === latest.txHash)) return seen;
    return [...seen, { type: latest.type, txHash: latest.txHash, ledger: latest.ledger }];
  }, [earlier, latest?.txHash, startedAt]);
  useEffect(() => {
    if (orders.length > 0) setEarlier((e) => (e.orders === orders ? e : { startedAt, orders }));
  }, [orders, startedAt]);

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

  const count = view?.agents.length || RECORDED.wallets.length;
  const fleet = view?.fleetSize ?? count;
  const shown = run && (live || watched || frozen) ? run : null;
  const stopped = shown?.agents.filter((a) => a.refusal).length ?? 0;
  const order = shown && view?.lastOrder && view.lastOrder.at >= shown.startedAt ? view.lastOrder : null;
  const freeze = order?.type === "freeze" ? order : null;
  const lastPaid = Math.max(0, ...(shown?.agents.map((a) => a.lastLedger ?? 0) ?? []));
  const button = "inline-flex min-h-12 w-full items-center justify-center rounded-lg px-7 py-3 text-base font-semibold disabled:opacity-60 sm:w-auto";

  return (
    <section className="rounded-2xl border border-slate-800 bg-[#0D111A] p-4 sm:p-6" data-testid="fleet-run">
      <div className="flex flex-wrap items-end justify-between gap-x-12 gap-y-4">
        <div className="min-w-0 max-w-2xl flex-1 basis-80">
          <h2 className="text-xl font-semibold text-[#F4F1EA] sm:text-2xl">{view ? `${fleet} wallets, one signature` : "Fleet wallets, one signature"}</h2>
          <p className="mt-1.5 text-sm leading-relaxed text-slate-300 sm:text-base" data-testid="fleet-intro">
            {plain
              ? `The order costs the same for one wallet or for ${view ? fleet : "the whole fleet"}, because every wallet reads the same entry on the ledger. Here ${count} of them pay in a plain loop, without a model; the others make no payments and only show that size does not matter. The demo's own key signs the stop.`
              : `activate_fleet_lockdown (ML-DSA-65) moves one CAP-85 ExternalRef that all ${view ? fleet : "fleet"} vaults run their code through. ${count} of them pay in a scripted loop here, the others make no payments; the API's demo guardian signs.`}
          </p>
        </div>
        <div className="shrink-0">
          <div>
            {view && !view.enabled ? (
              <a className={`${button} bg-[#F59E0B] text-[#090C12] hover:bg-[#FBBF24]`} href={LIVE_SITE} target="_blank" rel="noreferrer" data-testid="fleet-elsewhere">
                Run it on the live site
              </a>
            ) : frozen ? (
              <button type="button" onClick={onUnfreeze} disabled={freezing} className={`${button} border border-[#10B981]/60 bg-[#10B981]/10 text-[#10B981] hover:bg-[#10B981]/20`} data-testid="fleet-unfreeze">
                {freezing ? "Signing..." : "Let them pay again"}
              </button>
            ) : live ? (
              <button type="button" onClick={onFreeze} disabled={freezing} className={`${button} bg-[#EF4444] text-white hover:bg-[#F87171]`} data-testid="fleet-freeze">
                {freezing ? "Signing and sending the order..." : `Stop all ${fleet} wallets`}
              </button>
            ) : (
              <button type="button" onClick={() => void start()} disabled={starting || !view} className={`${button} bg-[#F59E0B] text-[#090C12] hover:bg-[#FBBF24]`} data-testid="fleet-start">
                {starting ? "Starting..." : watched ? `Start the ${count} wallets again` : `Start ${count} wallets and stop them`}
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="mt-5 border-t border-slate-800 pt-4">
        <div aria-live="polite" className="mb-1 min-h-6 text-sm text-slate-300 sm:text-base" data-testid="fleet-status">
          {freeze && shown ? (
            <>
              <strong className="text-[#F4F1EA]">
                {stopped} of {count} payments refused by their own wallet contract.
              </strong>{" "}
              {freeze.ledger !== null && lastPaid > 0 && (
                <>
                  The order is in ledger {freeze.ledger.toLocaleString("en-US")}, the last payment in {lastPaid.toLocaleString("en-US")}.{" "}
                </>
              )}
              <a className="whitespace-nowrap text-[#F59E0B] underline" href={txUrl(freeze.txHash)} target="_blank" rel="noreferrer">
                One transaction did it
              </a>
            </>
          ) : frozen ? (
            `One signature has stopped all ${fleet} wallets.`
          ) : shown && shown.payments > 0 ? (
            `${shown.payments} payments on Stellar Testnet in this run${live ? ". Stop them whenever you like." : "."}`
          ) : live ? (
            "The first payments reach the ledger in about 5 seconds."
          ) : (
            <>
              <strong className="text-[#F4F1EA]">{RECORDED.wallets.length} wallets pay at the same time. One signature later, none does.</strong>
            </>
          )}
          {(error ?? freezeError) && <p className="text-[#EF4444]">{error ?? freezeError}</p>}
        </div>
        {shown ? (
          <>
            <LedgerGrid
              rows={shown.agents.map((a, i) => ({ name: `Wallet ${i + 1}`, marks: a.marks, result: a.refusal ? `Refused #${a.refusal.code}` : `${a.paid} paid`, refused: Boolean(a.refusal) }))}
              orders={orders}
              label={`${shown.payments} payments by ${count} wallets in this run`}
            />
            <p className="mt-3 text-sm text-slate-400">
              {plain
                ? `Each wallet has an agent key of its own that pays ${view!.paymentXlm} XLM again and again. Test money, real transactions: open any green cell.`
                : `Every agent key signs its own agent_spend from its own Stellar account and its own CAP-85 vault. activate_fleet_lockdown (ML-DSA-65) moves one ExternalRef, and all ${fleet} vaults answer #100 from that ledger on.`}
            </p>
          </>
        ) : (
          <RecordedRun />
        )}
      </div>
    </section>
  );
}
