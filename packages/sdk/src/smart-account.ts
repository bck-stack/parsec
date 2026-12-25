import { Address, StrKey, hash, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { bytesToHex, hexToBytes } from "./pq-payloads.js";
import type { ParsecRpcClient } from "./rpc-client.js";
import { type ParsecErrorDomain, decodeContractError } from "./stellar.js";
import { raisedErrors } from "./vault-payment.js";

/**
 * Smart accounts that somebody else made with OpenZeppelin's `stellar-accounts`: reading their rules,
 * and building the calls that put Parsec's dollar limits and stop card on the rule an agent signs under.
 *
 * Such an account holds a list of rules. Each names who signs under it and which policies have to
 * agree. Whoever signs picks the rule, so a limit counts only when the key has no other rule without one.
 */

/** Who signs for a rule: a raw key that a verifier contract checks, or an account of its own. */
export type AccountSigner = { kind: "key"; verifier: string; publicKeyHex: string } | { kind: "address"; address: string };

export interface AccountRule {
  id: number;
  name: string;
  /** The one contract this rule may call; null when it may call any. `other` rules only create contracts. */
  onlyContract: string | null;
  scope: "anything" | "one_contract" | "other";
  signers: AccountSigner[];
  policies: string[];
  /** Ledger after which the rule no longer works. */
  validUntil: number | null;
}

export interface AccountCall {
  contract: string;
  method: string;
  args: xdr.ScVal[];
}

/** What one signer has to sign. A wallet takes `walletPreimageXdr`; a raw key signs `digest`. */
export interface SignatureRequest {
  signer: AccountSigner;
  digest: Uint8Array;
  /** Base64 `HashIdPreimage`, the form a wallet's `signAuthEntry` (SEP-43) takes. Null for a raw key. */
  walletPreimageXdr: string | null;
}

export interface CallToSign {
  call: AccountCall;
  requests: SignatureRequest[];
  /** The authorization with one Ed25519 signature for each request, in the same order. */
  signed(signatures: Uint8Array[]): xdr.SorobanAuthorizationEntry[];
}

/** Rules are numbered upwards and a removed number stays empty, so the search has an end. */
const HIGHEST_RULE = 60;
const RULES_AT_ONCE = 4;

const address = (a: string) => Address.fromString(a).toScVal();
const symbol = (s: string) => xdr.ScVal.scvSymbol(s);
const bytes = (b: Uint8Array) => xdr.ScVal.scvBytes(Buffer.from(b));
const struct = (fields: Array<[string, xdr.ScVal]>) => xdr.ScVal.scvMap(fields.map(([k, val]) => new xdr.ScMapEntry({ key: symbol(k), val })));
const u32s = (list: number[]) => xdr.ScVal.scvVec(list.map((n) => xdr.ScVal.scvU32(n)));
const byBytes = (a: string, b: string) => Buffer.compare(Address.fromString(a).toScAddress().toXDR(), Address.fromString(b).toScAddress().toXDR());

export const signerScVal = (s: AccountSigner): xdr.ScVal =>
  s.kind === "key" ? xdr.ScVal.scvVec([symbol("External"), address(s.verifier), bytes(hexToBytes(s.publicKeyHex))]) : xdr.ScVal.scvVec([symbol("Delegated"), address(s.address)]);

/** The order in which the host keeps signers as map keys. */
function bySigner(a: AccountSigner, b: AccountSigner): number {
  if (a.kind !== b.kind) return a.kind === "address" ? -1 : 1;
  if (a.kind === "address" || b.kind === "address") return byBytes((a as { address: string }).address, (b as { address: string }).address);
  return byBytes(a.verifier, b.verifier) || (a.publicKeyHex < b.publicKeyHex ? -1 : a.publicKeyHex > b.publicKeyHex ? 1 : 0);
}

export const sameSigner = (a: AccountSigner, b: AccountSigner) => bySigner(a, b) === 0;

type RuleOnLedger = { id: number; name: string; context_type: [string, string?]; signers: Array<[string, string, Uint8Array?]>; policies: string[]; valid_until: number | null };

export function accountRule(val: xdr.ScVal): AccountRule {
  const r = scValToNative(val) as RuleOnLedger;
  const [type, target] = r.context_type;
  return {
    id: Number(r.id),
    name: String(r.name),
    scope: type === "Default" ? "anything" : type === "CallContract" ? "one_contract" : "other",
    onlyContract: type === "CallContract" ? String(target) : null,
    signers: r.signers.map(([kind, who, key]) => (kind === "External" ? { kind: "key", verifier: String(who), publicKeyHex: bytesToHex(new Uint8Array(key ?? [])) } : { kind: "address", address: String(who) })),
    policies: r.policies.map(String),
    validUntil: r.valid_until ?? null,
  };
}

type Views = Pick<ParsecRpcClient, "readContractView" | "readContractViewRaw">;

/** The rules of an account, each also as the contract gave it; null when the contract has none to show. */
export async function readAccountRules(client: Views, accountId: string): Promise<Array<{ rule: AccountRule; raw: xdr.ScVal }> | null> {
  const count = await client.readContractView<number>(accountId, "get_context_rules_count").then(Number, () => null);
  if (count === null || !Number.isInteger(count)) return null;
  const found: Array<{ rule: AccountRule; raw: xdr.ScVal }> = [];
  for (let id = 0; found.length < count && id <= HIGHEST_RULE; id += RULES_AT_ONCE) {
    const some = await Promise.all(
      Array.from({ length: RULES_AT_ONCE }, (_, i) => client.readContractViewRaw(accountId, "get_context_rule", [xdr.ScVal.scvU32(id + i)]).catch(() => null))
    );
    found.push(...some.flatMap((raw) => (raw ? [{ raw, rule: accountRule(raw) }] : [])));
  }
  return found;
}

/** Whether a rule lets its signers pay without any limit: no policy looks at what they do. */
export const isOpenRule = (r: AccountRule, latestLedger = 0) => r.scope !== "other" && r.policies.length === 0 && (r.validUntil === null || r.validUntil >= latestLedger);

/**
 * A call that the account makes under one of its rules. `inner` are calls that `call` makes in turn
 * and that the account also has to agree to, like the transfer inside a swap.
 */
export function accountCallToSign(p: {
  networkPassphrase: string;
  accountId: string;
  ruleId: number;
  signers: AccountSigner[];
  call: AccountCall;
  inner?: AccountCall[];
  validUntilLedger: number;
}): CallToSign {
  const { accountId, call, inner = [], validUntilLedger } = p;
  const networkId = hash(Buffer.from(p.networkPassphrase, "utf8"));
  const newNonce = () => xdr.Int64.fromString(new DataView(globalThis.crypto.getRandomValues(new Uint8Array(8)).buffer).getBigInt64(0).toString());
  const invocation = (c: AccountCall, subInvocations: xdr.SorobanAuthorizedInvocation[] = []) =>
    new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: Address.fromString(c.contract).toScAddress(), functionName: c.method, args: c.args })
      ),
      subInvocations,
    });
  const preimageOf = (nonce: xdr.Int64, root: xdr.SorobanAuthorizedInvocation) =>
    xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({ networkId, nonce, signatureExpirationLedger: validUntilLedger, invocation: root })
    ).toXDR();
  const entry = (who: string, nonce: xdr.Int64, root: xdr.SorobanAuthorizedInvocation, signature: xdr.ScVal) =>
    new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({ address: Address.fromString(who).toScAddress(), nonce, signatureExpirationLedger: validUntilLedger, signature })
      ),
      rootInvocation: root,
    });

  const nonce = newNonce();
  const root = invocation(call, inner.map((c) => invocation(c)));
  const ruleIds = u32s([p.ruleId, ...inner.map(() => p.ruleId)]);
  const agreed = struct([
    ["account", address(accountId)],
    ["context_rule_ids", ruleIds],
    ["signature_payload", bytes(hash(preimageOf(nonce, root)))],
  ]);
  const digest = new Uint8Array(hash(agreed.toXDR()));
  // An account that signs for the smart account authorizes the same statement in an entry of its own.
  const statement = invocation({ contract: accountId, method: "__check_auth", args: [agreed] });
  const signers = [...p.signers].sort(bySigner).map((signer) => {
    if (signer.kind === "key") return { signer, digest, nonce: null, preimage: null };
    const own = newNonce();
    const preimage = preimageOf(own, statement);
    return { signer, digest: new Uint8Array(hash(preimage)), nonce: own, preimage };
  });

  return {
    call,
    requests: signers.map((s) => ({ signer: s.signer, digest: s.digest, walletPreimageXdr: s.preimage && Buffer.from(s.preimage).toString("base64") })),
    signed(signatures) {
      if (signatures.length !== signers.length) throw new Error(`Expected ${signers.length} signatures`);
      const byAccounts = signers.flatMap((s, i) => {
        if (s.signer.kind === "key") return [];
        const signature = struct([["public_key", bytes(StrKey.decodeEd25519PublicKey(s.signer.address))], ["signature", bytes(signatures[i]!)]]);
        return [entry(s.signer.address, s.nonce!, statement, xdr.ScVal.scvVec([signature]))];
      });
      const payload = xdr.ScVal.scvMap(signers.map((s, i) => new xdr.ScMapEntry({ key: signerScVal(s.signer), val: bytes(s.signer.kind === "key" ? signatures[i]! : new Uint8Array()) })));
      return [entry(accountId, nonce, root, struct([["context_rule_ids", ruleIds], ["signers", payload]])), ...byAccounts];
    },
  };
}

