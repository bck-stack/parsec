import { Address, StrKey, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  type BucketName,
  bucketToU32,
  buildPqActionMessage,
  buildPqWithdrawPayloadHash,
  buildRegisterTokenPayloadHash,
  concatBytes,
} from "./pq-payloads.js";
import { type AgentPolicyInput, buildAgentPolicyScVal } from "./stellar.js";

/** One exact payment the owner says yes to beyond an agent's limits. */
export interface PaymentApproval {
  agent: string;
  tokenId: string;
  /** `G...` or `C...`, or `M...` / `W...` for one sub-account. */
  to: string;
  amountStroops: bigint;
  /** Unix seconds, at most 7 days ahead. */
  validUntil: bigint;
}

/**
 * What the owner of a self-service vault can order. Each order is one guardian signature over the
 * vault, its next nonce and the exact arguments; whoever submits it can change nothing.
 */
export type VaultAction =
  | { type: "freeze" }
  | { type: "unfreeze" }
  | { type: "set_limits"; policy: AgentPolicyInput }
  | { type: "withdraw"; to: string; tokenId: string; bucket: BucketName; amountStroops: bigint }
  /** Only these sub-accounts of an approved payee may be paid. No ids: the plain address again. */
  | { type: "set_payee_ids"; agent: string; payee: string; ids: bigint[] }
  | { type: "approve_payment"; payment: PaymentApproval }
  /** The kill switch this vault asks before each agent payment; null for none. */
  | { type: "follow_switch"; killSwitch: string | null }
  | { type: "register_token"; tokenId: string; symbol: string }
  /** Who may count money that arrived by a plain transfer. */
  | { type: "set_reconciler"; reconciler: string };

/** Orders to a `parsec-kill-switch`. */
export type SwitchAction = { type: "freeze_all" } | { type: "resume_all" };

export interface VaultActionCall {
  /** Contract entry point. */
  method: string;
  /** Arguments before the nonce and the signature, which every guardian entry point takes last. */
  args: xdr.ScVal[];
  /** Bytes the guardian key signs. */
  message: Uint8Array;
}

interface SignedAt {
  networkPassphrase: string;
  contractId: string;
  nonce: bigint;
}

const sha256 = (bytes: Uint8Array) => new Uint8Array(hash(Buffer.from(bytes)));
const text = (s: string) => sha256(new TextEncoder().encode(s));
const xdrOf = (v: xdr.ScVal) => new Uint8Array(v.toXDR());
const address = (a: string) => Address.fromString(a).toScVal();
const u64 = (n: bigint) => nativeToScVal(n, { type: "u64" });

function paymentApprovalScVal(p: PaymentApproval): xdr.ScVal {
  const fields: Array<[string, xdr.ScVal]> = [
    ["agent", address(p.agent)],
    ["amount", nativeToScVal(p.amountStroops, { type: "i128" })],
    ["to", address(p.to)],
    ["token", address(p.tokenId)],
    ["valid_until", u64(p.validUntil)],
  ];
  return xdr.ScVal.scvMap(fields.map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val })));
}

const order = (at: SignedAt, method: string, actionTag: string, args: xdr.ScVal[], payloadHash: Uint8Array): VaultActionCall => ({
  method,
  args,
  message: buildPqActionMessage({ ...at, actionTag, payloadHash }),
});

/** The contract call and the message to sign for `action` at `nonce`. Browser and API build it alike. */
export function buildVaultAction(params: SignedAt & { action: VaultAction }): VaultActionCall {
  const { action, ...at } = params;
  const call = (method: string, tag: string, args: xdr.ScVal[], payloadHash: Uint8Array) => order(at, method, tag, args, payloadHash);
  /** Payload = the hash of the arguments' XDR, one after the other. */
  const plain = (method: string, tag: string, args: xdr.ScVal[]) => call(method, tag, args, sha256(concatBytes(...args.map(xdrOf))));
  switch (action.type) {
    case "freeze":
      return call("pq_activate_lockdown", "lockdown", [], text("LOCKDOWN_ON"));
    case "unfreeze":
      return call("pq_lift_lockdown", "unlock", [], text("LOCKDOWN_OFF"));
    case "set_limits":
      return plain("pq_set_agent_policy", "set_agent", [buildAgentPolicyScVal(action.policy)]);
    case "withdraw":
      return call(
        "pq_withdraw",
        "withdraw",
        [address(action.to), address(action.tokenId), xdr.ScVal.scvU32(bucketToU32(action.bucket)), nativeToScVal(action.amountStroops, { type: "i128" })],
        buildPqWithdrawPayloadHash({ recipient: action.to, tokenId: action.tokenId, bucket: action.bucket, amountStroops: action.amountStroops })
      );
    case "set_payee_ids":
      return plain("pq_set_payee_ids", "payee_ids", [address(action.agent), address(action.payee), xdr.ScVal.scvVec(action.ids.map(u64))]);
    case "approve_payment":
      return plain("pq_approve_payment", "approve_pay", [paymentApprovalScVal(action.payment)]);
    case "follow_switch":
      return plain("pq_set_fleet", "set_fleet", [action.killSwitch ? address(action.killSwitch) : xdr.ScVal.scvVoid()]);
    case "register_token":
      return call(
        "pq_register_token",
        "reg_token",
        [address(action.tokenId), xdr.ScVal.scvSymbol(action.symbol)],
        buildRegisterTokenPayloadHash(action.tokenId, action.symbol)
      );
    case "set_reconciler":
      return plain("pq_set_reconciler", "set_recon", [address(action.reconciler)]);
  }
}

