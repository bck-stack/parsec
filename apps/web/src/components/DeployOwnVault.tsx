import { useEffect, useState } from "react";
import type { UiMode } from "../copy.js";
import { createVault, useOwnVault } from "../ownVault.js";
import type { ParsecState } from "../types.js";
import { OwnVaultCard } from "./OwnVaultCard.js";

const FIELD = "mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-sm text-[#F4F1EA]";

/**
 * The visitor's own vault with every choice open: limits and approved payee. The first screen makes
 * the same vault with small defaults (see `ownVault.ts`), and both show the same card afterwards.
 */
export function DeployOwnVault({ state, mode }: { state: ParsecState | null; mode: UiMode }) {
  const plain = mode === "plain";
  const { vault, params, busy, error } = useOwnVault();
  const [perTxUsd, setPerTxUsd] = useState("1");
  const [dailyUsd, setDailyUsd] = useState("5");
  const [payee, setPayee] = useState("");

  useEffect(() => {
    setPayee((r) => r || state?.merchantPublicKey || "");
  }, [state?.merchantPublicKey]);

  if (vault) return <OwnVaultCard vault={vault} mode={mode} />;

  return (
    <div className="space-y-4 text-sm" data-testid="deploy-own-vault">
      <p className="leading-relaxed text-slate-400">
        {plain
          ? "Your browser makes a quantum-safe owner key that only you hold. You choose the dollar limits, the live agent of this page pays from your wallet, and the contract holds it to them."
          : "Your browser generates an ML-DSA-65 guardian, derives the contract ID from a random salt, and signs pq_set_agent_policy (nonce 0) and pq_register_token XLM (nonce 1). The API verifies both FIPS 204 signatures before it spends any fee, deploys a normal-Wasm parsec-treasury instance wired to the live Reflector + RedStone price guard, and pays in 20 test XLM (70/20/10)."}
      </p>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void createVault({ perTxUsd: Number(perTxUsd), dailyUsd: Number(dailyUsd), payees: [payee.trim()] });
        }}
      >
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block text-xs text-slate-400">
            Limit per payment (USD)
            <input inputMode="decimal" value={perTxUsd} onChange={(e) => setPerTxUsd(e.target.value)} className={FIELD} />
          </label>
          <label className="block text-xs text-slate-400">
            Limit per 24 hours (USD)
            <input inputMode="decimal" value={dailyUsd} onChange={(e) => setDailyUsd(e.target.value)} className={FIELD} />
          </label>
          <label className="block text-xs text-slate-400">
            Approved payee
            <input value={payee} onChange={(e) => setPayee(e.target.value)} placeholder="G... or C..." className={`${FIELD} mono-tabular`} />
          </label>
        </div>
        <button type="submit" disabled={busy !== null || !params?.enabled} className="rounded-lg bg-[#F59E0B] px-4 py-2 font-semibold text-[#0B0E14] disabled:opacity-50">
          {busy === "create" ? "Signing and deploying..." : plain ? "Create my wallet" : "Generate ML-DSA-65 key & deploy"}
        </button>
      </form>
      {params && !params.enabled && <p className="text-slate-400">Self-service deploys are disabled on this API (no fee payer configured).</p>}
      {error && <p className="text-[#EF4444]">{error}</p>}
    </div>
  );
}
