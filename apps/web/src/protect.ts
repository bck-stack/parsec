import { Keypair, type xdr } from "@stellar/stellar-sdk";
import {
  type AccountCall,
  type AccountRefusal,
  type AccountSigner,
  type SignatureRequest,
  ParsecRpcClient,
  STELLAR_TESTNET,
  accountCallToSign,
  addPolicyCall,
  addRuleCall,
  bytesToHex,
  cardPolicyParams,
  computeDeployedContractId,
  readAccountRules,
  reopenCardCall,
  setUsdTermsCall,
  transferCall,
  usdTermsScVal,
} from "@parsec/sdk/browser";
import { cardHash, newCardSecret, readCard } from "./stopCard.js";

/** What `GET /api/smart-accounts` says about this deployment. */
export interface ProtectConfig {
  enabled: boolean;
  canOpen: boolean;
  networkPassphrase: string;
  deployer: string | null;
  verifierId: string | null;
  usdPolicyId: string;
  stopCardId: string;
  priceGuardId: string;
  tokens: Array<{ code: string; contractId: string }>;
  payee: string | null;
  stranger: string | null;
}

/** An account that this browser opened to try, with both of its keys. Test money only. */
export interface Trial {
  accountId: string;
  ownerSecret: string;
  agentSecret: string;
}

export interface Limits {
  perPaymentUsd: number;
  perDayUsd: number;
  payees: string[];
}

export type CallAnswer =
  | { status: "done"; txHash: string; explorerUrl: string }
  | { status: "refused"; refusal: AccountRefusal | null; error: string; txHash: string | null; explorerUrl: string | null };

/** Who signs for the owner or the agent: a key in this browser, or a wallet. */
export type Sign = (request: SignatureRequest) => Uint8Array | Promise<Uint8Array>;

export const OWNER_RULE = 0;
export const AGENT_RULE = 1;
/** About ten minutes. A signature in a wallet's window takes a person a while. */
const VALID_LEDGERS = 120;

const client = () => new ParsecRpcClient({ rpcUrl: STELLAR_TESTNET.rpcUrl, networkPassphrase: STELLAR_TESTNET.networkPassphrase });
const keyHex = (k: Keypair) => bytesToHex(new Uint8Array(k.rawPublicKey()));
export const signWithKey = (secret: string): Sign => {
  const key = Keypair.fromSecret(secret);
  return (r) => new Uint8Array(key.sign(r.digest as Buffer));
};
export const keySigner = (config: ProtectConfig, secret: string): AccountSigner => ({ kind: "key", verifier: config.verifierId!, publicKeyHex: keyHex(Keypair.fromSecret(secret)) });

async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const answer = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(answer.error ?? `HTTP ${res.status}`);
  return answer;
}

export async function loadConfig(): Promise<ProtectConfig> {
  const res = await fetch("/api/smart-accounts");
  if (!res.ok) throw new Error(`The API did not answer (HTTP ${res.status}). Reload the page.`);
  return (await res.json()) as ProtectConfig;
}

type Authorized = { call: { contract: string; method: string; args: string[] }; auth: string[] };

/** A call signed for one rule of the account, in the form the API takes. */
async function authorize(config: ProtectConfig, accountId: string, by: { ruleId: number; signers: AccountSigner[]; sign: Sign }, calls: AccountCall[]): Promise<Authorized[]> {
  const { sequence } = await client().server.getLatestLedger();
  const out: Authorized[] = [];
  for (const call of calls) {
    const asked = accountCallToSign({ networkPassphrase: config.networkPassphrase, accountId, ruleId: by.ruleId, signers: by.signers, call, validUntilLedger: sequence + VALID_LEDGERS });
    const signatures: Uint8Array[] = [];
    for (const request of asked.requests) signatures.push(await by.sign(request));
    out.push({ call: { contract: call.contract, method: call.method, args: call.args.map((a) => a.toXDR("base64")) }, auth: asked.signed(signatures).map((e) => e.toXDR("base64")) });
  }
  return out;
}

export interface Owner {
  ruleId: number;
  signers: AccountSigner[];
  sign: Sign;
}

/** One transaction with everything the owner orders; a refusal is an error here. */
export async function order(config: ProtectConfig, accountId: string, owner: Owner, calls: AccountCall[]): Promise<{ txHash: string; explorerUrl: string }> {
  const signed = await authorize(config, accountId, owner, calls);
  const done = await post<CallAnswer>(`/api/smart-accounts/${accountId}/calls`, { calls: signed.map((s) => s.call), auth: signed.flatMap((s) => s.auth) });
  if (done.status === "refused") throw new Error(done.refusal ? `The account refused it: ${done.refusal.qualifiedName}` : `The account refused it: ${done.error}`);
  return done;
}

export async function openTrial(config: ProtectConfig): Promise<{ trial: Trial; txHash: string; explorerUrl: string }> {
  if (!config.deployer) throw new Error("This deployment cannot open accounts");
  const [owner, agent] = [Keypair.random(), Keypair.random()];
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const accountId = computeDeployedContractId({ deployer: config.deployer, salt, networkPassphrase: config.networkPassphrase });
  const trial: Trial = { accountId, ownerSecret: owner.secret(), agentSecret: agent.secret() };
  const rule = addRuleCall(accountId, { name: "agent", signers: [keySigner(config, trial.agentSecret)], policies: [] });
  const [signed] = await authorize(config, accountId, trialOwner(config, trial), [rule]);
  const done = await post<{ txHash: string; explorerUrl: string }>("/api/smart-accounts", { saltHex: bytesToHex(salt), ownerKeyHex: keyHex(owner), agentKeyHex: keyHex(agent), auth: signed!.auth });
  return { trial, ...done };
}

