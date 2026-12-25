import { Address, StrKey, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  type BucketName,
  type PqAlgorithm,
  bucketToU32,
  buildPqActionMessage,
  buildPqKeyCommitmentScVal,
  buildPqWithdrawPayloadHash,
  buildRegisterTokenPayloadHash,
  concatBytes,
  hexToBytes,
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
  | { type: "set_reconciler"; reconciler: string }
  /** Count agent payments against the dollar cap that all wallets under the same switch share. */
  | { type: "share_budget"; shares: boolean }
  /** What the savings pay to whoever reports the leaked key of `agent`. 0 takes the reward back. */
  | { type: "leak_reward"; agent: string; tokenId: string; amountStroops: bigint };

/** Orders to a `parsec-kill-switch`. */
export type SwitchAction =
  | { type: "freeze_all" }
  /** After a stop by card this needs the hash of a new card, because the old secret is public. */
  | { type: "resume_all"; newCardHashHex?: string | null }
  | { type: "set_card"; card: StopCardOrder }
  /** One 24-hour cap for all wallets together, and wallets to add to it. null takes the cap away. */
  | { type: "set_shared_cap"; capUsdE7: bigint | null; wallets: string[] }
  /** Wallets that no longer count against the shared cap, and that no longer pay while there is one. */
  | { type: "remove_wallets"; wallets: string[] };

/** Orders to a `parsec-fleet-manager`. */
export type FleetAction =
  | { type: "lock" }
  | { type: "restore" }
  | { type: "rotate_guardian"; alg: PqAlgorithm; pkHashHex: string }
  /** Code the fleet runs while it is stopped. Takes effect after the timelock. */
  | { type: "propose_lockdown_code"; wasmHashHex: string }
  /** The contract whose alarm lets anybody stop the fleet; null for none. */
  | { type: "set_alarm"; alarm: string | null };

/** The `parsec-stop-card` contract and the SHA-256 of the secret on the card. */
export interface StopCardOrder {
  contractId: string;
  hashHex: string;
}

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
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const bytes32 = (hex: string) => {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("Expected 32 bytes as hex");
  return xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
};
const symbolMap = (fields: Array<[string, xdr.ScVal]>) =>
  xdr.ScVal.scvMap(fields.map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val })));

/** A stop card the way the contracts take it. */
export const stopCardScVal = (card: StopCardOrder) => symbolMap([["contract", address(card.contractId)], ["hash", bytes32(card.hashHex)]]);

function paymentApprovalScVal(p: PaymentApproval): xdr.ScVal {
  return symbolMap([
    ["agent", address(p.agent)],
    ["amount", i128(p.amountStroops)],
    ["to", address(p.to)],
    ["token", address(p.tokenId)],
    ["valid_until", u64(p.validUntil)],
  ]);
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
        [address(action.to), address(action.tokenId), xdr.ScVal.scvU32(bucketToU32(action.bucket)), i128(action.amountStroops)],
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
    case "share_budget":
      return plain("pq_share_budget", "share_cap", [xdr.ScVal.scvBool(action.shares)]);
    case "leak_reward": {
      const args = [address(action.agent), address(action.tokenId)];
      const amount = new Uint8Array(16);
      new DataView(amount.buffer).setBigUint64(8, action.amountStroops);
      return call("pq_set_leak_reward", "leak_reward", [...args, i128(action.amountStroops)], sha256(concatBytes(...args.map(xdrOf), amount)));
    }
  }
}

/** The same for a kill switch: `contractId` and `nonce` are those of the switch. */
export function buildSwitchAction(params: SignedAt & { action: SwitchAction }): VaultActionCall {
  const { action, ...at } = params;
  switch (action.type) {
    case "freeze_all":
      return order(at, "pq_freeze_all", "freeze_all", [], text("FREEZE_ALL"));
    case "resume_all": {
      const card = action.newCardHashHex ? bytes32(action.newCardHashHex) : xdr.ScVal.scvVoid();
      return order(at, "pq_resume_all", "resume_all", [card], sha256(concatBytes(new TextEncoder().encode("RESUME_ALL"), xdrOf(card))));
    }
    case "set_card": {
      const card = stopCardScVal(action.card);
      return order(at, "pq_set_card", "set_card", [card], sha256(xdrOf(card)));
    }
    case "remove_wallets": {
      const wallets = xdr.ScVal.scvVec(action.wallets.map(address));
      return order(at, "pq_remove_wallets", "rm_wallets", [wallets], sha256(xdrOf(wallets)));
    }
    case "set_shared_cap": {
      const args = [action.capUsdE7 === null ? xdr.ScVal.scvVoid() : i128(action.capUsdE7), xdr.ScVal.scvVec(action.wallets.map(address))];
      return order(at, "pq_set_shared_cap", "shared_cap", args, sha256(concatBytes(...args.map(xdrOf))));
    }
  }
}

