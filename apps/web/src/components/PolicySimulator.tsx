import { useState } from "react";
import { friendlyBlockNote } from "../errors.js";
import { formatInt } from "../format.js";
import type { SimulateSpendResult } from "../types.js";

const PRESETS: Array<[number, string]> = [
  [2, "2 XLM (within $1 cap)"],
  [20, "20 XLM (over $1 cap)"],
];

interface PolicySimulatorProps {
  xlmPriceUsd: number | null;
}

/** Live Soroban simulation of Vault Alpha `agent_spend` for a custom amount and recipient. */
export function PolicySimulator({ xlmPriceUsd }: PolicySimulatorProps) {
  const [amount, setAmount] = useState("2");
  const [recipient, setRecipient] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SimulateSpendResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const amountXlm = Number(amount);
  const amountValid = Number.isFinite(amountXlm) && amountXlm > 0 && amountXlm <= 1_000_000;
  const previewUsd = amountValid && xlmPriceUsd !== null ? amountXlm * xlmPriceUsd : null;

  const simulate = async () => {
    if (!amountValid) {
      setError("Amount must be greater than 0 and at most 1,000,000 XLM.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/demo/simulate-spend", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          amountXlm,
          ...(recipient.trim() ? { recipient: recipient.trim() } : {}),
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.error || "Spend simulation failed");
      }
      setResult(body as SimulateSpendResult);
    } catch (err) {
      setResult(null);
      setError(err instanceof Error ? err.message : "Spend simulation failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-[9rem_1fr]">
        <label className="block text-xs text-slate-400">
          Amount (XLM)
          <input
            type="number"
            min="0"
            step="any"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="mono-tabular mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-sm text-[#F4F1EA] focus:border-[#F59E0B] focus:outline-none"
          />
        </label>
        <label className="block text-xs text-slate-400">
          Recipient (optional, G... or C...)
          <input
            type="text"
            value={recipient}
            placeholder="Default: sponsor account (allowlisted)"
            onChange={(e) => setRecipient(e.target.value)}
            className="mono-tabular mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-xs text-[#F4F1EA] placeholder:text-slate-400 focus:border-[#F59E0B] focus:outline-none"
          />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {PRESETS.map(([xlm, label]) => (
          <button
            key={xlm}
            type="button"
            onClick={() => setAmount(String(xlm))}
            className={`whitespace-nowrap rounded-full border px-3 py-1 text-[11px] font-medium ${
              amount === String(xlm)
                ? "border-[#F59E0B]/60 bg-[#F59E0B]/15 text-[#F59E0B]"
                : "border-slate-700 bg-[#090C12] text-slate-300 hover:border-slate-500"
            }`}
          >
            {label}
          </button>
        ))}
        <span className="mono-tabular ml-auto whitespace-nowrap text-[11px] text-slate-400">
          {previewUsd !== null ? `~$${previewUsd.toFixed(4)} of $1.00 cap` : "live price unavailable"}
        </span>
      </div>
      <button
        type="button"
        disabled={busy || !amountValid}
        onClick={() => void simulate()}
        className="rounded-lg bg-[#F59E0B] px-4 py-2 text-xs font-semibold text-[#090C12] hover:bg-[#F59E0B]/90 disabled:opacity-50"
      >
        {busy ? "Simulating on Soroban..." : "Simulate on Soroban"}
      </button>
      {error && (
        <div className="rounded-lg border border-[#EF4444]/40 bg-[#EF4444]/10 p-3 text-xs text-[#EF4444]">{error}</div>
      )}
      {result && (
        <div
          className={`space-y-1.5 rounded-lg border p-3 text-xs ${
            result.allowed ? "border-[#10B981]/40 bg-[#10B981]/10" : "border-[#EF4444]/40 bg-[#EF4444]/10"
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className={`font-semibold ${result.allowed ? "text-[#10B981]" : "text-[#EF4444]"}`}>
              {result.allowed ? "ALLOWED ON-CHAIN" : "BLOCKED ON-CHAIN"}
            </span>
            <span className="mono-tabular text-[#F4F1EA]">
              {result.allowed
                ? `$${(result.estimatedUsd ?? 0).toFixed(4)} SEP-40 (usd_e7 ${formatInt(result.usdE7)})`
                : `${result.errorName} (${result.errorCode.replace("ContractError ", "")})`}
            </span>
          </div>
          <div className="mono-tabular text-slate-400">
            agent_spend {result.amountXlm} XLM ({formatInt(result.stroops)} stroops) · cap $
            {result.capUsd.toFixed(2)} per tx
            {!result.allowed && result.estimatedUsd !== null
              ? ` · live quote ~$${result.estimatedUsd.toFixed(4)}`
              : ""}
          </div>
          {!result.allowed && friendlyBlockNote(result.errorName) && (
            <p data-testid="spend-block-note" className="text-slate-300">
              {friendlyBlockNote(result.errorName)}
            </p>
          )}
          {!result.allowed && (
            <pre className="mono-tabular max-h-24 overflow-auto whitespace-pre-wrap rounded bg-[#090C12] p-2 text-[10px] text-slate-400">
              {result.diagnostic}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
