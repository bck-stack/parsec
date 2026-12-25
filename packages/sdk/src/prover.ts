import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Address, Keypair } from "@stellar/stellar-sdk";
import { groth16 } from "snarkjs";
import { type HiddenLimits, type ShownLimits, encodeProof, hiddenLimitsInputs, hiddenLimitsRoot, limitsToShow, showLimitsArgs } from "./hidden-limits.js";
import { invokeAs } from "./invoke.js";
import { bytesToHex } from "./pq-payloads.js";
import { ParsecRpcClient } from "./rpc-client.js";

/**
 * Proofs about hidden limits in Node. A module of its own (`@parsec/sdk/prover`), because browsers load
 * the circuit and its key differently and most users of the SDK need neither.
 */
const file = async (name: string) => new Uint8Array(await readFile(fileURLToPath(new URL(`../zk/${name}`, import.meta.url))));

/** Proves that `limits` allow `to` at least `shown`, without showing the list or the limits. About a second. */
export async function proveHiddenLimits(limits: HiddenLimits, to: string, shown: ShownLimits): Promise<{ a: string; b: string; c: string }> {
  const [circuit, key] = await Promise.all([file("limits.wasm"), file("limits.zkey")]);
  // One thread, so that no worker keeps the process alive afterwards.
  const { proof } = await groth16.fullProve(hiddenLimitsInputs(limits, to, shown), circuit, key, undefined, undefined, { singleThread: true });
  return encodeProof(proof);
}

/**
 * Shows the wallet's hidden limits for one payment, from the agent's own account: reads from the ledger
 * what the agent has spent today and what the payment is worth, proves no more than that, and hands the
 * proof to `parsec-hidden-limits`.
 */
export async function showHiddenLimits(p: {
  vaultId: string;
  agentSecret: string;
  limits: HiddenLimits;
  transfer: { asset: string; payTo: string; amount: string };
  rpcUrl: string;
  networkPassphrase: string;
}): Promise<{ txHash: string; shown: ShownLimits }> {
  const agent = Keypair.fromSecret(p.agentSecret);
  const client = new ParsecRpcClient({ rpcUrl: p.rpcUrl, networkPassphrase: p.networkPassphrase });
  const who = [Address.fromString(agent.publicKey()).toScVal()];
  const view = <T>(method: string, args = who) => client.readContractView<T>(p.vaultId, method, args);
  const [policy, spent, symbol, state] = await Promise.all([
    view<{ hidden: [string, string?, Uint8Array?] } | null>("get_agent_policy"),
    view<bigint>("get_agent_daily_spend"),
    view<string | null>("get_token_symbol", [Address.fromString(p.transfer.asset).toScVal()]),
    view<{ price_guard: string }>("get_state", []),
  ]);
  const [kind, contract, root] = policy?.hidden ?? [];
  if (kind !== "Yes" || !contract || !root) throw new Error("This wallet has no hidden limits for this agent");
  const rootHex = hiddenLimitsRoot(p.limits);
  if (rootHex !== bytesToHex(new Uint8Array(root))) throw new Error("The owner has changed the hidden limits since. Copy the agent's settings again");
  if (!symbol) throw new Error("The wallet does not know this token");
  const guard = new ParsecRpcClient({ rpcUrl: p.rpcUrl, networkPassphrase: p.networkPassphrase, priceGuardId: String(state.price_guard) });
  const { price_e7 } = await guard.getGuardedPriceE7(symbol);
  // Rounded up, as the wallet does it.
  const usdE7 = (BigInt(p.transfer.amount) * BigInt(price_e7) + 9_999_999n) / 10_000_000n;
  const shown = limitsToShow(p.limits, usdE7, BigInt(spent));
  const proof = await proveHiddenLimits(p.limits, p.transfer.payTo, shown);
  const { txHash } = await invokeAs(client.server, agent, p.networkPassphrase, { contract: String(contract), method: "show", args: showLimitsArgs(rootHex, p.transfer.payTo, shown, proof), errors: "HiddenLimitsError" });
  return { txHash, shown };
}