/** A policy contract and the parameters it is attached with. */
export type AttachedPolicy = readonly [contract: string, params: xdr.ScVal];

/** Gives an agent a rule of its own, with the policies that hold from its first payment. */
export function addRuleCall(accountId: string, p: { name: string; signers: AccountSigner[]; policies: AttachedPolicy[]; onlyContract?: string }): AccountCall {
  const scope = p.onlyContract ? [symbol("CallContract"), address(p.onlyContract)] : [symbol("Default")];
  const policies = [...p.policies].sort(([a], [b]) => byBytes(a, b)).map(([contract, val]) => new xdr.ScMapEntry({ key: address(contract), val }));
  return {
    contract: accountId,
    method: "add_context_rule",
    args: [xdr.ScVal.scvVec(scope), xdr.ScVal.scvString(p.name), xdr.ScVal.scvVoid(), xdr.ScVal.scvVec(p.signers.map(signerScVal)), xdr.ScVal.scvMap(policies)],
  };
}

/** Puts one policy on a rule that the account already has. */
export const addPolicyCall = (accountId: string, ruleId: number, [contract, params]: AttachedPolicy): AccountCall => ({
  contract: accountId,
  method: "add_policy",
  args: [xdr.ScVal.scvU32(ruleId), address(contract), params],
});