export const trialOwner = (config: ProtectConfig, t: Trial): Owner => ({ ruleId: OWNER_RULE, signers: [keySigner(config, t.ownerSecret)], sign: signWithKey(t.ownerSecret) });

const e7 = (usd: number) => BigInt(Math.round(usd * 1e7));
const termsOf = (config: ProtectConfig, limits: Limits): xdr.ScVal =>
  usdTermsScVal({
    priceGuard: config.priceGuardId,
    tokens: config.tokens.map((t) => ({ tokenId: t.contractId, symbol: t.code })),
    limits: { recipients: limits.payees, perPaymentUsdE7: e7(limits.perPaymentUsd), perDayUsdE7: e7(limits.perDayUsd) },
  });

/**
 * Limits and a stop card, as the policies of one rule. An account has one card for all its agents, so
 * one that is there already stays: a new one would make the paper in somebody's drawer worthless.
 */
async function newPolicies(config: ProtectConfig, accountId: string, limits: Limits) {
  const { card } = await readCard(accountId);
  if (card?.stoppedAt) throw new Error("The stop card of this account was used. Open the account again first.");
  const cardSecretHex = card ? null : newCardSecret();
  const hashHex = card?.hashHex ?? cardHash(cardSecretHex!);
  return { cardSecretHex, policies: [[config.usdPolicyId, termsOf(config, limits)], [config.stopCardId, cardPolicyParams(hashHex)]] as const };
}

/** Puts both on a rule the account already has. */
export async function attachLimits(config: ProtectConfig, accountId: string, owner: Owner, ruleId: number, limits: Limits) {
  const { cardSecretHex, policies } = await newPolicies(config, accountId, limits);
  const done = await order(config, accountId, owner, policies.map((p) => addPolicyCall(accountId, ruleId, p)));
  return { ...done, cardSecretHex };
}

/** Gives a new agent key a rule of its own that has both from the start. */
export async function addLimitedAgent(config: ProtectConfig, accountId: string, owner: Owner, limits: Limits) {
  const { cardSecretHex, policies } = await newPolicies(config, accountId, limits);
  const agentSecret = Keypair.random().secret();
  const rule = addRuleCall(accountId, { name: "agent", signers: [keySigner(config, agentSecret)], policies: [...policies] });
  return { ...(await order(config, accountId, owner, [rule])), cardSecretHex, agentSecret };
}

export async function changeLimits(config: ProtectConfig, accountId: string, owner: Owner, ruleId: number, limits: Limits) {
  const found = (await readAccountRules(client(), accountId))?.find(({ rule }) => rule.id === ruleId);
  if (!found) throw new Error("That rule is gone from the account");
  return order(config, accountId, owner, [setUsdTermsCall(config.usdPolicyId, accountId, found.raw, termsOf(config, limits))]);
}

export async function reopen(config: ProtectConfig, accountId: string, owner: Owner) {
  const cardSecretHex = newCardSecret();
  return { ...(await order(config, accountId, owner, [reopenCardCall(config.stopCardId, accountId, cardHash(cardSecretHex))])), cardSecretHex };
}

/** Smallest payment there is; it only shows the API which entries of the ledger a payment reads. */
const PROBE = 1n;

/** A payment that the agent signs. With limits on, a refused one still goes on the ledger as a failed transaction. */
export async function payAsAgent(config: ProtectConfig, trial: Trial, p: { to: string; xlm: number; limited: boolean }): Promise<CallAnswer> {
  const agent = { ruleId: AGENT_RULE, signers: [keySigner(config, trial.agentSecret)], sign: signWithKey(trial.agentSecret) };
  const xlm = config.tokens.find((t) => t.code === "XLM")!.contractId;
  const calls = [transferCall(xlm, trial.accountId, p.to, e7(p.xlm))];
  if (p.limited && config.payee) calls.push(transferCall(xlm, trial.accountId, config.payee, PROBE));
  const [payment, probe] = await authorize(config, trial.accountId, agent, calls);
  return post<CallAnswer>(`/api/smart-accounts/${trial.accountId}/calls`, { calls: [payment!.call], auth: payment!.auth, ...(probe ? { probe } : {}) });
}

const STORAGE_KEY = "parsec-trial-account";
export interface Mark {
  verdict: "PAID" | "REFUSED" | "DONE";
  text: string;
  url: string | null;
}

export interface SavedTrial {
  trial: Trial;
  /** The payment to a stranger, without limits and with them. */
  before: Mark | null;
  after: Mark | null;
  limits: Limits | null;
  cardSecretHex: string | null;
  stopped: boolean;
}

export function savedTrial(): SavedTrial | null {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as SavedTrial | null;
  } catch {
    return null;
  }
}

export function saveTrial(t: SavedTrial | null): void {
  try {
    if (t) localStorage.setItem(STORAGE_KEY, JSON.stringify(t));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Private windows can refuse storage; the account then stays until the page closes.
  }
}

