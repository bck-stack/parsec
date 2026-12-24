import { useEffect, useSyncExternalStore } from "react";
import { Keypair } from "@stellar/stellar-sdk";
import {
  type VaultAction,
  buildCustomVaultGovernanceMessages,
  buildVaultAction,
  bytesToHex,
  computeDeployedContractId,
  hexToBytes,
  loadPqSigning,
} from "@parsec/sdk/browser";
import type { BucketSnapshot } from "./types.js";

/**
 * The visitor's own vault: created, limited, frozen and emptied by an ML-DSA-65 key that this browser
 * makes and keeps. The live agent of the page is the vault's agent, so a visitor can write to it and
 * watch their own limits hold. One store, because the first screen and the deploy tab show the same
 * vault; it survives a reload of this tab and nothing else.
 */
export interface OwnVault {
  contractId: string;
  /** 32-byte ML-DSA-65 seed. It never leaves this browser unless the visitor downloads it. */
  guardianSeedHex: string;
  guardianPkHashHex: string;
  agent: string;
  /** Key of an agent the visitor runs elsewhere, made here and registered next to the page's own agent. */
  ownAgentSecret?: string;
  payees: string[];
  perTxUsd: number;
  dailyUsd: number;
  nonce: string;
  frozen: boolean;
  buckets: BucketSnapshot | null;
  /** Newest first: what this key ordered, each with its transaction. */
  log: Array<{ label: string; txHash: string; explorerUrl: string }>;
}

export interface DeployParams {
  deployer: string | null;
  networkPassphrase: string;
  xlmSacId: string;
  limits: { maxPerTxUsd: number; maxDailyUsd: number; maxAllowlist: number; perIpPerHour: number; globalPerDay: number };
  enabled: boolean;
}

export type Busy = "create" | "connect_agent" | VaultAction["type"] | null;

interface Store {
  vault: OwnVault | null;
  params: DeployParams | null;
  busy: Busy;
  error: string | null;
}

const STORAGE_KEY = "parsec-own-vault";
const POLICY_DAYS = 30;
const ALG = "ml-dsa-65";

function saved(): OwnVault | null {
  try {
    return JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? "null") as OwnVault | null;
  } catch {
    return null;
  }
}

let store: Store = { vault: saved(), params: null, busy: null, error: null };
const listeners = new Set<() => void>();

function update(patch: Partial<Store>) {
  store = { ...store, ...patch };
  if ("vault" in patch) {
    try {
      if (store.vault) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(store.vault));
      else sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // Private windows can refuse storage; the vault then lives until the page closes.
    }
  }
  for (const l of listeners) l();
}

const patchVault = (patch: Partial<OwnVault>) => store.vault && update({ vault: { ...store.vault, ...patch } });

async function postJson<T>(url: string, body: unknown): Promise<{ res: Response; body: T & { error?: string } }> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { res, body: (await res.json()) as T & { error?: string } };
}

const policyOf = (v: { agent: string; payees: string[]; perTxUsd: number; dailyUsd: number }, expiresAt: bigint) => ({
  agent: v.agent,
  dailyUsdCapE7: BigInt(Math.round(v.dailyUsd * 1e7)),
  perTxUsdCapE7: BigInt(Math.round(v.perTxUsd * 1e7)),
  minIntervalSecs: 0n,
  allowlist: v.payees,
  expiresAt,
  revoked: false,
  keySigns: true,
});
const policyEnd = () => BigInt(Math.floor(Date.now() / 1000) + POLICY_DAYS * 86_400);

/** Why the API would refuse these limits, or null. */
export function limitsProblem(l: { perTxUsd: number; dailyUsd: number }, max: DeployParams["limits"]): string | null {
  if (!(l.perTxUsd > 0 && l.perTxUsd <= max.maxPerTxUsd)) return `The limit for one payment must be between $0 and $${max.maxPerTxUsd}`;
  if (!(l.dailyUsd >= l.perTxUsd && l.dailyUsd <= max.maxDailyUsd)) return `The 24-hour limit must be between the limit for one payment and $${max.maxDailyUsd}`;
  return null;
}

async function run(busy: Exclude<Busy, null>, job: () => Promise<void>) {
  if (store.busy) return;
  update({ busy, error: null });
  try {
    await job();
  } catch (err) {
    update({ error: err instanceof Error ? err.message : "That did not work" });
  } finally {
    update({ busy: null });
  }
}

