import { useEffect, useSyncExternalStore } from "react";
import { Keypair } from "@stellar/stellar-sdk";
import {
  type HiddenLimits,
  type SplitPresetId,
  type SwitchAction,
  type VaultAction,
  buildOpeningOrders,
  buildSwitchAction,
  buildVaultAction,
  bytesToHex,
  computeDeployedContractId,
  hiddenLimitsRoot,
  hexToBytes,
  loadPqSigning,
  newLimitsSalt,
  payeeOrders,
  withPayee,
} from "@parsec/sdk/browser";
import { cardHash, newCardSecret } from "./stopCard.js";
import type { BucketSnapshot } from "./types.js";

export type Asset = "XLM" | "USDC";

/** One wallet contract of the visitor. */
export interface OwnVault {
  contractId: string;
  agent: string;
  /** Key of an agent the visitor runs elsewhere, made here and registered next to the page's own agent. */
  ownAgentSecret?: string;
  /** `G...` or `C...`, or `M...` for one customer number of an account. */
  payees: string[];
  /** What its agent does on the first page (`team.ts`). */
  job?: "buyer" | "prices" | "invoices";
  perTxUsd: number;
  dailyUsd: number;
  /** XLM of the savings set aside for whoever hands in the leaked key of the connected agent. */
  rewardXlm?: number;
  /** How each deposit is divided between savings, reserve and agent. */
  split?: SplitPresetId;
  /** The same as the contract says, in basis points. The owner's signatures do not cover it, so the page compares. */
  splitOnLedger?: { coldBps: number; reserveBps: number; hotBps: number } | null;
  /** The ledger holds only this root. Payees, limits and salt stay in this browser. */
  hidden?: { rootHex: string; saltHex: string } | null;
  /** What the agent spent in the last 24 hours. */
  spentUsd?: number;
  nonce: string;
  frozen: boolean;
  buckets: BucketSnapshot | null;
  usdcBuckets: BucketSnapshot | null;
}

export interface SwitchView {
  contractId: string;
  nonce: string;
  frozen: boolean;
  /** The card was used, so letting the agents work again makes a new one. */
  stoppedByCard?: boolean;
  /** One 24-hour cap over all wallets; null without one. */
  sharedCap?: { capUsd: number; spentUsd: number } | null;
}

/**
 * The visitor as an owner: one ML-DSA-65 key that this browser makes and keeps, the wallets it opened,
 * and the one kill switch all of them follow. The first screen and the deploy tab show the same store.
 */
export interface Owner {
  /** 32-byte ML-DSA-65 seed. It never leaves this browser unless the visitor downloads it. */
  seedHex: string;
  pkHashHex: string;
  killSwitch: SwitchView;
  /** Secret on the stop card. Whoever has it can stop the agents and do nothing else. */
  cardSecretHex?: string;
  vaults: OwnVault[];
  /** The server uses the stop card by itself after a few refused payments. Missing while that is off. */
  autoStop?: { refused: number; limit: number; stop: { txHash: string; explorerUrl: string; refused: number } | null };
  /** Contract ID of the wallet on screen. */
  selected: string;
  /** Newest first: what this key ordered, each with its transaction. */
  log: Array<{ label: string; txHash: string; explorerUrl: string }>;
  /** The latest order to the switch, with its place on the ledger. */
  lastOrder?: { type: "freeze" | "unfreeze"; ledger: number; txHash: string };
}

export interface DeployParams {
  deployer: string | null;
  networkPassphrase: string;
  xlmSacId: string;
  usdcSacId: string;
  stopCardId?: string | null;
  hiddenLimitsId?: string | null;
  /** Dollars per XLM, from the price guard. */
  xlmUsd?: number | null;
  limits: { maxPerTxUsd: number; maxDailyUsd: number; maxAllowlist: number; perIpPerHour: number; globalPerDay: number };
  enabled: boolean;
}

export type Busy = "create" | "hide_rules" | "prove_limits" | "connect_agent" | "set_payees" | "test_xlm" | "collect" | "restore" | "auto_stop" | VaultAction["type"] | SwitchAction["type"] | null;

interface Store {
  owner: Owner | null;
  /** The selected wallet of `owner`. */
  vault: OwnVault | null;
  params: DeployParams | null;
  busy: Busy;
  /** What the running job is doing right now. */
  step: string | null;
  error: string | null;
}

