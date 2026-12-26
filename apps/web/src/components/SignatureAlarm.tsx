import { useCallback, useEffect, useState } from "react";
import { Keypair } from "@stellar/stellar-sdk";
import { ALARM_SENTENCE, bytesToHex, nobodysKeys, signDrill } from "@parsec/sdk/browser";
import type { UiMode } from "../copy.js";
import { contractUrl, formatInt, shortHash, txUrl } from "../format.js";

interface Alarm {
  contractId: string;
  ed25519Hex: string;
  p256Hex: string;
  raisedAt: number | null;
  latestLedger: number;
  reward: Array<{ code: string; amount: number }>;
}
interface Drill extends Alarm {
  vaultId: string;
  quietAt: number | null;
  drillLedgers: number;
  trialXlm: number;
  payment: { allowed: boolean; errorName: string } | null;
}

const PASSPHRASE = "Test SDF Network ; September 2015";
const SECONDS_PER_LEDGER = 5;
const CARD = "rounded-2xl border border-slate-800 bg-[#0D111A] p-5 sm:p-6";

function KeyRow({ name, onLedger, made }: { name: string; onLedger: string; made: { hex: string; count: number } }) {
  const same = onLedger === made.hex;
  return (
    <li className="space-y-1 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-medium text-slate-200">{name}</span>
        <span className={`text-sm font-semibold ${same ? "text-[#10B981]" : "text-[#EF4444]"}`}>{same ? "Same key, made here again" : "Not the key of the sentence"}</span>
      </div>
      <p className="mono-tabular break-all text-xs text-slate-400">{onLedger}</p>
      <p className="text-xs text-slate-400">Try number {made.count + 1} was the first hash that is a point of the curve.</p>
    </li>
  );
}