export function createVault(input: { perTxUsd: number; dailyUsd: number; payees: string[] }) {
  return run("create", async () => {
    const { params } = store;
    if (!params?.deployer) throw new Error("This API cannot deploy vaults");
    const problem = limitsProblem(input, params.limits);
    if (problem) throw new Error(problem);
    if (input.payees.some((p) => !/^[GC][A-Z2-7]{55}$/.test(p))) throw new Error("The approved payee must be a G... or C... Stellar address");
    const info = (await (await fetch("/api/agent")).json()) as { agentPublicKey?: string | null };
    if (!info.agentPublicKey) throw new Error("The live agent is not running on this API");

    const { generatePqKeypair, signPqAction } = await loadPqSigning();
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const guardian = generatePqKeypair(ALG, seed);
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const { networkPassphrase, xlmSacId } = params;
    const contractId = computeDeployedContractId({ deployer: params.deployer, salt, networkPassphrase });
    const expiresAt = policyEnd();
    const wanted = { ...input, agent: info.agentPublicKey };
    const msgs = buildCustomVaultGovernanceMessages({ networkPassphrase, contractId, policy: policyOf(wanted, expiresAt), xlmSacId });
    const sign = (m: Uint8Array) => bytesToHex(signPqAction(guardian.secretKey, ALG, m).signature);
    const { res, body } = await postJson<{ contractId: string; txs: OwnVault["log"] }>("/api/vaults/deploy-custom", {
      saltHex: bytesToHex(salt),
      contractId,
      guardianPublicKeyHex: bytesToHex(guardian.publicKey),
      perTxUsd: input.perTxUsd,
      dailyUsd: input.dailyUsd,
      agent: wanted.agent,
      allowlist: input.payees,
      expiresAt: expiresAt.toString(),
      setAgentSigHex: sign(msgs.setAgentMessage),
      registerTokenSigHex: sign(msgs.registerTokenMessage),
    });
    if (!res.ok) throw new Error(body.error ?? `The deploy failed (HTTP ${res.status})`);
    update({
      vault: {
        ...wanted,
        contractId,
        guardianSeedHex: bytesToHex(seed),
        guardianPkHashHex: guardian.pkHashHex,
        nonce: "2",
        frozen: false,
        buckets: null,
        log: [...body.txs].reverse(),
      },
    });
    await refreshVault();
  });
}

/** Reads balances, limits and the next nonce back from the contract. */
export async function refreshVault() {
  const v = store.vault;
  if (!v) return;
  const res = await fetch(`/api/vaults/custom/${v.contractId}?agent=${v.agent}`).catch(() => null);
  if (!res?.ok) return;
  const seen = (await res.json()) as {
    pqNonce: string | null;
    frozen: boolean | null;
    buckets: BucketSnapshot | null;
    policy: { perTxUsd: number; dailyUsd: number } | null;
  };
  patchVault({
    buckets: seen.buckets ?? v.buckets,
    ...(seen.pqNonce !== null ? { nonce: seen.pqNonce } : {}),
    ...(seen.frozen !== null ? { frozen: seen.frozen } : {}),
    ...(seen.policy ? { perTxUsd: seen.policy.perTxUsd, dailyUsd: seen.policy.dailyUsd } : {}),
  });
}

export type VaultOrder =
  | { type: "freeze" }
  | { type: "unfreeze" }
  | { type: "set_limits"; perTxUsd: number; dailyUsd: number }
  | { type: "withdraw"; to: string; amountStroops: string };

const ORDER_LABEL: Record<VaultOrder["type"], string> = {
  freeze: "Frozen",
  unfreeze: "Unfrozen",
  set_limits: "New limits",
  withdraw: "Savings sent",
};

/** Orders the guardian key signs in this browser. New limits hold for every agent of the vault. */
export function orderVault(order: VaultOrder) {
  return run(order.type, async () => {
    await submitOrder(order);
    const own = store.vault?.ownAgentSecret;
    if (order.type === "set_limits" && own) await submitOrder(order, Keypair.fromSecret(own).publicKey());
  });
}

/** Makes a key for an agent the visitor runs somewhere else and registers it with the vault's limits. */
export function connectOwnAgent() {
  return run("connect_agent", async () => {
    if (!store.vault) throw new Error("Create a wallet first");
    const { perTxUsd, dailyUsd } = store.vault;
    const agent = Keypair.random();
    await submitOrder({ type: "set_limits", perTxUsd, dailyUsd }, agent.publicKey(), "Your agent connected");
    patchVault({ ownAgentSecret: agent.secret() });
  });
}

