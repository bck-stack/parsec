import { Address, Contract, StrKey, type rpc, xdr } from "@stellar/stellar-sdk";
import { bytesToHex } from "./pq-payloads.js";
import { ParsecRpcClient } from "./rpc-client.js";
import { type AccountRule, type RuleLimits, isOpenRule, readAccountRules, readRuleLimits } from "./smart-account.js";

/**
 * What one stolen key could take from an address, read from the ledger. For an account of Stellar's own
 * kind the answer is in its signers and thresholds; for a Parsec wallet it is in the contract. Nothing is
 * signed and nothing is sent.
 */
export interface AccountKey {
  /** `G...`, or the hash or transaction that an account can also name as a signer. */
  key: string;
  kind: "ed25519" | "sha256" | "preauthorized";
  weight: number;
  /** This key alone can pay everything out. */
  canPay: boolean;
  /** This key alone can replace the other signers, so the owner is locked out. */
  canTakeOver: boolean;
}

export interface AccountView {
  kind: "account";
  keys: AccountKey[];
  /** Everything the account holds, native XLM first. */
  balances: Array<{ code: string; issuer: string | null; amount: number }>;
  /** Keys that can each empty the account without any other signature. */
  singleKeys: number;
}

export interface WalletView {
  kind: "wallet";
  stopped: boolean;
  /** What agents could spend at most, whatever their limits are. */
  agentBalance: Array<{ code: string; amount: number }>;
  /** Out of reach of every agent key. */
  outOfReach: Array<{ code: string; amount: number }>;
  /** Limits of the one agent that was asked about. */
  agent: { perPaymentUsd: number; perDayUsd: number; spentTodayUsd: number; payees: number; revoked: boolean; hidden: boolean } | null;
}

/** An account built with OpenZeppelin's contracts. Whoever signs picks one of its rules. */
export interface SmartAccountView {
  kind: "smart_account";
  balances: Array<{ code: string; amount: number }>;
  rules: Array<AccountRule & { limits: RuleLimits | null; stopCard: boolean; open: boolean }>;
}

export type AddressView = AccountView | WalletView | SmartAccountView | { kind: "missing" } | { kind: "other_contract" };

interface HorizonAccount {
  signers: Array<{ key: string; weight: number; type: string }>;
  thresholds: { med_threshold: number; high_threshold: number };
  balances: Array<{ balance: string; asset_type: string; asset_code?: string; asset_issuer?: string }>;
}

const KEY_KIND: Record<string, AccountKey["kind"]> = { sha256_hash: "sha256", preauth_tx: "preauthorized" };

/** Thresholds of 0 still need one valid signature, so the smallest weight that counts is 1. */
export function accountView(a: HorizonAccount): AccountView {
  const pays = Math.max(1, a.thresholds.med_threshold);
  const rules = Math.max(1, a.thresholds.high_threshold);
  const keys = a.signers
    .filter((s) => s.weight > 0)
    .map((s): AccountKey => ({ key: s.key, kind: KEY_KIND[s.type] ?? "ed25519", weight: s.weight, canPay: s.weight >= pays || s.weight >= rules, canTakeOver: s.weight >= rules }));
  const balances = a.balances
    .map((b) => ({ code: b.asset_type === "native" ? "XLM" : (b.asset_code ?? "pool share"), issuer: b.asset_issuer ?? null, amount: Number(b.balance) }))
    .filter((b) => b.amount > 0)
    .sort((x, y) => Number(y.issuer === null && y.code === "XLM") - Number(x.issuer === null && x.code === "XLM"));
  // A transaction signed in advance does one thing only; it is not a key that somebody can use.
  return { kind: "account", keys, balances, singleKeys: keys.filter((k) => k.canPay && k.kind !== "preauthorized").length };
}

export async function readAccount(address: string, horizonUrl: string, fetchImpl: typeof fetch = fetch): Promise<AccountView | { kind: "missing" }> {
  const res = await fetchImpl(`${horizonUrl}/accounts/${address}`);
  if (res.status === 404) return { kind: "missing" };
  if (!res.ok) throw new Error(`Stellar's server gave no answer (HTTP ${res.status})`);
  return accountView((await res.json()) as HorizonAccount);
}