/** The same for a fleet manager. */
export function buildFleetAction(params: SignedAt & { action: FleetAction }): VaultActionCall {
  const { action, ...at } = params;
  switch (action.type) {
    case "lock":
      return order(at, "activate_fleet_lockdown", "fleet_lock", [], text("FLEET_LOCKDOWN"));
    case "restore":
      return order(at, "restore_fleet_normal", "fleet_rest", [], text("FLEET_RESTORE"));
    case "rotate_guardian": {
      const next = buildPqKeyCommitmentScVal(action.alg, hexToBytes(action.pkHashHex));
      return order(at, "pq_rotate_guardian", "rot_guard", [next], sha256(xdrOf(next)));
    }
    case "propose_lockdown_code":
      return order(at, "propose_lockdown_code", "prop_lock", [bytes32(action.wasmHashHex)], sha256(hexToBytes(action.wasmHashHex)));
    case "set_alarm": {
      const alarm = action.alarm ? address(action.alarm) : xdr.ScVal.scvVoid();
      return order(at, "pq_set_alarm", "set_alarm", [alarm], sha256(xdrOf(alarm)));
    }
  }
}

/** Parameters that attach a `parsec-kill-switch` to a rule: how many signers it asks for, or all. */
export const switchPolicyParams = (minSigners: number | null = null) => (minSigners === null ? xdr.ScVal.scvVoid() : xdr.ScVal.scvU32(minSigners));

/** Parameters that attach a `parsec-stop-card` to a rule. */
export const cardPolicyParams = (cardHashHex: string, minSigners: number | null = null) =>
  symbolMap([["card_hash", bytes32(cardHashHex)], ["min_signers", switchPolicyParams(minSigners)]]);

/** What `parsec-usd-policy` lets an agent do on a rule of an OpenZeppelin smart account. */
export interface UsdTerms {
  priceGuard: string;
  tokens: Array<{ tokenId: string; symbol: string }>;
  limits: { recipients: string[]; perPaymentUsdE7: bigint; perDayUsdE7: bigint } | { hiddenLimits: string; rootHex: string };
  swapRouter?: string | null;
  maxSwapLossBps?: number;
  minSigners?: number | null;
}

/** Map keys the way the host sorts addresses: accounts before contracts, then by their bytes. */
const byAddress = (a: string, b: string) => Buffer.compare(Address.fromString(a).toScAddress().toXDR(), Address.fromString(b).toScAddress().toXDR());

export function usdTermsScVal(t: UsdTerms): xdr.ScVal {
  const limits =
    "rootHex" in t.limits
      ? [xdr.ScVal.scvSymbol("Hidden"), address(t.limits.hiddenLimits), bytes32(t.limits.rootHex)]
      : [
          xdr.ScVal.scvSymbol("Open"),
          symbolMap([
            ["per_day_usd_e7", i128(t.limits.perDayUsdE7)],
            ["per_payment_usd_e7", i128(t.limits.perPaymentUsdE7)],
            ["recipients", xdr.ScVal.scvVec(t.limits.recipients.map(address))],
          ]),
        ];
  const tokens = [...t.tokens].sort((a, b) => byAddress(a.tokenId, b.tokenId));
  return symbolMap([
    ["limits", xdr.ScVal.scvVec(limits)],
    ["max_swap_loss_bps", xdr.ScVal.scvU32(t.maxSwapLossBps ?? 0)],
    ["min_signers", switchPolicyParams(t.minSigners ?? null)],
    ["price_guard", address(t.priceGuard)],
    ["swap_router", t.swapRouter ? address(t.swapRouter) : xdr.ScVal.scvVoid()],
    ["tokens", xdr.ScVal.scvMap(tokens.map((x) => new xdr.ScMapEntry({ key: address(x.tokenId), val: xdr.ScVal.scvSymbol(x.symbol) })))],
  ]);
}

/**
 * What the holder of a leaked agent key signs to collect the reward. It names the vault and who gets
 * paid, so a copied signature is worth nothing to anybody else.
 */
export function buildLeakReportMessage(params: { networkPassphrase: string; contractId: string; finder: string }): Uint8Array {
  return concatBytes(
    new TextEncoder().encode("parsec/leaked-key/v1"),
    new Uint8Array(hash(Buffer.from(params.networkPassphrase))),
    xdrOf(address(params.contractId)),
    xdrOf(address(params.finder))
  );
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
    // So that one signature on the switch is enough to cap all wallets together later.
    { type: "share_budget", shares: true },
    ...orders,
  ];
  return actions.map((action, i) => buildVaultAction({ networkPassphrase, contractId, nonce: BigInt(i), action }));
}
