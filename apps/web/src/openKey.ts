import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { STELLAR_TESTNET, buildLeakReportMessage, bytesToHex } from "@parsec/sdk/browser";

export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

/** The vault whose agent key everybody has, as `GET /api/open-key` describes it. */
export interface OpenKey {
  enabled: boolean;
  vaultId: string;
  round: number;
  agentSecret: string;
  agentPublicKey: string;
  shop: string;
  limits: { perTxUsd: number; dailyUsd: number };
  holdings: { xlm: number; usdc: number; usd: number | null };
  mostSpendableUsd: number;
  rewardXlm: number;
  rewardUsd?: number | null;
  refused: { count: number; account: string };
  /** When the next key comes, while the current one is dead and the day's keys are used up. */
  nextKeyAt?: string | null;
}

export type AttemptResult =
  | { status: "refused"; code: number; name: string; txHash: string | null; explorerUrl: string | null }
  | { status: "paid"; txHash: string; explorerUrl: string }
  | { status: "failed"; reason: string };

/** Null when this server shows no key. Throws when it could not say. */
export async function readOpenKey(): Promise<OpenKey | null> {
  const res = await fetch("/api/open-key");
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as OpenKey;
  return body.enabled ? body : null;
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const answer = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(answer.error ?? `HTTP ${res.status}`);
  return answer;
}

/** My own runs of this page add `?own-test` to the address, so that they are not counted as attempts of visitors. */
const ownTest = () => new URLSearchParams(window.location.search).get("own-test");

/** Signs a payment with the public key in this browser and has it put on the ledger, whatever the vault answers. */
export async function payWithOpenKey(key: OpenKey, asset: string, payTo: string, stroops: bigint): Promise<AttemptResult> {
  const { signVaultTransfer } = await import("./signPayment.js");
  const { transaction } = await signVaultTransfer({
    transfer: { asset, payTo, amount: stroops.toString(), maxTimeoutSeconds: 120 },
    vaultId: key.vaultId,
    agent: Keypair.fromSecret(key.agentSecret),
    rpcUrl: STELLAR_TESTNET.rpcUrl,
    networkPassphrase: TESTNET_PASSPHRASE,
  });
  return post("/api/open-key/attempts", { transaction, ...(ownTest() ? { ownTest: ownTest() } : {}) });
}

export interface FoundKey {
  known: boolean;
  revoked: boolean;
  /** What handing the key in earns now. */
  rewardXlm: number;
  /** What its owner set aside. Spending with the key before the report costs the finder a part of it. */
  setAsideXlm: number;
}

/** 0.998, 1, 0.42 */
export const xlmText = (xlm: number) => `${Number(xlm.toFixed(3))} XLM`;

export async function readFoundKey(vaultId: string, agent: string): Promise<FoundKey> {
  const res = await fetch(`/api/leaked-keys/${vaultId}/${agent}`);
  const body = (await res.json()) as FoundKey & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

/** The wallet and the key in whatever text somebody found: a settings file, a log, a chat. */
export function keyIn(text: string): { vaultId: string; agentSecret: string } | null {
  const namedVault = /PARSEC_VAULT_ID["'\s:=]+(C[A-Z2-7]{55})\b/.exec(text)?.[1];
  const namedSecret = /PARSEC_AGENT_SECRET["'\s:=]+(S[A-Z2-7]{55})\b/.exec(text)?.[1];
  const vaultId =
    (namedVault && StrKey.isValidContract(namedVault) ? namedVault : null) ??
    text.match(/\bC[A-Z2-7]{55}\b/g)?.find((c) => StrKey.isValidContract(c));
  const agentSecret =
    (namedSecret && StrKey.isValidEd25519SecretSeed(namedSecret) ? namedSecret : null) ??
    text.match(/\bS[A-Z2-7]{55}\b/g)?.find((s) => StrKey.isValidEd25519SecretSeed(s));
  return vaultId && agentSecret ? { vaultId, agentSecret } : null;
}

/** Signs "this key leaked, pay the reward to `finder`" with a leaked key. The key itself is not sent anywhere. */
export function reportLeakedKey(p: { vaultId: string; agentSecret: string; finder: string }): Promise<{ txHash: string; explorerUrl: string; rewardXlm: number }> {
  const agent = Keypair.fromSecret(p.agentSecret);
  const message = buildLeakReportMessage({ networkPassphrase: TESTNET_PASSPHRASE, contractId: p.vaultId, finder: p.finder });
  return post("/api/leaked-keys", { vaultId: p.vaultId, agent: agent.publicKey(), finder: p.finder, signatureHex: bytesToHex(new Uint8Array(agent.sign(Buffer.from(message)))) });
}