/** Replaces the dollar limits of a rule. `rawRule` is the rule as the account shows it. */
export const setUsdTermsCall = (usdPolicyId: string, accountId: string, rawRule: xdr.ScVal, terms: xdr.ScVal): AccountCall => ({
  contract: usdPolicyId,
  method: "set_terms",
  args: [terms, rawRule, address(accountId)],
});

/** Lets the agents of an account pay again after a stop. The old card has been shown, so there is a new one. */
export const reopenCardCall = (stopCardId: string, owner: string, newCardHashHex: string): AccountCall => ({
  contract: stopCardId,
  method: "reopen",
  args: [address(owner), bytes(hexToBytes(newCardHashHex))],
});

export const transferCall = (tokenId: string, from: string, to: string, amount: bigint): AccountCall => ({
  contract: tokenId,
  method: "transfer",
  args: [address(from), address(to), nativeToScVal(amount, { type: "i128" })],
});

/** Dollar limits of one rule, as `parsec-usd-policy` keeps them. */
export interface RuleLimits {
  perPaymentUsd: number | null;
  perDayUsd: number | null;
  spentTodayUsd: number;
  /** Null when payees and limits are not on the ledger. */
  payees: string[] | null;
}

export async function readRuleLimits(client: Views, usdPolicyId: string, accountId: string, ruleId: number): Promise<RuleLimits | null> {
  const who = [address(accountId), xdr.ScVal.scvU32(ruleId)];
  const [terms, spent] = await Promise.all([
    client.readContractView<{ limits: [string, unknown] } | null>(usdPolicyId, "get_terms", who),
    client.readContractView<bigint>(usdPolicyId, "get_spent", who),
  ]);
  if (!terms) return null;
  const spentTodayUsd = Number(spent) / 1e7;
  if (terms.limits[0] !== "Open") return { perPaymentUsd: null, perDayUsd: null, spentTodayUsd, payees: null };
  const open = terms.limits[1] as { per_payment_usd_e7: bigint; per_day_usd_e7: bigint; recipients: unknown[] };
  return { perPaymentUsd: Number(open.per_payment_usd_e7) / 1e7, perDayUsd: Number(open.per_day_usd_e7) / 1e7, spentTodayUsd, payees: open.recipients.map(String) };
}

/** Errors of OpenZeppelin's account that a payment or an order can meet. */
const ACCOUNT_ERRORS: Record<number, string> = {
  3000: "ContextRuleNotFound",
  3002: "UnvalidatedContext",
  3003: "ExternalVerificationFailed",
  3005: "PastValidUntil",
  3009: "DuplicatePolicy",
  3011: "TooManyPolicies",
  3016: "UnauthorizedSigner",
};

export interface AccountRefusal {
  /** The contract that said no. */
  by: string;
  code: number;
  qualifiedName: string;
}

/** Who refused a call of a smart account, from its diagnostic events: one of its policies, or the account itself. */
export function readAccountRefusal(events: unknown, known: { accountId: string; usdPolicyId?: string; stopCardId?: string }): AccountRefusal | null {
  const raised = raisedErrors(events);
  const policies: Array<[string | undefined, ParsecErrorDomain]> = [[known.stopCardId, "CardError"], [known.usdPolicyId, "UsdPolicyError"]];
  for (const [id, domain] of policies) {
    const said = raised.find((r) => r.by === id);
    if (said) return { ...said, qualifiedName: decodeContractError(said.code, domain).qualifiedName };
  }
  const own = raised.find((r) => r.by === known.accountId);
  return own ? { ...own, qualifiedName: ACCOUNT_ERRORS[own.code] ? `SmartAccountError::${ACCOUNT_ERRORS[own.code]}` : `ContractError #${own.code}` } : null;
}