const STORAGE_KEY = "parsec-owner";
const POLICY_DAYS = 30;
/** Time the agent has to send a payment the owner approved. */
const APPROVAL_SECS = 900;
const LOG_LENGTH = 20;
/** Most wallets that one order can name (`SWITCH_MAX_WALLETS` of the API). */
const MAX_WALLETS = 10;
export const ALG = "ml-dsa-65";

function saved(): Owner | null {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Owner | null;
  } catch {
    return null;
  }
}

const selectedOf = (owner: Owner | null) => owner?.vaults.find((v) => v.contractId === owner.selected) ?? owner?.vaults[0] ?? null;

const kept = saved();
let store: Store = { owner: kept, vault: selectedOf(kept), params: null, busy: null, step: null, error: null };
const listeners = new Set<() => void>();

export function update(patch: Partial<Omit<Store, "vault">>) {
  store = { ...store, ...patch };
  if ("owner" in patch) {
    store.vault = selectedOf(store.owner);
    try {
      if (store.owner) localStorage.setItem(STORAGE_KEY, JSON.stringify(store.owner));
      else localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Private windows can refuse storage; the wallets then stay until the page closes.
    }
  }
  for (const l of listeners) l();
}

/** The owner of this browser, outside a component. */
export const currentOwner = () => store.owner;
export const currentXlmUsd = () => store.params?.xlmUsd;
/** Says what the running job is doing. */
export const nowDoing = (step: string) => update({ step });

const patchOwner = (patch: Partial<Owner>) => store.owner && update({ owner: { ...store.owner, ...patch } });
const patchVault = (contractId: string, patch: Partial<OwnVault>) =>
  store.owner && patchOwner({ vaults: store.owner.vaults.map((v) => (v.contractId === contractId ? { ...v, ...patch } : v)) });
const addLog = (...entries: Owner["log"]) => store.owner && patchOwner({ log: [...entries, ...store.owner.log].slice(0, LOG_LENGTH) });

export async function postJson<T>(url: string, body: unknown): Promise<{ res: Response; body: T & { error?: string } }> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { res, body: (await res.json()) as T & { error?: string } };
}

const toE7 = (usd: number) => BigInt(Math.round(usd * 1e7));
const policyOf = (v: { agent: string; allowlist: string[]; perTxUsd: number; dailyUsd: number; hidden?: { contractId: string; rootHex: string } }, expiresAt: bigint) => ({
  agent: v.agent,
  dailyUsdCapE7: v.hidden ? 0n : toE7(v.dailyUsd),
  perTxUsdCapE7: v.hidden ? 0n : toE7(v.perTxUsd),
  minIntervalSecs: 0n,
  allowlist: v.hidden ? [] : v.allowlist,
  ...(v.hidden ? { hidden: v.hidden } : {}),
  expiresAt,
  revoked: false,
  keySigns: true,
});
const inSeconds = (secs: number) => BigInt(Math.floor(Date.now() / 1000) + secs);
const policyEnd = () => inSeconds(POLICY_DAYS * 86_400);

/** `"0.05"` as stroops. Both assets of these wallets have 7 decimals. */
export function toStroops(amount: string): bigint {
  const [whole = "0", part = ""] = amount.split(".");
  return BigInt(`${whole}${part.padEnd(7, "0").slice(0, 7)}`);
}

/** Why the API would refuse these limits, or null. */
export function limitsProblem(l: { perTxUsd: number; dailyUsd: number }, max: DeployParams["limits"]): string | null {
  if (!(l.perTxUsd > 0 && l.perTxUsd <= max.maxPerTxUsd)) return `The limit for one payment must be between $0 and $${max.maxPerTxUsd}`;
  if (!(l.dailyUsd >= l.perTxUsd && l.dailyUsd <= max.maxDailyUsd)) return `The 24-hour limit must be between the limit for one payment and $${max.maxDailyUsd}`;
  return null;
}

function checkPayees(payees: string[], max: number) {
  if (payees.length === 0) throw new Error("At least one address must stay approved");
  if (payees.length > max) throw new Error(`A wallet can approve ${max} addresses`);
  payeeOrders("", payees); // throws on an address that cannot be approved
}

/** Runs one job at a time. True when it went through; the reason for a failure is in the store. */
export async function run(busy: Exclude<Busy, null>, job: () => Promise<void>): Promise<boolean> {
  if (store.busy) return false;
  update({ busy, step: null, error: null });
  try {
    await job();
    return true;
  } catch (err) {
    update({ error: err instanceof Error ? err.message : "That did not work" });
    return false;
  } finally {
    update({ busy: null, step: null });
  }
}

