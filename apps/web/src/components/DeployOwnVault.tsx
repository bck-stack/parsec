import { useEffect, useState } from "react";
import type { UiMode } from "../copy.js";
import { SPLIT_PRESETS, type SplitPresetId } from "@parsec/sdk/browser";
import { restoreKey } from "../keyFile.js";
import { createVault, useOwnVault } from "../ownVault.js";
import type { ParsecState } from "../types.js";
import { OwnVaultCard, RestoreKey } from "./OwnVaultCard.js";
import { plainDecimal } from "../format";

const FIELD = "mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-sm text-[#F4F1EA]";

/**
 * The visitor's own vault with every choice open: limits and approved payee. The first screen makes
 * the same vault with small defaults (see `ownVault.ts`), and both show the same card afterwards.
 */
export function DeployOwnVault({ state, mode }: { state: ParsecState | null; mode: UiMode }) {
  const plain = mode === "plain";
  const { owner, vault, params, busy, step, error } = useOwnVault();
  const [perTxUsd, setPerTxUsd] = useState("1");
  const [dailyUsd, setDailyUsd] = useState("5");
  const [payee, setPayee] = useState("");
  const [split, setSplit] = useState<SplitPresetId>("conservative");

  useEffect(() => {
    setPayee((r) => r || state?.merchantPublicKey || "");
  }, [state?.merchantPublicKey]);

  if (owner && vault) return <OwnVaultCard owner={owner} vault={vault} mode={mode} supplier={state?.merchantPublicKey ?? null} />;

  return (
    <div className="space-y-4 text-sm" data-testid="deploy-own-vault">
      <p className="leading-relaxed text-slate-400">
        {plain
          ? "Your browser makes a quantum-safe owner key that only you hold. You choose the dollar limits, the live agent of this page pays from your wallet, and the contract holds it to them."
          : "Your browser generates an ML-DSA-65 guardian, derives the contract ID from a random salt, and signs the agent policy, XLM, USDC and the reconciler for nonces 0 to 3. The API checks every FIPS 204 signature before it spends a fee. parsec-batch then deploys a kill switch and a parsec-treasury wired to the live price guard, runs the signed orders and pays in 20 test XLM and 0.5 test USDC, all in one transaction."}
      </p>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void createVault({ perTxUsd: Number(plainDecimal(perTxUsd)), dailyUsd: Number(plainDecimal(dailyUsd)), payees: [payee.trim()], split });
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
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
            <input value={payee} onChange={(e) => setPayee(e.target.value)} placeholder="G..., C... or M..." className={`${FIELD} mono-tabular`} />
          </label>
          <label className="block text-xs text-slate-400">
            Of every deposit
            <select value={split} onChange={(e) => setSplit(e.target.value as SplitPresetId)} className={FIELD} data-testid="own-split-choice">
              {Object.values(SPLIT_PRESETS).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.coldBps / 100}% savings, {s.reserveBps / 100}% locked, {s.hotBps / 100}% agent
                </option>
              ))}
            </select>
          </label>
        </div>
        <button type="submit" disabled={busy !== null || !params?.enabled} className="rounded-lg bg-[#F59E0B] px-4 py-2 font-semibold text-[#0B0E14] disabled:opacity-50">
          {busy === "create" ? (step ?? "Signing and opening...") : plain ? "Create my wallet" : "Generate ML-DSA-65 key & deploy"}
        </button>
      </form>
      {params && !params.enabled && <p className="text-slate-400">Self-service deploys are disabled on this API (no fee payer configured).</p>}
      {error && <p className="text-[#EF4444]">{error}</p>}
      <RestoreKey onText={(text) => void restoreKey(text)}>{busy === "restore" ? "Looking for your wallets..." : "I have a key file from before"}</RestoreKey>
    </div>
  );
}
