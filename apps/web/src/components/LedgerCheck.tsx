import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { rpc } from "@stellar/stellar-sdk";
import { STELLAR_TESTNET, checkClaims, checkCode, horizonReader, ledgerClaims, withRpcRetry, type ClaimResult, type CodeResult, type RecordedRun } from "@parsec/sdk/browser";
import { shortHash } from "../format.js";
import type { ParsecState } from "../types.js";

const BADGE = {
  waiting: ["...", "bg-slate-500/20 text-slate-300"],
  confirmed: ["Confirmed", "bg-[#10B981]/15 text-[#10B981]"],
  wrong: ["Not so", "bg-[#EF4444]/15 text-[#EF4444]"],
  unanswered: ["No answer", "bg-[#F59E0B]/15 text-[#F59E0B]"],
} as const;

function Status({ status }: { status: keyof typeof BADGE }) {
  const [text, className] = BADGE[status];
  return <span className={`mt-px inline-block w-[4.75rem] shrink-0 rounded px-1.5 py-0.5 text-center text-[11px] font-semibold ${className}`}>{text}</span>;
}

/**
 * `/?view=check`: the visitor's own browser asks public Stellar servers about every recorded
 * transaction and hashes the contract code they return. This site supplies the claims, never an answer.
 */
export function LedgerCheck({ state, stateError, onBack }: { state: ParsecState | null; stateError: string | null; onBack: () => void }) {
  // `/api/state` carries the recorded run as it is in deployments/testnet.json.
  const run = state?.proofs?.killSwitch ? (state as unknown as RecordedRun) : null;
  const deployedAt = state?.deployedAt;
  // The state is polled, but the recorded run in it only changes with a deployment.
  const claims = useMemo(() => (run ? ledgerClaims(run) : []), [deployedAt, run === null]);
  const [results, setResults] = useState<Map<string, ClaimResult>>(new Map());
  const [code, setCode] = useState<CodeResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [seconds, setSeconds] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const ask = useCallback(async () => {
    if (!run) return;
    setBusy(true);
    setResults(new Map());
    setCode(null);
    setSeconds(null);
    setError(null);
    const started = performance.now();
    try {
      await Promise.all([
        checkCode(withRpcRetry(new rpc.Server(STELLAR_TESTNET.rpcUrl)), run).then(setCode),
        checkClaims(horizonReader(STELLAR_TESTNET.horizonUrl), claims, (r) => setResults((m) => new Map(m).set(r.claim.text + r.claim.txHash, r))),
      ]);
      setSeconds((performance.now() - started) / 1000);
    } catch (e) {
      setError(`Stellar's server gave no answer (${e instanceof Error ? e.message : String(e)}). Ask again in a moment.`);
    } finally {
      setBusy(false);
    }
  }, [claims, run]);

  const started = useRef(false);
  useEffect(() => {
    if (!run || started.current) return;
    started.current = true;
    void ask();
  }, [run, ask]);

  const all = [...results.values()];
  const count = (status: ClaimResult["status"]) => all.filter((r) => r.status === status).length;
  const wrong = count("wrong") + (code?.filter((c) => !c.ok).length ?? 0);
  const unanswered = count("unanswered");
  const refusals = claims.filter((c) => !c.expected.succeeded).length;

  return (
    <div className="space-y-5" data-testid="ledger-check">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="text-balance text-2xl font-semibold sm:text-3xl">Do not take this website's word for it</h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-300 sm:text-base">
            Your browser asks public Stellar servers about every claim below. Parsec only supplies the list, never the answers.
          </p>
        </div>
        <button type="button" onClick={onBack} className="text-sm font-medium text-[#F59E0B] underline">
          Back to the agents
        </button>
      </div>

      {!run ? (
        <p className="rounded-xl border border-slate-800 bg-[#0D111A] p-5 text-sm text-slate-300">{stateError ?? "Loading the list of claims..."}</p>
      ) : (
        <>
          <section className="rounded-2xl border border-slate-800 bg-[#0D111A] p-5 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div aria-live="polite" data-testid="ledger-check-summary" className="min-w-0 flex-1 max-sm:basis-full">
                <p className="text-3xl font-semibold leading-tight tabular-nums">
                  <span className={wrong ? "text-[#EF4444]" : "text-[#10B981]"}>{count("confirmed")}</span> of {claims.length} confirmed
                </p>
                <p className="mt-1.5 text-sm text-slate-300">
                  {wrong > 0 && `${wrong} not as claimed. `}
                  {unanswered > 0 && `${unanswered} without an answer from Stellar, ask again. `}
                  {seconds !== null && !wrong && !unanswered
                    ? `Including the ${refusals} payments that had to fail. The code that Stellar runs is the code recorded here. Asked from this browser in ${seconds.toFixed(1)} seconds.`
                    : busy && "Asking horizon-testnet.stellar.org and soroban-testnet.stellar.org..."}
                </p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void ask()}
                className="rounded-xl bg-[#F59E0B] px-4 py-2.5 text-sm font-semibold text-[#090C12] hover:bg-[#F59E0B]/90 disabled:opacity-50"
              >
                {busy ? "Asking..." : "Ask again"}
              </button>
            </div>
            {error && <p className="mt-4 rounded-lg border border-[#EF4444]/40 bg-[#EF4444]/10 p-3 text-sm text-[#EF4444]">{error}</p>}
          </section>

          {[...new Set(claims.map((c) => c.group))].map((group) => (
            <section key={group} className="rounded-2xl border border-slate-800 bg-[#0D111A] p-5 sm:p-6">
              <h2 className="text-base font-semibold sm:text-lg">{group}</h2>
              <ul className="mt-3 divide-y divide-slate-800/70 text-sm">
                {claims
                  .filter((c) => c.group === group)
                  .map((c) => {
                    const r = results.get(c.text + c.txHash);
                    return (
                      <li key={c.text + c.txHash} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-2 sm:flex-nowrap">
                        <Status status={r?.status ?? "waiting"} />
                        <span className="min-w-0 flex-1 text-slate-200 max-sm:basis-[calc(100%-5.5rem)]">
                          {c.text}
                          {r && r.problems.length > 0 && <span className="block text-[#EF4444]">{r.problems.join("; ")}</span>}
                        </span>
                        <a href={`https://stellar.expert/explorer/testnet/tx/${c.txHash}`} target="_blank" rel="noreferrer" className="mono-tabular shrink-0 text-xs text-slate-400 underline decoration-slate-600 hover:text-[#F59E0B] max-sm:ml-[5.5rem]">
                          {shortHash(c.txHash, 8, 6)}
                        </a>
                      </li>
                    );
                  })}
              </ul>
            </section>
          ))}

          {code && (
            <section className="rounded-2xl border border-slate-800 bg-[#0D111A] p-5 sm:p-6" data-testid="ledger-check-code">
              <h2 className="text-base font-semibold sm:text-lg">The code that Stellar runs, hashed in this browser</h2>
              <ul className="mt-3 divide-y divide-slate-800/70 text-sm">
                {code.map((c) => (
                  <li key={c.name} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-2 sm:flex-nowrap">
                    <Status status={c.ok ? "confirmed" : "wrong"} />
                    <span className="min-w-0 flex-1 text-slate-200">{c.name}</span>
                    <span className="mono-tabular min-w-0 break-words text-xs text-slate-400 max-sm:ml-[5.5rem] max-sm:basis-full">{c.detail}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <p className="text-sm text-slate-400">
            The same transactions without this website: <code className="mono-tabular text-slate-300">pnpm verify:live</code>
          </p>
        </>
      )}
    </div>
  );
}