export interface NewWallet {
  perTxUsd: number;
  dailyUsd: number;
  payees: string[];
  job?: OwnVault["job"];
  split?: SplitPresetId;
}

/** Opens a wallet. The first one makes the owner key and its kill switch; later ones reuse both. */
export const createVault = (wallet: NewWallet) => createVaults([wallet]);

/** Opens several wallets in one transaction, the first of them on screen. */
export function createVaults(wanted: NewWallet[]) {
  return run("create", async () => {
    const { params, owner } = store;
    if (!params?.deployer) throw new Error("This API cannot open wallets");
    for (const w of wanted) {
      const problem = limitsProblem(w, params.limits);
      if (problem) throw new Error(problem);
      checkPayees(w.payees, params.limits.maxAllowlist);
    }
    const info = (await (await fetch("/api/agent")).json()) as { agentPublicKey?: string | null };
    if (!info.agentPublicKey) throw new Error("The live agent is not running on this API");

    nowDoing("Making and using your key in this browser...");
    const { networkPassphrase, deployer } = params;
    const fresh = () => {
      const salt = crypto.getRandomValues(new Uint8Array(32));
      return { saltHex: bytesToHex(salt), contractId: computeDeployedContractId({ deployer, salt, networkPassphrase }) };
    };
    const { generatePqKeypair, signPqAction } = await loadPqSigning();
    const seed = owner ? hexToBytes(owner.seedHex) : crypto.getRandomValues(new Uint8Array(32));
    const guardian = generatePqKeypair(ALG, seed);
    const cardSecretHex = owner ? owner.cardSecretHex : params.stopCardId ? newCardSecret() : undefined;
    const killSwitch = owner ? { contractId: owner.killSwitch.contractId } : { ...fresh(), ...(cardSecretHex ? { cardHashHex: cardHash(cardSecretHex) } : {}) };
    const sign = (message: Uint8Array) => bytesToHex(signPqAction(guardian.secretKey, ALG, message).signature);
    const expiresAt = policyEnd();
    const agent = info.agentPublicKey;
    const wallets = wanted.map(({ perTxUsd, dailyUsd, payees, split }) => {
      const at = fresh();
      const orders = buildOpeningOrders({
        networkPassphrase,
        contractId: at.contractId,
        policy: policyOf({ perTxUsd, dailyUsd, agent, allowlist: payees }, expiresAt),
        tokens: [
          { tokenId: params.xlmSacId, symbol: "XLM" },
          { tokenId: params.usdcSacId, symbol: "USDC" },
        ],
        reconciler: deployer,
      });
      return { ...at, perTxUsd, dailyUsd, agent, allowlist: payees, ...(split ? { split } : {}), expiresAt: expiresAt.toString(), signatures: orders.map((o) => sign(o.message)) };
    });
    const ids = wallets.map((w) => w.contractId);
    // Wallets that share one cap take the new ones in with them, in the same transaction.
    const cap = owner?.killSwitch.sharedCap;
    const join = (nonce: string) =>
      cap && {
        capUsd: cap.capUsd,
        nonce,
        signatureHex: sign(buildSwitchAction({ networkPassphrase, contractId: killSwitch.contractId, nonce: BigInt(nonce), action: { type: "set_shared_cap", capUsdE7: toE7(cap.capUsd), wallets: ids } }).message),
      };
    const request = { killSwitch, guardianPublicKeyHex: bytesToHex(guardian.publicKey), wallets };
    nowDoing(`Opening ${wallets.length === 1 ? "it" : `all ${wallets.length}`} in one transaction, about 8 seconds...`);
    const send = (nonce: string) =>
      postJson<{ txHash: string; explorerUrl: string; wallets: Array<{ contractId: string; nextNonce: string }>; nonce?: string }>("/api/vaults/deploy-custom", { ...request, sharedCap: join(nonce) || undefined });
    let { res, body } = await send(owner?.killSwitch.nonce ?? "0");
    if (cap && res.status === 409 && body.nonce) ({ res, body } = await send(body.nonce));
    if (!res.ok) throw new Error(body.error ?? `The wallet could not be opened (HTTP ${res.status})`);
    const vaults = wanted.map((w, i): OwnVault => ({ ...w, agent, contractId: ids[i]!, nonce: body.wallets[i]!.nextNonce, frozen: false, buckets: null, usdcBuckets: null }));
    const opened = { label: vaults.length === 1 ? "Wallet opened" : `${vaults.length} wallets opened`, txHash: body.txHash, explorerUrl: body.explorerUrl };
    update({
      owner: {
        seedHex: bytesToHex(seed),
        pkHashHex: guardian.pkHashHex,
        killSwitch: owner?.killSwitch ?? { contractId: killSwitch.contractId, nonce: "0", frozen: false },
        ...(cardSecretHex ? { cardSecretHex } : {}),
        vaults: [...(owner?.vaults ?? []), ...vaults],
        selected: ids[0]!,
        log: [opened, ...(owner?.log ?? [])].slice(0, LOG_LENGTH),
      },
    });
    nowDoing("Reading the balances...");
    await Promise.all(ids.map((id) => refreshVault(id)));
  });
}

