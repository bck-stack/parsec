import { useState } from "react";
import type { UiMode } from "../copy.js";
import type { ParsecState } from "../types.js";
import { contractUrl, formatXlm, shortHash } from "../format.js";

interface X402ArenaProps {
  state: ParsecState | null;
  mode: UiMode;
}

/** Decoded x402 v2 `PAYMENT-REQUIRED` header (base64 JSON). */
interface PaymentRequiredView {
  x402Version: number;
  resource?: { url?: string; description?: string };
  accepts: Array<{ scheme: string; network: string; asset: string; amount: string; payTo: string; maxTimeoutSeconds: number }>;
}

export interface X402ProofView {
  label?: string;
  txHash?: string;
  explorerUrl?: string;
  payer?: string;
  payTo?: string;
  amountStroops?: string;
  agentHotBeforeStroops?: string;
  agentHotAfterStroops?: string;
  coldPqStroops?: string;
  taxReserveStroops?: string;
  blocked?: Record<string, { amountStroops?: string; payTo?: string; contractError?: string; facilitatorReason?: string; txHash?: string; explorerUrl?: string }>;
}

function decodeHeader(value: string | null): PaymentRequiredView | null {
  if (!value) return null;
  try {
    return JSON.parse(atob(value)) as PaymentRequiredView;
  } catch {
    return null;
  }
}

/**
 * Live x402 Attack Arena: fetches real `402 Payment Required` challenges from
 * `POST /api/x402/agent-service` (0.05 XLM vs a prompt-injected 20 XLM) and shows the recorded
 * Proof #14: the paid call settled from the normal-Wasm Parsec vault, the 20 XLM and attacker-payee
 * attempts blocked by the vault's own `__check_auth`.
 */
