import { Address, hash as sha256, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { poseidon2 } from "poseidon-lite/poseidon2";
import { poseidon3 } from "poseidon-lite/poseidon3";
import { hexToBytes } from "./pq-payloads.js";

/**
 * Limits that stay off the ledger. The wallet holds one number for the whole list of recipients and
 * both dollar limits; the agent shows one recipient at a time with a proof (`circuits/limits.circom`).
 */
export interface HiddenLimits {
  /** `G...` or `C...`, or `M...` / `W...` for one sub-account. At most 256. */
  recipients: string[];
  perPaymentUsdE7: bigint;
  perDayUsdE7: bigint;
  /** 248 random bits. Whoever does not know them cannot find the list by trying. */
  salt: bigint;
}

/** What the agent shows for one recipient: amounts not above the real limits. */
export interface ShownLimits {
  perPaymentUsdE7: bigint;
  perDayUsdE7: bigint;
}

export const HIDDEN_LIMITS_DEPTH = 8;
export const MAX_HIDDEN_RECIPIENTS = 2 ** HIDDEN_LIMITS_DEPTH;
const U64 = 1n << 64n;

const toBigInt = (bytes: Uint8Array) => bytes.reduce((n, b) => (n << 8n) | BigInt(b), 0n);

export function newLimitsSalt(): bigint {
  return toBigInt(crypto.getRandomValues(new Uint8Array(31)));
}

/** The number the contract computes from an address: SHA-256 of its XDR with the first byte set to 0. */
export function recipientField(address: string): bigint {
  return toBigInt(new Uint8Array(sha256(Address.fromString(address).toScVal().toXDR())).slice(1));
}

function levels(limits: HiddenLimits): bigint[][] {
  const { recipients, perPaymentUsdE7, perDayUsdE7 } = limits;
  if (recipients.length === 0 || recipients.length > MAX_HIDDEN_RECIPIENTS) throw new Error(`Hidden limits need 1 to ${MAX_HIDDEN_RECIPIENTS} recipients`);
  if (perPaymentUsdE7 <= 0n || perDayUsdE7 < perPaymentUsdE7 || perDayUsdE7 >= U64) throw new Error("The daily limit has to be at least the limit per payment");
  const leaves = recipients.map(recipientField);
  const tree = [[...leaves, ...Array<bigint>(MAX_HIDDEN_RECIPIENTS - leaves.length).fill(0n)]];
  for (let level = 0; level < HIDDEN_LIMITS_DEPTH; level++) {
    const below = tree[level]!;
    tree.push(Array.from({ length: below.length / 2 }, (_, i) => poseidon2([below[2 * i]!, below[2 * i + 1]!])));
  }
  return tree;
}

const wholeRoot = (list: bigint, l: HiddenLimits) => poseidon3([list, l.perPaymentUsdE7 + l.perDayUsdE7 * U64, l.salt]);
const hex32 = (n: bigint) => n.toString(16).padStart(64, "0");

/** The only thing about these limits that goes on the ledger, as 64 hex digits. */
export function hiddenLimitsRoot(limits: HiddenLimits): string {
  const tree = levels(limits);
  return hex32(wholeRoot(tree[HIDDEN_LIMITS_DEPTH]![0]!, limits));
}

/** Inputs of the circuit for one recipient. Throws when the limits do not allow it. */
export function hiddenLimitsInputs(limits: HiddenLimits, recipient: string, shown: ShownLimits): Record<string, string | string[]> {
  const index = limits.recipients.indexOf(recipient);
  if (index < 0) throw new Error(`${recipient} is not on the hidden list`);
  if (shown.perPaymentUsdE7 > limits.perPaymentUsdE7 || shown.perDayUsdE7 > limits.perDayUsdE7) throw new Error("The amounts to show are above the hidden limits");
  const tree = levels(limits);
  const steps = Array.from({ length: HIDDEN_LIMITS_DEPTH }, (_, level) => index >> level);
  return {
    root: String(wholeRoot(tree[HIDDEN_LIMITS_DEPTH]![0]!, limits)),
    recipient: String(tree[0]![index]!),
    perPayment: String(shown.perPaymentUsdE7),
    perDay: String(shown.perDayUsdE7),
    perPaymentMax: String(limits.perPaymentUsdE7),
    perDayMax: String(limits.perDayUsdE7),
    salt: String(limits.salt),
    siblings: steps.map((at, level) => String(tree[level]![at ^ 1]!)),
    right: steps.map((at) => String(at & 1)),
  };
}

export interface Groth16Proof {
  pi_a: string[];
  pi_b: string[][];
  pi_c: string[];
}

const word = (v: string | undefined): string => {
  if (v === undefined || !/^\d+$/.test(v)) throw new Error("not a proof");
  return hex32(BigInt(v));
};

/** A proof in the byte order the ledger reads: imaginary part first. Hex. */
export function encodeProof(p: Groth16Proof): { a: string; b: string; c: string } {
  return {
    a: word(p.pi_a[0]) + word(p.pi_a[1]),
    b: word(p.pi_b[0]?.[1]) + word(p.pi_b[0]?.[0]) + word(p.pi_b[1]?.[1]) + word(p.pi_b[1]?.[0]),
    c: word(p.pi_c[0]) + word(p.pi_c[1]),
  };
}

/**
 * What to show for a payment of `usdE7` after `spentUsdE7` today: the payment itself, rounded up to
 * two leading digits, so the real limits do not show. Never above them.
 */
export function limitsToShow(limits: HiddenLimits, usdE7: bigint, spentUsdE7: bigint): ShownLimits {
  const round = (n: bigint) => {
    const unit = 10n ** BigInt(Math.max(0, n.toString().length - 2));
    return ((n + unit - 1n) / unit) * unit;
  };
  const min = (a: bigint, b: bigint) => (a < b ? a : b);
  if (usdE7 > limits.perPaymentUsdE7) throw new Error("This payment is above the hidden limit per payment");
  if (usdE7 + spentUsdE7 > limits.perDayUsdE7) throw new Error("This payment is above the hidden limit per day");
  // Room for price moves, and for the next few payments of the same size.
  return {
    perPaymentUsdE7: min(round((usdE7 * 11n) / 10n), limits.perPaymentUsdE7),
    perDayUsdE7: min(round(spentUsdE7 + usdE7 * 5n), limits.perDayUsdE7),
  };
}

/** Arguments of `parsec-hidden-limits.show`. */
export function showLimitsArgs(rootHex: string, recipient: string, shown: ShownLimits, proof: { a: string; b: string; c: string }): xdr.ScVal[] {
  const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hexToBytes(hex)));
  const map = (entries: [string, xdr.ScVal][]) => xdr.ScVal.scvMap(entries.map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })));
  const u64 = (n: bigint) => nativeToScVal(n, { type: "u64" });
  return [
    bytes(rootHex),
    Address.fromString(recipient).toScVal(),
    map([
      ["per_day_usd_e7", u64(shown.perDayUsdE7)],
      ["per_payment_usd_e7", u64(shown.perPaymentUsdE7)],
    ]),
    map([
      ["a", bytes(proof.a)],
      ["b", bytes(proof.b)],
      ["c", bytes(proof.c)],
    ]),
  ];
}