interface Inspection {
  guardianPkHashHex: string | null;
  pqNonce: string | null;
  frozen: boolean | null;
  buckets: BucketSnapshot | null;
  usdcBuckets?: BucketSnapshot | null;
  split?: OwnVault["splitOnLedger"];
  /** With a hidden root the limits and the list are empty here, as they are on the ledger. */
  policy: { perTxUsd: number; dailyUsd: number; allowlist?: string[]; hiddenRootHex?: string | null; spentUsd?: number } | null;
  killSwitch?: SwitchView | null;
}
export const viewOf = ({ contractId, nonce, frozen, stoppedByCard, sharedCap }: SwitchView): SwitchView => ({ contractId, nonce, frozen, stoppedByCard, sharedCap });
export const inspect = async (contractId: string, agent: string): Promise<Inspection | null> => {
  const res = await fetch(`/api/vaults/custom/${contractId}?agent=${agent}`).catch(() => null);
  return res?.ok ? ((await res.json()) as Inspection) : null;
};

/** Reads balances, limits, the switch and the next nonces back from the contracts. */
export async function refreshVault(contractId = store.vault?.contractId) {
  const v = store.owner?.vaults.find((x) => x.contractId === contractId);
  const seen = v && (await inspect(v.contractId, v.agent));
  if (!seen) return;
  patchVault(v.contractId, {
    buckets: seen.buckets ?? v.buckets,
    splitOnLedger: seen.split ?? null,
    usdcBuckets: seen.usdcBuckets ?? v.usdcBuckets,
    ...(seen.pqNonce !== null ? { nonce: seen.pqNonce } : {}),
    ...(seen.frozen !== null ? { frozen: seen.frozen } : {}),
    ...(seen.policy && !seen.policy.hiddenRootHex ? { perTxUsd: seen.policy.perTxUsd, dailyUsd: seen.policy.dailyUsd } : {}),
    ...(seen.policy?.spentUsd !== undefined ? { spentUsd: seen.policy.spentUsd } : {}),
  });
  if (seen.killSwitch && seen.killSwitch.contractId === store.owner?.killSwitch.contractId) {
    patchOwner({ killSwitch: viewOf(seen.killSwitch) });
  }
}

/** Signs an order for the nonce a contract is at and hands it to the API to submit. */
async function signed(url: string, nonce: string, messageAt: (nonce: bigint) => Uint8Array, action: unknown, label: string, more: object = {}): Promise<{ nextNonce: string; txHash: string; ledger?: number }> {
  const { generatePqKeypair, signPqAction } = await loadPqSigning();
  const guardian = generatePqKeypair(ALG, hexToBytes(store.owner!.seedHex));
  const send = (at: string) =>
    postJson<{ txHash: string; explorerUrl: string; ledger?: number; nextNonce: string; nonce?: string }>(url, {
      nonce: at,
      guardianPublicKeyHex: bytesToHex(guardian.publicKey),
      signatureHex: bytesToHex(signPqAction(guardian.secretKey, ALG, messageAt(BigInt(at))).signature),
      action,
      ...more,
    });
  let { res, body } = await send(nonce);
  // Another tab, or an answer that got lost, moved the contract on: sign again for the nonce it is at.
  if (res.status === 409 && body.nonce) ({ res, body } = await send(body.nonce));
  if (!res.ok) throw new Error(body.error ?? `The contract refused (HTTP ${res.status})`);
  addLog({ label, txHash: body.txHash, explorerUrl: body.explorerUrl });
  return body;
}