/** Hash of the code a contract runs, also when it takes the code from another contract. */
async function codeOf(server: Pick<rpc.Server, "getLedgerEntries">, contractId: string): Promise<{ hash: string | null; from: string | null } | null> {
  const { entries } = await server.getLedgerEntries(new Contract(contractId).getFootprint());
  const val = entries[0]?.val;
  if (val?.type !== "contractData" || val.contractData.val.type !== "scvContractInstance") return null;
  const e = val.contractData.val.instance.executable;
  if (e.type === "contractExecutableWasm") return { hash: bytesToHex(e.wasmHash.value), from: null };
  if (e.type !== "contractExecutableExternalRef" || e.externalRef.executableOwner.type !== "scAddressTypeContract") return { hash: null, from: null };
  return { hash: null, from: StrKey.encodeContract(e.externalRef.executableOwner.contractId.value) };
}

export interface KnownParsec {
  rpcUrl: string;
  networkPassphrase: string;
  /** Code of a Parsec wallet; a contract that runs anything else gets no answer about its limits. */
  treasuryWasmHash: string;
  fleetManagerId: string;
  tokens: Array<{ code: string; contractId: string }>;
  /** The policies that give accounts of others dollar limits and a stop card. */
  usdPolicyId?: string;
  stopCardId?: string;
}

/** The rules of an account from OpenZeppelin's contracts, with Parsec's limits on them; null for any other contract. */
async function smartAccountView(client: ParsecRpcClient, contractId: string, known: Pick<KnownParsec, "tokens" | "usdPolicyId" | "stopCardId">): Promise<SmartAccountView | null> {
  const [rules, { sequence }] = await Promise.all([readAccountRules(client, contractId), client.server.getLatestLedger()]);
  if (!rules) return null;
  const { tokens, usdPolicyId, stopCardId } = known;
  const [balances, seen] = await Promise.all([
    Promise.all(tokens.map(async (t) => ({ code: t.code, amount: Number(await client.readContractView<bigint>(t.contractId, "balance", [Address.fromString(contractId).toScVal()])) / 1e7 }))),
    Promise.all(
      rules.map(async ({ rule }) => ({
        ...rule,
        open: isOpenRule(rule, sequence),
        limits: usdPolicyId && rule.policies.includes(usdPolicyId) ? await readRuleLimits(client, usdPolicyId, contractId, rule.id) : null,
        stopCard: stopCardId !== undefined && rule.policies.includes(stopCardId),
      }))
    ),
  ]);
  return { kind: "smart_account", balances: balances.filter((b) => b.amount > 0), rules: seen };
}

export async function readContract(contractId: string, known: KnownParsec, agent?: string): Promise<AddressView> {
  const client = new ParsecRpcClient({ rpcUrl: known.rpcUrl, networkPassphrase: known.networkPassphrase });
  const code = await codeOf(client.server, contractId);
  if (!code) return { kind: "missing" };
  if (code.hash !== known.treasuryWasmHash && code.from !== known.fleetManagerId) return (await smartAccountView(client, contractId, known)) ?? { kind: "other_contract" };
  const view = <T>(method: string, args: xdr.ScVal[] = []) => client.readContractView<T>(contractId, method, args);
  const who = agent ? [Address.fromString(agent).toScVal()] : null;
  const [stopped, buckets, policy, spent] = await Promise.all([
    view<boolean>("is_frozen"),
    Promise.all(known.tokens.map((t) => client.getBucketBalances(contractId, t.contractId))),
    who ? view<{ per_tx_usd_cap_e7: bigint; daily_usd_cap_e7: bigint; allowlist: string[]; revoked: boolean; hidden?: [string] } | null>("get_agent_policy", who) : null,
    who ? view<bigint>("get_agent_daily_spend", who) : 0n,
  ]);
  const amounts = (of: (b: (typeof buckets)[number]) => bigint) =>
    buckets.map((b, i) => ({ code: known.tokens[i]!.code, amount: Number(of(b)) / 1e7 })).filter((x) => x.amount > 0);
  const usd = (e7: bigint) => Number(e7) / 1e7;
  return {
    kind: "wallet",
    stopped,
    agentBalance: amounts((b) => b.agent_hot),
    outOfReach: amounts((b) => b.cold_pq + b.tax_reserve),
    agent: policy && {
      perPaymentUsd: usd(policy.per_tx_usd_cap_e7),
      perDayUsd: usd(policy.daily_usd_cap_e7),
      spentTodayUsd: usd(spent),
      payees: policy.allowlist.length,
      revoked: policy.revoked,
      hidden: policy.hidden?.[0] === "Yes",
    },
  };
}