/** Signs one order and hands it to the API to submit. */
async function submitOrder(order: VaultOrder, forAgent?: string, label = ORDER_LABEL[order.type]) {
  const { vault, params } = store;
  if (!vault || !params) throw new Error("Create a wallet first");
  const agent = forAgent ?? vault.agent;
  if (order.type === "set_limits") {
    const problem = limitsProblem(order, params.limits);
    if (problem) throw new Error(problem);
  }
  if (order.type === "withdraw" && !/^[GC][A-Z2-7]{55}$/.test(order.to)) throw new Error("Enter the G... or C... address that should receive the money");
  const { generatePqKeypair, signPqAction } = await loadPqSigning();
  const guardian = generatePqKeypair(ALG, hexToBytes(vault.guardianSeedHex));
  const expiresAt = policyEnd();
  let action: VaultAction;
  let sent: unknown = { type: order.type };
  if (order.type === "set_limits") {
    const { perTxUsd, dailyUsd } = order;
    action = { type: "set_limits", policy: policyOf({ ...vault, agent, perTxUsd, dailyUsd }, expiresAt) };
    sent = { type: "set_limits", perTxUsd, dailyUsd, agent, allowlist: vault.payees, expiresAt: expiresAt.toString() };
  } else if (order.type === "withdraw") {
    action = { type: "withdraw", to: order.to, tokenId: params.xlmSacId, bucket: "ColdPq", amountStroops: BigInt(order.amountStroops) };
    sent = { type: "withdraw", to: order.to, bucket: "ColdPq", amountStroops: order.amountStroops };
  } else {
    action = order;
  }
  const send = (nonce: string) => {
    const { message } = buildVaultAction({ networkPassphrase: params.networkPassphrase, contractId: vault.contractId, nonce: BigInt(nonce), action });
    return postJson<{ txHash: string; explorerUrl: string; nextNonce: string; nonce?: string }>(`/api/vaults/custom/${vault.contractId}/actions`, {
      nonce,
      guardianPublicKeyHex: bytesToHex(guardian.publicKey),
      signatureHex: bytesToHex(signPqAction(guardian.secretKey, ALG, message).signature),
      action: sent,
    });
  };
  let { res, body } = await send(vault.nonce);
  // Another tab, or an answer that got lost, moved the vault on: sign again for the nonce it is at.
  if (res.status === 409 && body.nonce) ({ res, body } = await send(body.nonce));
  if (!res.ok) throw new Error(body.error ?? `The vault refused (HTTP ${res.status})`);
  patchVault({
    nonce: body.nextNonce,
    log: [{ label, txHash: body.txHash, explorerUrl: body.explorerUrl }, ...vault.log].slice(0, 12),
    ...(order.type === "freeze" ? { frozen: true } : {}),
    ...(order.type === "unfreeze" ? { frozen: false } : {}),
    ...(order.type === "set_limits" ? { perTxUsd: order.perTxUsd, dailyUsd: order.dailyUsd } : {}),
  });
  if (order.type === "withdraw") await refreshVault();
}

export const setVaultBuckets = (buckets: BucketSnapshot | null | undefined) => buckets && patchVault({ buckets });
export const forgetVault = () => update({ vault: null, error: null });

/** The guardian key as a file. `recovery/parsec-recovery.html` signs with the same seed, offline. */
export function downloadVaultKey(v: OwnVault) {
  const text = JSON.stringify({ vault: v.contractId, algorithm: ALG, guardianSeedHex: v.guardianSeedHex, guardianPkHashHex: v.guardianPkHashHex, nextPqNonce: Number(v.nonce) }, null, 2);
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `parsec-vault-${v.contractId.slice(0, 8)}-key.json`;
  a.click();
  URL.revokeObjectURL(url);
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export function useOwnVault(): Store {
  const s = useSyncExternalStore(subscribe, () => store);
  useEffect(() => {
    if (store.params) return;
    fetch("/api/vaults/deploy-custom")
      .then((r) => (r.ok ? (r.json() as Promise<DeployParams>) : null))
      .then((params) => update({ params }))
      .catch(() => undefined);
  }, []);
  return s;
}