function current(): { vault: OwnVault; params: DeployParams } {
  const { vault, params } = store;
  if (!vault || !params) throw new Error("Open a wallet first");
  return { vault, params };
}

/** One order to the selected wallet. `sent` is the same action in the API's JSON. */
async function orderWallet(action: VaultAction, sent: unknown, label: string, patch: Partial<OwnVault> = {}) {
  const { vault, params } = current();
  const { networkPassphrase } = params;
  const at = (nonce: bigint) => buildVaultAction({ networkPassphrase, contractId: vault.contractId, nonce, action }).message;
  const { nextNonce } = await signed(`/api/vaults/custom/${vault.contractId}/actions`, vault.nonce, at, sent, label);
  patchVault(vault.contractId, { nonce: nextNonce, ...patch });
}

/** Freezes one wallet, or lets it go. */
export const freezeWallet = (frozen: boolean) =>
  run(frozen ? "freeze" : "unfreeze", () => {
    const type = frozen ? "freeze" : "unfreeze";
    return orderWallet({ type }, { type }, frozen ? "This wallet frozen" : "This wallet unfrozen", { frozen });
  });

/** One order to the switch. `sent` is the same action in the API's JSON. */
async function orderSwitch(action: SwitchAction, sent: unknown, label: string, patch: Partial<SwitchView>, more?: object) {
  const { networkPassphrase } = current().params;
  const { killSwitch } = store.owner!;
  const at = (nonce: bigint) => buildSwitchAction({ networkPassphrase, contractId: killSwitch.contractId, nonce, action }).message;
  const { nextNonce, txHash, ledger } = await signed(`/api/switches/${killSwitch.contractId}/actions`, killSwitch.nonce, at, sent, label, more);
  const turned = action.type === "freeze_all" ? "freeze" : action.type === "resume_all" ? "unfreeze" : null;
  patchOwner({ killSwitch: { ...store.owner!.killSwitch, nonce: nextNonce, ...patch }, ...(turned && ledger ? { lastOrder: { type: turned, ledger, txHash } } : {}) });
}

const walletIds = () => store.owner!.vaults.map((v) => v.contractId).slice(-MAX_WALLETS);

/**
 * One signature that stops every wallet of this owner in the same ledger, or lets all of them go.
 * Payments that were approved and not made yet end with the stop. After a stop by card the old
 * secret is on the ledger, so letting go comes with a new card.
 */
export function turnSwitch(frozen: boolean) {
  const type = frozen ? "freeze_all" : "resume_all";
  return run(type, async () => {
    current();
    await refreshVault(); // Somebody may have used the card since this page last looked.
    const { killSwitch } = store.owner!;
    if (frozen && killSwitch.frozen) return;
    const secret = !frozen && killSwitch.stoppedByCard ? newCardSecret() : null;
    const action: SwitchAction = frozen ? { type: "freeze_all" } : { type: "resume_all", newCardHashHex: secret && cardHash(secret) };
    await orderSwitch(action, action, frozen ? "All agents stopped" : "All agents working again", { frozen, stoppedByCard: false }, { cancelPendingOn: walletIds() });
    if (secret) {
      patchOwner({ cardSecretHex: secret });
      await lookAtAutoStop();
    }
  });
}

interface AutoStopAnswer {
  active: boolean;
  vaultIds?: string[];
  threshold?: number;
  recentRefusals?: number;
  triggered: { txHash: string; explorerUrl: string; refusalCount: number } | null;
}

async function leaveCard(owner: Owner): Promise<AutoStopAnswer> {
  const { res, body } = await postJson<AutoStopAnswer>("/api/auto-stop", { owner: owner.killSwitch.contractId, vaultIds: walletIds(), agent: owner.vaults[0]!.agent, cardSecretHex: owner.cardSecretHex });
  if (!res.ok) throw new Error(body.error ?? `The server did not take the card (HTTP ${res.status})`);
  return body;
}

/** Leaves the stop card with the server, which uses it after three refused payments in an hour, or takes it back. */
export function turnAutoStop(on: boolean) {
  return run("auto_stop", async () => {
    const owner = store.owner!;
    if (on) {
      const { threshold = 3, recentRefusals = 0 } = await leaveCard(owner);
      patchOwner({ autoStop: { limit: threshold, refused: recentRefusals, stop: null } });
      return;
    }
    const res = await fetch(`/api/auto-stop/${owner.killSwitch.contractId}`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ cardSecretHex: owner.cardSecretHex }) });
    // 404: the server has forgotten the card already.
    if (!res.ok && res.status !== 404) throw new Error(`The server did not give the card back (HTTP ${res.status})`);
    patchOwner({ autoStop: undefined });
  });
}