/** The same for a kill switch: `contractId` and `nonce` are those of the switch. */
export function buildSwitchAction(params: SignedAt & { action: SwitchAction }): VaultActionCall {
  const { action, ...at } = params;
  return action.type === "freeze_all"
    ? order(at, "pq_freeze_all", "freeze_all", [], text("FREEZE_ALL"))
    : order(at, "pq_resume_all", "resume_all", [], text("RESUME_ALL"));
}

/** An approved payee as people write it, split into what the policy and `set_payee_ids` take. */
export function parsePayee(payee: string): { address: string; id: bigint | null } {
  if (StrKey.isValidEd25519PublicKey(payee) || StrKey.isValidContract(payee)) return { address: payee, id: null };
  if (StrKey.isValidMed25519PublicKey(payee)) {
    const raw = StrKey.decodeMed25519PublicKey(payee);
    const id = new DataView(raw.buffer, raw.byteOffset + 32, 8).getBigUint64(0);
    return { address: StrKey.encodeEd25519PublicKey(raw.subarray(0, 32) as Buffer), id };
  }
  throw new Error(`${payee.slice(0, 60)} is not a G..., M... or C... Stellar address`);
}

/**
 * The list with `payee` on it. The contract pays an address either plainly or under registered
 * customer numbers, so the one replaces the other.
 */
export function withPayee(payees: string[], payee: string): string[] {
  const added = parsePayee(payee);
  const stays = (p: string) => {
    const { address, id } = parsePayee(p);
    return p !== payee && (address !== added.address || (id !== null && added.id !== null));
  };
  return [...payees.filter(stays), payee];
}

/** Orders that make approved payees hold: sub-account rules first, so a payee is never open wider than asked. */
export function payeeOrders(agent: string, payees: string[]): { allowlist: string[]; orders: VaultAction[] } {
  const ids = new Map<string, bigint[]>();
  const open = new Set<string>();
  for (const { address: base, id } of payees.map(parsePayee)) {
    if (id === null) open.add(base);
    else ids.set(base, [...(ids.get(base) ?? []), id]);
  }
  const both = [...ids.keys()].find((payee) => open.has(payee));
  if (both) throw new Error(`${both} is on the list plainly and with a customer number. A wallet pays it one way or the other.`);
  const allowlist = [...open, ...ids.keys()];
  const orders = [...ids].map(([payee, list]): VaultAction => ({ type: "set_payee_ids", agent, payee, ids: list }));
  return { allowlist, orders };
}

/**
 * Everything the owner signs to open a wallet, in the order of the nonces from 0. The policy's
 * allowlist may name sub-accounts (`M...`). Browser and API build the same list, so the API can
 * check each signature before it pays for anything.
 */
export function buildOpeningOrders(params: {
  networkPassphrase: string;
  contractId: string;
  policy: AgentPolicyInput;
  tokens: Array<{ tokenId: string; symbol: string }>;
  reconciler: string;
}): VaultActionCall[] {
  const { networkPassphrase, contractId, policy, tokens, reconciler } = params;
  const { allowlist, orders } = payeeOrders(policy.agent, policy.allowlist);
  const actions: VaultAction[] = [
    { type: "set_limits", policy: { ...policy, allowlist } },
    ...tokens.map((t): VaultAction => ({ type: "register_token", ...t })),
    { type: "set_reconciler", reconciler },
    ...orders,
  ];
  return actions.map((action, i) => buildVaultAction({ networkPassphrase, contractId, nonce: BigInt(i), action }));
}
