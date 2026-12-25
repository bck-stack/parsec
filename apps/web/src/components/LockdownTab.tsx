import { useState } from "react";
import { hash as sha256 } from "@stellar/stellar-sdk";
import { PARSEC_MLDSA_CONTEXT, buildPqActionMessage, pqKeyCommitment } from "@parsec/sdk/browser";
import { COPY, type UiMode } from "../copy.js";
import { formatInt, shortHash } from "../format.js";
import type { ParsecState } from "../types.js";
import type { FleetOrders } from "../useFleetOrder.js";
import { CpuCostComparison } from "./CpuCostComparison.js";
import { PqBenchmark } from "./PqBenchmark.js";
import { ErrorNote, Panel, TxLink } from "./ui.js";

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
const ED25519_BASELINE_FALLBACK = 820_000;

export function LockdownTab({ state, mode, orders }: { state: ParsecState | null; mode: UiMode; orders: FleetOrders }) {
  const copy = COPY[mode];
  /** Result of the local ephemeral-key ML-DSA-65 signing test (nothing is sent). */
  const [pqTest, setPqTest] = useState<{
    signingMs: number;
    verifyMs: number;
    sigBytes: number;
    pkBytes: number;
    verified: boolean;
    tamperRejected: boolean;
    paramSet: number;
    pkHashHex: string;
    actionTag: string;
  } | null>(null);
  const [pqTestBusy, setPqTestBusy] = useState(false);
  const [pqTestError, setPqTestError] = useState<string | null>(null);

  /**
   * Local proof that ML-DSA-65 signing runs in this browser: a fresh random keypair signs the
   * exact Parsec `fleet_lock` message for the live fleet manager, verifies it, and checks that a
   * one-bit tamper is rejected. The ephemeral key is not the fleet guardian; nothing is sent.
   * The ML-DSA implementation is loaded on first use, so it stays out of the main bundle.
   */
  const runBrowserPqTest = async () => {
    setPqTestBusy(true);
    setPqTestError(null);
    try {
      const { ml_dsa65 } = await import("@noble/post-quantum/ml-dsa.js");
      const seed = new Uint8Array(32);
      crypto.getRandomValues(seed);
      const kp = ml_dsa65.keygen(seed);
      const actionTag = "fleet_lock";
      const msg = buildPqActionMessage({
        networkPassphrase: TESTNET_PASSPHRASE,
        contractId: state?.contracts.fleetManagerId || "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
        actionTag,
        nonce: BigInt(state?.fleet?.pqNonce || "0"),
        payloadHash: new Uint8Array(sha256(new TextEncoder().encode("FLEET_LOCKDOWN"))),
      });
      const opts = { context: PARSEC_MLDSA_CONTEXT };
      const s0 = performance.now();
      const signature = ml_dsa65.sign(msg, kp.secretKey, opts);
      const signingMs = Number((performance.now() - s0).toFixed(2));
      const t0 = performance.now();
      const verified = ml_dsa65.verify(signature, msg, kp.publicKey, opts);
      const verifyMs = Number((performance.now() - t0).toFixed(2));
      const tampered = msg.slice();
      tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0x01;
      const tamperRejected = !ml_dsa65.verify(signature, tampered, kp.publicKey, opts);
      const commitment = pqKeyCommitment("ml-dsa-65", kp.publicKey);
      setPqTest({
        signingMs,
        verifyMs,
        sigBytes: signature.length,
        pkBytes: kp.publicKey.length,
        verified,
        tamperRejected,
        paramSet: commitment.paramSet,
        pkHashHex: commitment.pkHashHex,
        actionTag,
      });
    } catch (err) {
      setPqTestError(err instanceof Error ? err.message : "ML-DSA-65 signing test failed");
    } finally {
      setPqTestBusy(false);
    }
  };

  const mldsaCpu = orders.result?.cpuInstructions || state?.mldsaLockdownCpuInstructions || 0;
  const mldsaSource = orders.result?.cpuInstructions
    ? `live ${orders.result.action === "restore" ? "restore_fleet_normal" : "activate_fleet_lockdown"} simulation`
    : "recorded activate_fleet_lockdown deployment proof";
  const ed25519Baseline = state?.ed25519BaselineCpu ?? ED25519_BASELINE_FALLBACK;

  return (
    <section className="grid gap-6 lg:grid-cols-2">
      <Panel title={copy.panels.freeze}>
        <p className="text-xs text-slate-400">
          Normal upgrades need an ML-DSA signature, an explicit{" "}
          <code className="mono-tabular text-slate-200">FleetUpgradeProposed</code> event and a timelock.
          Emergency lockdown repoints the shared{" "}
          <code className="mono-tabular text-slate-200">ExternalRef</code> to the pre-registered{" "}
          <code className="mono-tabular text-[#F59E0B]">parsec_lockdown_wasm</code> in one ledger, O(1)
          for every vault in the fleet.
        </p>
        <p className="text-[11px] leading-relaxed text-slate-400">
          The shared demo fleet&apos;s guardian key is held by the API server, not shipped to browsers, so
          visitors cannot rotate the guardian, withdraw, or propose upgrades. The API signs only{" "}
          <code className="mono-tabular text-slate-200">fleet_lock</code> and{" "}
          <code className="mono-tabular text-slate-200">fleet_rest</code> and restores a lockdown after 60 seconds.
        </p>
        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            disabled={orders.busy || orders.lockdownActive}
            onClick={() => void orders.stop()}
            className="rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-semibold text-white hover:bg-[#EF4444]/90 disabled:opacity-40"
          >
            {orders.busy && !orders.lockdownActive ? "Signing and broadcasting..." : `Lock All ${state?.fleet?.fleetSize ?? state?.fleetSize ?? 3} Vaults (1 Ledger)`}
          </button>
          <button
            type="button"
            disabled={orders.busy || !orders.lockdownActive}
            onClick={() => void orders.restore()}
            className="rounded-lg border border-[#10B981]/60 bg-[#10B981]/15 px-4 py-2 text-xs font-semibold text-[#10B981] hover:bg-[#10B981]/25 disabled:opacity-40"
          >
            {orders.busy && orders.lockdownActive ? "Restoring..." : "Restore Normal Fleet"}
          </button>
        </div>
        {orders.lockdownActive && (
          <div className="rounded-lg border border-[#F59E0B]/40 bg-[#F59E0B]/10 p-3 text-xs text-[#F4F1EA]">
            <div className="font-semibold text-[#F59E0B]">Shared demo safeguard</div>
            <p className="mt-1 text-slate-300">
              {orders.autoRestoreAt
                ? `This lockdown used the server-held demo guardian key, so the server signs restore_fleet_normal automatically at ${new Date(orders.autoRestoreAt).toLocaleTimeString()}. Restore now with the button above to cancel the timer.`
                : "The fleet is frozen. Use Restore Normal Fleet above. A lockdown signed with the server-held demo guardian key is also restored by the server 60 seconds later, so the next visitor never finds a frozen demo."}
            </p>
          </div>
        )}
        <ErrorNote message={orders.error} />
        {orders.result && (
          <div className="space-y-2 rounded-lg bg-[#090C12] p-3 text-xs">
            <div className="flex justify-between gap-3">
              <span className="text-slate-400">Signed by</span>
              <span className="mono-tabular text-slate-200">{orders.result.signedBy}</span>
            </div>
            <TxLink
              label={orders.result.action === "restore" ? "restore_fleet_normal" : "activate_fleet_lockdown"}
              hash={orders.result.txHash}
              url={orders.result.explorerUrl}
            />
          </div>
        )}
        <div className="space-y-2 border-t border-slate-800 pt-3">
          <button
            type="button"
            disabled={pqTestBusy}
            onClick={() => void runBrowserPqTest()}
            className="rounded-lg border border-[#F59E0B]/60 bg-[#F59E0B]/10 px-4 py-2 text-xs font-semibold text-[#F59E0B] hover:bg-[#F59E0B]/20 disabled:opacity-40"
          >
            {pqTestBusy ? "Signing..." : "Test Browser ML-DSA-65 Signing (Local Ephemeral Key)"}
          </button>
          <p className="text-[11px] text-slate-400">
            Generates a fresh ML-DSA-65 keypair in this browser, signs the Parsec fleet_lock payload, verifies it
            locally and checks that a one-bit tamper is rejected. Nothing is sent and the key is not the fleet guardian.
          </p>
          <ErrorNote message={pqTestError} />
          {pqTest && (
            <div className="grid grid-cols-2 gap-3 rounded-lg bg-[#090C12] p-3 text-xs">
              <div>
                <div className="text-slate-400">Browser sign latency</div>
                <div className="mono-tabular text-sm font-semibold text-[#F59E0B]">{pqTest.signingMs} ms</div>
              </div>
              <div>
                <div className="text-slate-400">Signature / public key</div>
                <div className="mono-tabular text-sm font-semibold">
                  {formatInt(pqTest.sigBytes)} B / {formatInt(pqTest.pkBytes)} B
                </div>
              </div>
              <div>
                <div className="text-slate-400">Local verify ({pqTest.verifyMs} ms)</div>
                <div className={`mono-tabular text-sm font-semibold ${pqTest.verified ? "text-[#10B981]" : "text-[#EF4444]"}`}>
                  {pqTest.verified ? "VALID" : "INVALID"}
                </div>
              </div>
              <div>
                <div className="text-slate-400">Tampered message</div>
                <div className={`mono-tabular text-sm font-semibold ${pqTest.tamperRejected ? "text-[#10B981]" : "text-[#EF4444]"}`}>
                  {pqTest.tamperRejected ? "REJECTED" : "ACCEPTED"}
                </div>
              </div>
              <div className="col-span-2">
                <div className="text-slate-400">
                  On-chain commitment format (param_set {pqTest.paramSet}, pk_hash = SHA-256(pk), action {pqTest.actionTag})
                </div>
                <div className="mono-tabular break-all text-slate-200">{pqTest.pkHashHex}</div>
              </div>
            </div>
          )}
        </div>
      </Panel>

      <div className="min-w-0 space-y-6">
        <Panel title={copy.panels.pqCost}>
          <CpuCostComparison mldsaCpu={mldsaCpu} mldsaSource={mldsaSource} ed25519BaselineCpu={ed25519Baseline} />
          <div className="space-y-1 text-xs text-slate-400">
            <div className="flex justify-between">
              <span>Fleet guardian nonce</span>
              <span className="mono-tabular text-slate-200">{state?.fleet?.pqNonce ?? "-"}</span>
            </div>
            <div className="flex justify-between">
              <span>Normal image</span>
              <span className="mono-tabular text-slate-200">{shortHash(state?.fleet?.normalWasmHash, 10, 8)}</span>
            </div>
            <div className="flex justify-between">
              <span>Lockdown image</span>
              <span className="mono-tabular text-slate-200">{shortHash(state?.fleet?.lockdownWasmHash, 10, 8)}</span>
            </div>
          </div>
          <p className="text-xs text-slate-400">
            After locking, run the Post-Lockdown preset in Tab 1 ({copy.tabs.redteam[0].replace(/^1\. /, "")}) to see LockdownError #100 live.
          </p>
        </Panel>
        <Panel title={copy.panels.bench}>
          <PqBenchmark />
        </Panel>
      </div>
    </section>
  );
}