/**
 * Reads what the server counted, before and after an agent acts. A server that has started again
 * knows no card any more, and one with fewer wallets does not watch the new one: it gets the card again.
 */
export async function lookAtAutoStop(): Promise<void> {
  const asked = store.owner;
  if (!asked?.autoStop || !asked.cardSecretHex) return;
  let seen = await fetch(`/api/auto-stop/${asked.killSwitch.contractId}`).then((r) => (r.ok ? (r.json() as Promise<AutoStopAnswer>) : null));
  if (!seen) throw new Error("The server did not say whether it still watches your agents");
  // Several agents look at the same time, so another one may have seen the stop meanwhile.
  const owner = store.owner;
  if (!owner?.autoStop || owner.killSwitch.contractId !== asked.killSwitch.contractId) return;
  const { triggered } = seen;
  if (triggered && triggered.txHash !== owner.autoStop.stop?.txHash) {
    patchOwner({ killSwitch: { ...owner.killSwitch, frozen: true, stoppedByCard: true }, autoStop: { ...owner.autoStop, refused: triggered.refusalCount, stop: { txHash: triggered.txHash, explorerUrl: triggered.explorerUrl, refused: triggered.refusalCount } } });
    addLog({ label: `Stopped after ${triggered.refusalCount} refused payments`, txHash: triggered.txHash, explorerUrl: triggered.explorerUrl });
    return refreshVault();
  }
  if (owner.killSwitch.stoppedByCard) return;
  if (!seen.active || walletIds().some((id) => !seen!.vaultIds?.includes(id))) seen = await leaveCard(owner);
  patchOwner({ autoStop: { limit: seen.threshold ?? owner.autoStop.limit, refused: seen.recentRefusals ?? 0, stop: null } });
}

/** A new stop card. The old one stops working with it. */
export function replaceCard() {
  return run("set_card", async () => {
    const { params } = current();
    if (!params.stopCardId) throw new Error("This API has no stop card contract");
    const secret = newCardSecret();
    const card = { contractId: params.stopCardId, hashHex: cardHash(secret) };
    await orderSwitch({ type: "set_card", card }, { type: "set_card", cardHashHex: card.hashHex }, "New stop card made", {});
    patchOwner({ cardSecretHex: secret });
    await lookAtAutoStop();
  });
}

/** One cap for what all wallets spend together in 24 hours; null takes it away. */
export function setSharedCap(capUsd: number | null) {
  return run("set_shared_cap", async () => {
    const { params } = current();
    if (capUsd !== null && !(capUsd > 0 && capUsd <= params.limits.maxDailyUsd)) throw new Error(`The cap must be between $0 and $${params.limits.maxDailyUsd}`);
    const wallets = capUsd === null ? [] : walletIds();
    await orderSwitch(
      { type: "set_shared_cap", capUsdE7: capUsd === null ? null : toE7(capUsd), wallets },
      { type: "set_shared_cap", capUsd, wallets },
      capUsd === null ? "Shared cap removed" : `All wallets together: $${capUsd} in 24 hours`,
      {}
    );
    await refreshVault();
  });
}

type Rules = Pick<OwnVault, "perTxUsd" | "dailyUsd" | "payees">;

/** The rules of a wallet as the number behind `hidden.rootHex` was made from them. */
export const hiddenLimitsOf = (v: Rules & { hidden?: OwnVault["hidden"] }, saltHex = v.hidden!.saltHex): HiddenLimits => ({
  recipients: v.payees,
  perPaymentUsdE7: toE7(v.perTxUsd),
  perDayUsdE7: toE7(v.dailyUsd),
  salt: BigInt(`0x${saltHex}`),
});