/** `/?view=alarm`: two keys nobody has, and what happens on the day somebody signs with one. */
export function SignatureAlarm({ mode = "plain", onBack }: { mode?: UiMode; onBack: () => void }) {
  const plain = mode === "plain";
  const [alarm, setAlarm] = useState<(Alarm & { drill: Drill | null }) | null>(null);
  const [made] = useState(nobodysKeys);
  const [busy, setBusy] = useState(false);
  const [drillStep, setDrillStep] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [raisedTx, setRaisedTx] = useState<string | null>(null);

  useEffect(() => {
    if (!busy) {
      setElapsed(0);
      return;
    }
    const t0 = Date.now();
    const t = setInterval(() => setElapsed(Math.round((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(t);
  }, [busy]);

  const load = useCallback(async () => {
    const res = await fetch("/api/alarm");
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    setAlarm(body);
  }, []);
  const drillOn = alarm?.drill?.raisedAt != null;
  useEffect(() => {
    const again = () => void load().catch((e: Error) => setError(e.message));
    again();
    if (!drillOn) return;
    const t = setInterval(again, 6_000);
    return () => clearInterval(t);
  }, [load, drillOn]);

  const drill = alarm?.drill ?? null;
  const raise = async () => {
    if (!drill) return;
    setBusy(true);
    setError(null);
    try {
      // The drill pays no reward, so any address may be the finder.
      setDrillStep("1/3 Signing with the drill key in this browser");
      const finder = Keypair.random().publicKey();
      const signatureHex = bytesToHex(signDrill({ networkPassphrase: PASSPHRASE, contractId: drill.contractId, finder }));
      setDrillStep("2/3 Sending the alarm transaction to Stellar Testnet");
      const res = await fetch("/api/alarm/drill", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ finder, signatureHex }) });
      const body = await res.json();
      if (!res.ok && res.status !== 409) throw new Error(body.error ?? `HTTP ${res.status}`);
      if (body.txHash) setRaisedTx(body.txHash);
      setDrillStep("3/3 Checking whether the wallet now refuses payments");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "The drill did not go through");
    } finally {
      setBusy(false);
      setDrillStep(null);
    }
  };

  return (
    <div className="space-y-5" data-testid="signature-alarm">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="text-balance text-2xl font-semibold sm:text-3xl">The day somebody breaks the signatures</h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-300 sm:text-base">
            Agents sign with Ed25519 or P-256. A quantum computer could forge both, and its owner would not say so. This contract names two keys that nobody has. A valid signature under one of them means the method is broken: it
            stops every agent behind the contract at once and pays whoever brought it. The owner's own key is ML-DSA, so the owner still decides.
          </p>
        </div>
        <button type="button" onClick={onBack} className="text-sm font-medium text-[#F59E0B] underline">
          Back to the agents
        </button>
      </div>

      {error && (
        <p role="alert" className="rounded-lg border border-[#EF4444]/40 bg-[#EF4444]/10 p-3 text-sm text-[#EF4444]">
          {error}
        </p>
      )}
      {!alarm && !error && <p className="text-sm text-slate-400">Reading the contract on Stellar...</p>}

      {alarm && (
        <section className={CARD}>
          <h2 className="text-lg font-semibold">
            {alarm.raisedAt === null ? <span className="text-[#10B981]">Quiet.</span> : <span className="text-[#EF4444]">Raised in ledger {formatInt(alarm.raisedAt)}.</span>}{" "}
            {alarm.reward.length > 0 && `${alarm.reward.map((r) => `${r.amount.toLocaleString("en-US")} test ${r.code}`).join(" and ")} for the finder.`}
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-300">
            Nobody has the private keys, because the public keys were not made from any. They are hashes of the sentence "{ALARM_SENTENCE}", counted up until one is a point of the curve. Your browser has just done that again:
          </p>
          <ul className="mt-2 divide-y divide-slate-800/70 text-sm">
            <KeyRow name="Ed25519" onLedger={alarm.ed25519Hex} made={made.ed25519} />
            <KeyRow name="P-256" onLedger={alarm.p256Hex} made={made.p256} />
          </ul>
          <p className="mt-2 text-sm text-slate-400">
            Anybody can add to the reward: send XLM or USDC to{" "}
            <a className="mono-tabular text-[#F59E0B] underline" href={contractUrl(alarm.contractId)} target="_blank" rel="noreferrer">
              {shortHash(alarm.contractId, 6, 6)}
            </a>
            . It has no administrator, so only a finder ever gets it out.
          </p>
        </section>
      )}

      {drill && (
        <section className={CARD} data-testid="alarm-drill">
          <h2 className="text-lg font-semibold">Hold a drill</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-300">
            The same code again, with a key that everybody has, and a wallet that asks it before it pays. Your browser signs, the contract checks the signature, and the drill falls quiet by itself after about{" "}
            {Math.round((drill.drillLedgers * SECONDS_PER_LEDGER) / 60)} minutes.
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-3">
            <button type="button" disabled={busy || drillOn} onClick={() => void raise()} data-testid="raise-drill" className="rounded-xl bg-[#EF4444] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#EF4444]/90 disabled:opacity-50">
              {busy ? (drillStep ?? "Raising the alarm...") : drillOn ? "The drill is on" : "Sign with the drill key"}
            </button>
            <p className="min-w-0 text-sm text-slate-200" aria-live="polite" data-testid="drill-payment">
              A payment of {drill.trialXlm} XLM from the wallet would be{" "}
              {drill.payment === null ? "..." : drill.payment.allowed ? <strong className="text-[#10B981]">allowed</strong> : <strong className="text-[#EF4444]">refused</strong>}
              {drill.payment && !drill.payment.allowed && (
                plain ? (
                  <span className="text-slate-400"> because the alarm stopped the wallet</span>
                ) : (
                  <span className="mono-tabular text-xs text-slate-400"> {drill.payment.errorName}</span>
                )
              )}
            </p>
          </div>
          {busy && drillStep && (
            <p className="mt-2 text-xs text-slate-300" aria-live="polite" data-testid="drill-step">
              {drillStep} ({elapsed} s)
            </p>
          )}
          {drillOn && drill.quietAt !== null && <p className="mt-3 text-sm text-slate-400">Quiet again in ledger {formatInt(drill.quietAt)}, now at {formatInt(drill.latestLedger)}.</p>}
          {raisedTx && (
            <a className="mt-3 inline-block text-sm text-[#F59E0B] underline" href={txUrl(raisedTx)} target="_blank" rel="noreferrer">
              See the transaction
            </a>
          )}
        </section>
      )}
    </div>
  );
}
