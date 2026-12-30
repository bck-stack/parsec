import { type Groth16Proof, type HiddenLimits, type ShownLimits, encodeProof, hiddenLimitsInputs, hiddenLimitsRoot, limitsToShow } from "@parsec/sdk/browser";
import circuitUrl from "@parsec/sdk/zk/limits.wasm?url";
import keyUrl from "@parsec/sdk/zk/limits.zkey?url";
import { type Asset, type OwnVault, hiddenLimitsOf, nowDoing, postJson, refreshVault, run } from "./ownVault.js";

/** Refusals that a proof about hidden limits can end. */
export const CAN_PROVE = new Set([13, 14, 36]);

let files: Promise<ArrayBuffer[]> | null = null;
const load = async (url: string) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`The prover did not load (${res.status}). Try again.`);
  return res.arrayBuffer();
};
/** The circuit and its proving key, about 2 MB on the way. Fetched once. */
export function loadProver(): Promise<ArrayBuffer[]> {
  files ??= Promise.all([circuitUrl, keyUrl].map(load));
  files.catch(() => (files = null));
  return files;
}

/** Proves away from the page's own thread that the hidden limits allow `to` at least `shown`. */
async function prove(limits: HiddenLimits, to: string, shown: ShownLimits): Promise<{ a: string; b: string; c: string }> {
  const [circuit, key] = await loadProver();
  const worker = new Worker(new URL("./limits.worker.ts", import.meta.url), { type: "module", name: "limits-prover" });
  try {
    const proof = await new Promise<Groth16Proof>((resolve, reject) => {
      worker.onmessage = (e: MessageEvent<{ proof?: Groth16Proof; error?: string }>) => (e.data.proof ? resolve(e.data.proof) : reject(new Error(e.data.error)));
      worker.onerror = (e) => reject(new Error(e.message || "The prover stopped."));
      worker.postMessage({ inputs: hiddenLimitsInputs(limits, to, shown), circuit, key });
    });
    return encodeProof(proof);
  } finally {
    worker.terminate();
  }
}

/** What would have to be shown for this payment. Null when the hidden rules do not allow it, so no proof exists. */
export function showable(vault: OwnVault, payment: { to: string; asset: Asset; amount: string }, xlmUsd: number | null | undefined): ShownLimits | null {
  if (!vault.hidden || !vault.payees.includes(payment.to) || (payment.asset === "XLM" && !xlmUsd)) return null;
  const e7 = (usd: number) => BigInt(Math.ceil(usd * 1e7));
  try {
    return limitsToShow(hiddenLimitsOf(vault), e7(Number(payment.amount) * (payment.asset === "XLM" ? xlmUsd! : 1)), e7(vault.spentUsd ?? 0));
  } catch {
    return null;
  }
}

/** Why no proof can be made for a payment the wallet refused. Null when one can, or when that is not known. */
export function whyNotShowable(vault: OwnVault, payment: { to: string; asset: Asset; amount: string }, xlmUsd: number | null | undefined): string | null {
  if (!vault.hidden || (payment.asset === "XLM" && !xlmUsd)) return null;
  if (!vault.payees.includes(payment.to)) return "that address is not on the list you hid";
  return showable(vault, payment, xlmUsd) ? null : `it is over the limits you hid: $${vault.perTxUsd} for one payment, $${vault.dailyUsd} in 24 hours`;
}

/** Shows on the ledger that the hidden rules allow `to`. True when the contract accepted the proof. */
export function showLimits(vault: OwnVault, to: string, shown: ShownLimits): Promise<boolean> {
  return run("prove_limits", async () => {
    nowDoing("Making the proof in this browser...");
    const limits = hiddenLimitsOf(vault);
    const proof = await prove(limits, to, shown);
    nowDoing("The contract checks the proof...");
    const { res, body } = await postJson("/api/hidden-limits", {
      rootHex: hiddenLimitsRoot(limits),
      to,
      perPaymentUsdE7: shown.perPaymentUsdE7.toString(),
      perDayUsdE7: shown.perDayUsdE7.toString(),
      proof,
    });
    if (!res.ok) throw new Error(body.error ?? `The proof was not accepted (HTTP ${res.status})`);
    await refreshVault(vault.contractId);
  });
}