/** Writes one number to the ledger instead of the rules. Its salt is new each time, so nobody can tell what changed. */
async function setHiddenRules(vault: OwnVault, rules: Rules, label: string): Promise<OwnVault["hidden"]> {
  const contractId = store.params?.hiddenLimitsId;
  if (!contractId) throw new Error("This API has no contract for hidden limits");
  const saltHex = newLimitsSalt().toString(16).padStart(62, "0");
  const rootHex = hiddenLimitsRoot(hiddenLimitsOf(rules, saltHex));
  const expiresAt = policyEnd();
  for (const agent of agentsOf(vault)) {
    const policy = policyOf({ agent, allowlist: [], perTxUsd: 0, dailyUsd: 0, hidden: { contractId, rootHex } }, expiresAt);
    await orderWallet({ type: "set_limits", policy }, { type: "set_hidden_limits", agent, rootHex, expiresAt: expiresAt.toString() }, label);
  }
  return { rootHex, saltHex };
}

/** Signs `rules` for one agent. Customer numbers go first, so no payee is ever open wider than asked. */
async function setRules(agent: string, rules: Rules, before: string[] | null, label: string) {
  const { allowlist, orders } = payeeOrders(agent, rules.payees);
  const limited = (list: VaultAction[]) => list.flatMap((o) => (o.type === "set_payee_ids" ? [o.payee] : []));
  const setIds = (payee: string, ids: bigint[]) =>
    orderWallet({ type: "set_payee_ids", agent, payee, ids }, { type: "set_payee_ids", agent, payee, ids: ids.map(String) }, ids.length ? "Customer number set" : "Customer number removed");
  if (before === null || before.join() !== rules.payees.join()) {
    for (const o of orders) if (o.type === "set_payee_ids") await setIds(o.payee, o.ids);
  }
  const expiresAt = policyEnd();
  const { perTxUsd, dailyUsd } = rules;
  await orderWallet(
    { type: "set_limits", policy: policyOf({ agent, allowlist, perTxUsd, dailyUsd }, expiresAt) },
    { type: "set_limits", perTxUsd, dailyUsd, agent, allowlist, expiresAt: expiresAt.toString() },
    label
  );
  const now = limited(orders);
  for (const payee of before ? limited(payeeOrders(agent, before).orders) : []) if (!now.includes(payee)) await setIds(payee, []);
}

const agentsOf = (v: OwnVault) => [v.agent, ...(v.ownAgentSecret ? [Keypair.fromSecret(v.ownAgentSecret).publicKey()] : [])];

/** New limits or a new list of payees. They hold for every agent of the wallet. */
export function changeRules({ addPayee, ...change }: Partial<Rules> & { addPayee?: string }) {
  const list = Boolean(addPayee || change.payees);
  return run(list ? "set_payees" : "set_limits", async () => {
    const { vault, params } = current();
    const rules: Rules = { perTxUsd: vault.perTxUsd, dailyUsd: vault.dailyUsd, payees: addPayee ? withPayee(vault.payees, addPayee) : vault.payees, ...change };
    const problem = limitsProblem(rules, params.limits);
    if (problem) throw new Error(problem);
    checkPayees(rules.payees, params.limits.maxAllowlist);
    const label = list ? "New list of payees" : "New limits";
    const hidden = vault.hidden ? await setHiddenRules(vault, rules, label) : null;
    if (!hidden) for (const agent of agentsOf(vault)) await setRules(agent, rules, vault.payees, label);
    patchVault(vault.contractId, { ...rules, hidden });
  });
}

/** Takes the payees and the limits of a wallet off the ledger, or puts them back on it. */
export function hideRules(hide: boolean) {
  return run("hide_rules", async () => {
    const { vault } = current();
    const hidden = hide ? await setHiddenRules(vault, vault, "Limits and payees hidden") : null;
    if (!hide) for (const agent of agentsOf(vault)) await setRules(agent, vault, null, "Limits and payees public again");
    patchVault(vault.contractId, { hidden });
  });
}

/** Makes a key for an agent the visitor runs somewhere else and registers it with the wallet's rules. */
export function connectOwnAgent() {
  return run("connect_agent", async () => {
    const { vault, params } = current();
    const ownAgentSecret = Keypair.random().secret();
    const agent = Keypair.fromSecret(ownAgentSecret).publicKey();
    const label = "Your agent connected";
    if (vault.hidden) {
      const contractId = params.hiddenLimitsId;
      if (!contractId) throw new Error("This API has no contract for hidden limits");
      const expiresAt = policyEnd();
      const { rootHex } = vault.hidden;
      const policy = policyOf({ agent, allowlist: [], perTxUsd: 0, dailyUsd: 0, hidden: { contractId, rootHex } }, expiresAt);
      await orderWallet({ type: "set_limits", policy }, { type: "set_hidden_limits", agent, rootHex, expiresAt: expiresAt.toString() }, label);
      patchVault(vault.contractId, { ownAgentSecret });
      return;
    }
    await setRules(agent, vault, null, label);
    patchVault(vault.contractId, { ownAgentSecret });
  });
}

