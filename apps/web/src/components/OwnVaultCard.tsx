import { useEffect, useState } from "react";
import type { UiMode } from "../copy.js";
import { contractUrl, formatXlm, shortHash } from "../format.js";
import { ConnectAgent } from "./ConnectAgent.js";
import { type OwnVault, downloadVaultKey, forgetVault, orderVault, refreshVault, useOwnVault } from "../ownVault.js";

const BUTTON = "rounded-lg border border-slate-700 px-3 py-2 text-sm font-medium text-slate-200 hover:border-slate-500 disabled:opacity-50";
const FIELD = "mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-sm text-slate-100 focus:border-[#F59E0B] focus:outline-none";

function Figure({ value, label }: { value: string; label: string }) {
  return (
    <div className="min-w-0">
      <dt className="mono-tabular text-base font-semibold text-slate-100">{value}</dt>
      <dd className="text-xs text-slate-400">{label}</dd>
    </div>
  );
}

/** Everything the owner's key can do with the vault it made: freeze, new limits, withdraw, download. */
export function OwnVaultCard({ vault, mode }: { vault: OwnVault; mode: UiMode }) {
  const plain = mode === "plain";
  const { busy, error, params } = useOwnVault();
  const [perTx, setPerTx] = useState(String(vault.perTxUsd));
  const [daily, setDaily] = useState(String(vault.dailyUsd));
  const [to, setTo] = useState("");
  const savings = BigInt(vault.buckets?.cold_pq ?? 0);
  const changed = Number(perTx) !== vault.perTxUsd || Number(daily) !== vault.dailyUsd;

  useEffect(() => {
    if (!vault.buckets) void refreshVault();
  }, [vault.contractId]);
  useEffect(() => {
    setPerTx(String(vault.perTxUsd));
    setDaily(String(vault.dailyUsd));
  }, [vault.perTxUsd, vault.dailyUsd]);

  return (
    <div className="space-y-4 rounded-xl border border-slate-700 bg-[#090C12] p-4" data-testid="own-vault">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-sm font-semibold text-[#F4F1EA]">Your wallet</span>
        <a className="mono-tabular text-xs text-[#F59E0B] underline" href={contractUrl(vault.contractId)} target="_blank" rel="noreferrer">
          {shortHash(vault.contractId, 6, 4)}
        </a>
        <span
          data-testid="own-vault-state"
          className={`rounded-md px-2 py-0.5 text-xs font-bold ${vault.frozen ? "bg-[#EF4444]/15 text-[#EF4444]" : "bg-[#10B981]/15 text-[#10B981]"}`}
        >
          {vault.frozen ? "FROZEN" : "ACTIVE"}
        </span>
      </div>
      <dl className="grid grid-cols-3 gap-3">
        <Figure value={`${formatXlm(vault.buckets?.agent_hot, 2)} XLM`} label={plain ? "the agent can spend" : "AgentHot"} />
        <Figure value={`${formatXlm(savings, 2)} XLM`} label={plain ? "savings, only your key" : "ColdPq, guardian only"} />
        <Figure value={`${formatXlm(vault.buckets?.tax_reserve, 2)} XLM`} label={plain ? "locked for a day" : "TaxReserve, 1-day timelock"} />
      </dl>
      <form
        className="grid grid-cols-2 items-end gap-3 sm:grid-cols-[1fr_1fr_auto]"
        onSubmit={(e) => {
          e.preventDefault();
          void orderVault({ type: "set_limits", perTxUsd: Number(perTx), dailyUsd: Number(daily) });
        }}
      >
        <label className="text-xs text-slate-400">
          Limit per payment, $
          <input className={FIELD} inputMode="decimal" value={perTx} onChange={(e) => setPerTx(e.target.value)} data-testid="own-limit-tx" />
        </label>
        <label className="text-xs text-slate-400">
          Limit per 24 hours, $
          <input className={FIELD} inputMode="decimal" value={daily} onChange={(e) => setDaily(e.target.value)} data-testid="own-limit-day" />
        </label>
        <button type="submit" disabled={busy !== null || !changed} className={`${BUTTON} col-span-2 sm:col-span-1`}>
          {busy === "set_limits" ? "Signing..." : "Sign new limits"}
        </button>
      </form>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy !== null} onClick={() => void orderVault({ type: vault.frozen ? "unfreeze" : "freeze" })} className={BUTTON} data-testid="own-freeze">
          {busy === "freeze" || busy === "unfreeze" ? "Signing..." : vault.frozen ? "Unfreeze the agent" : "Freeze the agent"}
        </button>
        <button type="button" onClick={() => downloadVaultKey(vault)} className={BUTTON}>
          Download my key
        </button>
      </div>
      <ConnectAgent vault={vault} mode={mode} />
      <details className="text-sm text-slate-300">
        <summary className="cursor-pointer text-sm">{plain ? "Take the savings out" : "pq_withdraw from ColdPq"}</summary>
        <div className="mt-3 space-y-2">
          <label className="block text-xs text-slate-400">
            Send {formatXlm(savings, 2)} test XLM to
            <input className={`${FIELD} mono-tabular`} value={to} onChange={(e) => setTo(e.target.value.trim())} placeholder="G... or C... address on Testnet" data-testid="own-withdraw-to" />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={busy !== null || savings === 0n || !to} onClick={() => void orderVault({ type: "withdraw", to, amountStroops: savings.toString() })} className={BUTTON}>
              {busy === "withdraw" ? "Signing..." : "Sign and send"}
            </button>
            {params?.deployer && !to && (
              <button type="button" className="text-xs text-slate-400 underline" onClick={() => setTo(params.deployer!)}>
                No Testnet account? Send it back to the one that paid it in
              </button>
            )}
          </div>
        </div>
      </details>
      {error && <p className="text-sm text-[#EF4444]">{error}</p>}
      <ul className="space-y-1 text-xs text-slate-400" data-testid="own-vault-log">
        {vault.log.slice(0, plain ? 3 : 12).map((t) => (
          <li key={t.txHash}>
            {t.label}{" "}
            <a className="mono-tabular text-slate-300 underline" href={t.explorerUrl} target="_blank" rel="noreferrer">
              {shortHash(t.txHash, 6, 4)}
            </a>
          </li>
        ))}
      </ul>
      <p className="text-xs leading-relaxed text-slate-400">
        {plain
          ? "Your key is quantum-safe and stays in this browser tab. Every button above signs with it, and the wallet checks the signature on Stellar."
          : `ML-DSA-65 guardian ${shortHash(vault.guardianPkHashHex, 8, 6)}, next nonce ${vault.nonce}. Orders are signed here (3,309-byte signature) and checked by the contract; the API only pays the fee. This vault belongs to no fleet, so only this key can freeze it.`}{" "}
        <button type="button" className="underline" onClick={() => window.confirm("Forget this wallet? Without the downloaded key nobody can take its savings out.") && forgetVault()}>
          Forget this wallet
        </button>
      </p>
    </div>
  );
}
