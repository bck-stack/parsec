import { useMemo, useState } from "react";
import { buildPqWithdrawPayloadHash, bytesToHex, encodeSubAccountAddress, isValidMuxedContract } from "@parsec/sdk/browser";
import { COPY, type UiMode } from "../copy.js";
import type { BucketSnapshot, ParsecState } from "../types.js";
import { WaterfallBar } from "./WaterfallBar.js";
import { ErrorNote, Panel, TxLink } from "./ui.js";

/** A deposit to a W... address, and the file that still withdraws when this site is gone. */
export function VaultFilesTab({ state, mode, refresh }: { state: ParsecState | null; mode: UiMode; refresh: () => Promise<void> }) {
  const copy = COPY[mode];
  const plainMode = mode === "plain";
  const lockdownActive = Boolean(state?.fleet?.lockdownActive);
  const [typedContract, setStudioContract] = useState<string | null>(null);
  const studioContract = typedContract ?? state?.contracts.treasuryVaults[0] ?? "";
  const [studioId, setStudioId] = useState("4021");
  const [depositStroops, setDepositStroops] = useState("10000000");
  const [depositBusy, setDepositBusy] = useState(false);
  const [depositResult, setDepositResult] = useState<{
    txHash: string;
    explorerUrl: string;
    subAccountW: string;
    buckets: BucketSnapshot;
  } | null>(null);
  const [depositError, setDepositError] = useState<string | null>(null);
  const [parity, setParity] = useState<{ localHex: string; onChainHex: string; match: boolean } | null>(null);
  const [parityError, setParityError] = useState<string | null>(null);

  const generatedW = useMemo(() => {
    if (!studioContract || !studioId) return "";
    try {
      return encodeSubAccountAddress(studioContract, studioId);
    } catch {
      return "Invalid contract ID or 64-bit unsigned integer";
    }
  }, [studioContract, studioId]);

  const executeMuxedDeposit = async () => {
    setDepositBusy(true);
    setDepositError(null);
    try {
      const res = await fetch("/api/demo/deposit-muxed", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ muxedId: studioId, amountStroops: depositStroops }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.error || "Deposit failed");
      }
      setDepositResult(body);
      await refresh();
    } catch (err) {
      setDepositError(err instanceof Error ? err.message : "Deposit failed");
    } finally {
      setDepositBusy(false);
    }
  };

  const withdrawProof = state?.proofs?.pqWithdraw;
  const recoveryCliProof = state?.proofs?.pqWithdrawRecoveryCli;

  const verifyRecoveryParity = () => {
    setParityError(null);
    setParity(null);
    try {
      if (!withdrawProof?.withdrawParams || !withdrawProof.payloadHashHex) {
        throw new Error("No recorded pq_withdraw proof with payload parameters in deployments/testnet.json.");
      }
      const localHex = bytesToHex(buildPqWithdrawPayloadHash(withdrawProof.withdrawParams));
      setParity({
        localHex,
        onChainHex: withdrawProof.payloadHashHex,
        match: localHex === withdrawProof.payloadHashHex,
      });
    } catch (err) {
      setParityError(err instanceof Error ? err.message : "Parity check failed");
    }
  };

  return (
    <section className="grid gap-6 lg:grid-cols-2">
      <Panel title={copy.panels.deposit}>
        <label className="block text-xs text-slate-400">
          Treasury contract (C...)
          <input
            type="text"
            value={studioContract}
            onChange={(e) => setStudioContract(e.target.value)}
            className="mono-tabular mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-xs"
          />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs text-slate-400">
            64-bit sub-account ID
            <input
              type="text"
              value={studioId}
              onChange={(e) => setStudioId(e.target.value)}
              className="mono-tabular mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-xs"
            />
          </label>
          <label className="block text-xs text-slate-400">
            Deposit (stroops)
            <input
              type="text"
              value={depositStroops}
              onChange={(e) => setDepositStroops(e.target.value)}
              className="mono-tabular mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-xs"
            />
          </label>
        </div>
        <div className="space-y-1 rounded-lg bg-[#090C12] p-3 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-slate-400">Derived W... address</span>
            <span className={isValidMuxedContract(generatedW) ? "text-[#10B981]" : "text-[#EF4444]"}>
              {isValidMuxedContract(generatedW) ? (plainMode ? "VALID ADDRESS" : "VALID CAP-84") : "INVALID"}
            </span>
          </div>
          <div className="mono-tabular break-all text-[#F59E0B]">{generatedW}</div>
        </div>
        <button
          type="button"
          disabled={depositBusy || !isValidMuxedContract(generatedW) || lockdownActive}
          onClick={() => void executeMuxedDeposit()}
          className="rounded-lg bg-[#F59E0B] px-4 py-2 text-xs font-semibold text-[#090C12] hover:bg-[#F59E0B]/90 disabled:opacity-40"
        >
          {depositBusy ? "Depositing..." : "Live deposit_muxed -> 70/20/10 split"}
        </button>
        {lockdownActive && (
          <p className="text-xs text-[#EF4444]">Deposits are disabled while the fleet runs the lockdown image.</p>
        )}
        <ErrorNote message={depositError} />
        {depositResult && (
          <div className="space-y-2 rounded-lg border border-[#10B981]/40 bg-[#10B981]/10 p-3">
            <TxLink label="deposit_muxed" hash={depositResult.txHash} url={depositResult.explorerUrl} />
            <WaterfallBar buckets={depositResult.buckets} compact />
          </div>
        )}
      </Panel>

      <Panel title={copy.panels.recovery}>
        <p className="text-xs text-slate-400">
          If this interface disappears, the self-contained{" "}
          <code className="mono-tabular text-slate-200">parsec-recovery.html</code> opens via{" "}
          <code className="mono-tabular text-slate-200">file://</code> with zero CDNs and signs{" "}
          <code className="mono-tabular text-[#F59E0B]">pq_withdraw</code> or{" "}
          <code className="mono-tabular text-[#F59E0B]">pq_detach_from_fleet</code> with ML-DSA-44/65/87,
          then prints the exact <code className="mono-tabular">stellar contract invoke</code> command.
        </p>
        <div className="flex flex-wrap gap-3">
          <a
            href="/api/recovery-html"
            className="rounded-lg border border-[#F59E0B]/60 bg-[#F59E0B]/15 px-4 py-2 text-xs font-semibold text-[#F59E0B] hover:bg-[#F59E0B]/25"
          >
            Download Offline Recovery (0 CDN)
          </a>
          <button
            type="button"
            onClick={verifyRecoveryParity}
            className="rounded-lg border border-slate-600 bg-[#090C12] px-4 py-2 text-xs font-semibold text-slate-200 hover:border-[#10B981]/60"
          >
            Verify Offline Recovery Signature Parity
          </button>
        </div>
        <ErrorNote message={parityError} />
        {parity && (
          <div
            className={`space-y-1.5 rounded-lg border p-3 text-xs ${
              parity.match ? "border-[#10B981]/40 bg-[#10B981]/10" : "border-[#EF4444]/40 bg-[#EF4444]/10"
            }`}
          >
            <div className={`font-semibold ${parity.match ? "text-[#10B981]" : "text-[#EF4444]"}`}>
              {parity.match
                ? "MATCH: browser payload hash equals the hash accepted on-chain"
                : "MISMATCH: payload layouts diverge"}
            </div>
            <div className="mono-tabular break-all text-slate-400">browser: {parity.localHex}</div>
            <div className="mono-tabular break-all text-slate-400">on-chain: {parity.onChainHex}</div>
          </div>
        )}
        <div className="space-y-1.5 rounded-lg bg-[#090C12] p-3">
          {withdrawProof ? (
            <TxLink label="pq_withdraw (SDK signer)" hash={withdrawProof.txHash} url={withdrawProof.explorerUrl} />
          ) : (
            <div className="text-xs text-slate-400">No pq_withdraw proof recorded.</div>
          )}
          {recoveryCliProof && (
            <TxLink
              label="pq_withdraw (recovery HTML signer + CLI)"
              hash={recoveryCliProof.txHash}
              url={recoveryCliProof.explorerUrl}
            />
          )}
        </div>
      </Panel>
    </section>
  );
}