/** Sets XLM of the savings aside for whoever hands in the leaked key of the connected agent. 0 takes it back. */
export function setLeakReward(xlm: string) {
  return run("leak_reward", async () => {
    const { vault, params } = current();
    if (!vault.ownAgentSecret) throw new Error("Connect an agent first");
    const agent = Keypair.fromSecret(vault.ownAgentSecret).publicKey();
    const amountStroops = xlm === "0" ? 0n : toStroops(xlm);
    await orderWallet(
      { type: "leak_reward", agent, tokenId: params.xlmSacId, amountStroops },
      { type: "leak_reward", agent, asset: "XLM", amountStroops: amountStroops.toString() },
      amountStroops ? `${xlm} XLM set aside for a finder` : "Reward taken back",
      { rewardXlm: Number(xlm) }
    );
    await refreshVault();
  });
}

/** Lets exactly this payment through once, whatever the limits say. True when the contract took it. */
export async function approvePayment(p: { to: string; asset: Asset; amount: string }): Promise<boolean> {
  let done = false;
  await run("approve_payment", async () => {
    const { vault, params } = current();
    const amountStroops = toStroops(p.amount);
    const validUntil = inSeconds(APPROVAL_SECS);
    await orderWallet(
      { type: "approve_payment", payment: { agent: vault.agent, to: p.to, tokenId: p.asset === "USDC" ? params.usdcSacId : params.xlmSacId, amountStroops, validUntil } },
      { type: "approve_payment", agent: vault.agent, to: p.to, asset: p.asset, amountStroops: amountStroops.toString(), validUntil: validUntil.toString() },
      `One payment of ${p.amount} ${p.asset} approved`
    );
    done = true;
  });
  return done;
}

/** Sends the savings of one asset to `to`. */
export function withdrawSavings(asset: Asset, to: string) {
  return run("withdraw", async () => {
    const { vault, params } = current();
    if (!/^[GC][A-Z2-7]{55}$/.test(to)) throw new Error("Enter the G... or C... address that should receive the money");
    const amount = (asset === "USDC" ? vault.usdcBuckets : vault.buckets)?.cold_pq ?? "0";
    await orderWallet(
      { type: "withdraw", to, tokenId: asset === "USDC" ? params.usdcSacId : params.xlmSacId, bucket: "ColdPq", amountStroops: BigInt(amount) },
      { type: "withdraw", to, asset, bucket: "ColdPq", amountStroops: amount },
      `${asset} savings sent`
    );
    await refreshVault();
  });
}

/** `test_xlm` adds 20 test XLM; `collect` counts what somebody sent to the wallet's address. */
export function addMoney(type: "test_xlm" | "collect") {
  return run(type, async () => {
    const { vault } = current();
    type Tx = { txHash: string; explorerUrl: string };
    const { res, body } = await postJson<Tx & { deposits?: Array<Tx & { asset: Asset; amountStroops: string }> }>(`/api/vaults/custom/${vault.contractId}/deposits`, { type });
    if (!res.ok) throw new Error(body.error ?? `The deposit failed (HTTP ${res.status})`);
    if (type === "collect" && !body.deposits?.length) throw new Error("Nothing new has arrived at this address yet");
    if (body.deposits) addLog(...body.deposits.map((d) => ({ label: `${Number(d.amountStroops) / 1e7} ${d.asset} received`, txHash: d.txHash, explorerUrl: d.explorerUrl })));
    else addLog({ label: "20 test XLM added", txHash: body.txHash, explorerUrl: body.explorerUrl });
    await refreshVault();
  });
}

export const selectVault = (contractId: string) => {
  patchOwner({ selected: contractId });
  void refreshVault();
};
export const setVaultBuckets = (contractId: string, buckets: BucketSnapshot | null | undefined) => buckets && patchVault(contractId, { buckets });
export const forgetOwner = () => update({ owner: null, error: null });

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

if (typeof window !== "undefined") {
  // The same wallets in another tab of this browser.
  window.addEventListener("storage", (e) => {
    if (e.key !== STORAGE_KEY || store.busy) return;
    const owner = saved();
    store = { ...store, owner, vault: selectedOf(owner) };
    for (const l of listeners) l();
  });
}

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