export function X402Arena({ state, mode }: X402ArenaProps) {
  const plain = mode === "plain";
  const [busy, setBusy] = useState<string | null>(null);
  const [quotes, setQuotes] = useState<Record<string, PaymentRequiredView | null>>({});
  const [error, setError] = useState<string | null>(null);
  const proof = (state?.proofs?.x402AgentPayment ?? null) as X402ProofView | null;

  const fetchQuote = async (key: string, units: number) => {
    setBusy(key);
    setError(null);
    try {
      const res = await fetch("/api/x402/agent-service", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ units }),
      });
      if (res.status !== 402) throw new Error(`Expected HTTP 402, got ${res.status}`);
      setQuotes((q) => ({ ...q, [key]: decodeHeader(res.headers.get("PAYMENT-REQUIRED")) }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "x402 request failed");
    } finally {
      setBusy(null);
    }
  };

  const blocked = proof?.blocked ?? {};
  const hotDelta =
    proof?.agentHotBeforeStroops && proof.agentHotAfterStroops
      ? BigInt(proof.agentHotBeforeStroops) - BigInt(proof.agentHotAfterStroops)
      : null;

  return (
    <div className="space-y-3 text-xs" data-testid="x402-arena">
      <p className="leading-relaxed text-slate-400">
        {plain
          ? "A paid API asks the agent for money with a standard HTTP 402. The wallet itself decides: 0.05 XLM to the approved shop goes through, a tricked agent paying 20 XLM or a stranger is refused by the contract before any coin moves."
          : "Real x402 v2 (exact, stellar:testnet): PAYMENT-REQUIRED from @x402/stellar, a CAP-71 delegated XLM SAC.transfer signed by the agent for the normal-Wasm Parsec vault, verified and fee-sponsored by the @x402/stellar facilitator. The vault's __check_auth enforces the merchant-only allowlist and the $1/tx cap (Reflector + RedStone quorum 2) and debits AgentHot."}
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => void fetchQuote("ok", 1)}
          className="rounded-lg border border-[#10B981]/50 bg-[#10B981]/10 px-3 py-1.5 font-semibold text-[#10B981] disabled:opacity-50"
        >
          {busy === "ok" ? "Requesting..." : "Get 402 quote: 0.05 XLM service"}
        </button>
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => void fetchQuote("inject", 400)}
          className="rounded-lg border border-[#EF4444]/50 bg-[#EF4444]/10 px-3 py-1.5 font-semibold text-[#EF4444] disabled:opacity-50"
        >
          {busy === "inject" ? "Requesting..." : "Prompt-injected quote: 20 XLM"}
        </button>
      </div>
      {error && <p className="text-[#EF4444]">{error}</p>}
      {Object.entries(quotes).map(([key, q]) =>
        q ? (
          <div key={key} className="rounded-lg bg-[#090C12] p-3">
            <div className="mb-1 font-semibold text-[#F4F1EA]">
              HTTP 402 · PAYMENT-REQUIRED (x402 v{q.x402Version}) {key === "inject" ? "· injected" : ""}
            </div>
            {q.accepts.map((a, i) => (
              <div key={i} className="mono-tabular grid grid-cols-2 gap-x-3 text-slate-300">
                <span className="text-slate-400">scheme / network</span>
                <span>
                  {a.scheme} / {a.network}
                </span>
                <span className="text-slate-400">amount</span>
                <span>{formatXlm(a.amount)} XLM</span>
                <span className="text-slate-400">payTo (merchant)</span>
                <span>{shortHash(a.payTo, 6, 6)}</span>
                <span className="text-slate-400">asset</span>
                <span>{shortHash(a.asset, 6, 6)}</span>
              </div>
            ))}
            <p className="mt-1 text-[11px] text-slate-400">
              {key === "inject"
                ? "The same flow with 20 XLM: the vault's __check_auth rejects it with #13 PerTxCapExceeded (see Proof #14 below)."
                : "The agent signs this as a CAP-71 delegate of the vault; the facilitator settles it on Testnet."}
            </p>
          </div>
        ) : null
      )}
      <div className="rounded-lg border border-slate-800 p-3">
        <div className="mb-1.5 font-semibold text-[#F4F1EA]">Proof #14 (live Testnet)</div>
        {proof?.txHash ? (
          <ul className="space-y-1 text-slate-300">
            <li>
              <span className="text-[#10B981]">SUCCESS</span> {formatXlm(proof.amountStroops)} XLM ·{" "}
              {proof.payer ? (
                <a className="mono-tabular underline" href={contractUrl(proof.payer)} target="_blank" rel="noreferrer">
                  vault {shortHash(proof.payer, 5, 4)}
                </a>
              ) : null}{" "}
              → merchant {shortHash(proof.payTo, 5, 4)} ·{" "}
              <a className="mono-tabular text-[#F59E0B] underline" href={proof.explorerUrl} target="_blank" rel="noreferrer">
                {shortHash(proof.txHash, 8, 6)}
              </a>
            </li>
            {hotDelta !== null && (
              <li className="text-slate-400">
                AgentHot -{formatXlm(hotDelta.toString())} XLM; ColdPq {formatXlm(proof.coldPqStroops)} and TaxReserve{" "}
                {formatXlm(proof.taxReserveStroops)} XLM untouched
              </li>
            )}
            {Object.entries(blocked).map(([k, b]) => (
              <li key={k}>
                <span className="text-[#EF4444]">BLOCKED</span>{" "}
                {k === "overCap" ? `prompt-injected ${formatXlm(b.amountStroops)} XLM` : `${formatXlm(b.amountStroops)} XLM to attacker ${shortHash(b.payTo, 5, 4)}`}{" "}
                · <span className="mono-tabular">{b.contractError}</span>
                {b.txHash && (
                  <>
                    {" · "}
                    <a className="mono-tabular text-[#F59E0B] underline" href={b.explorerUrl} target="_blank" rel="noreferrer">
                      {shortHash(b.txHash, 8, 6)}
                    </a>
                  </>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-slate-400">
            Not recorded yet. Run <code className="mono-tabular">node scripts/prove-x402-agent.mjs</code>.
          </p>
        )}
      </div>
    </div>
  );
}
