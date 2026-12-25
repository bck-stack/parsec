import { Address, Keypair, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { concatBytes, hexToBytes } from "./pq-payloads.js";

/**
 * The alarm of `parsec-stop-card`. Agents sign with Ed25519 or P-256. Whoever can sign with a key that
 * nobody has shows that the method is broken, and that stops everybody who asks the contract.
 *
 * The two keys come out of this sentence, so nobody chose them. Count `i` up from 0 and hash
 * `"<sentence>:<method>:<i>"` with SHA-256 until the hash is a point of the curve: for `ed25519` the
 * encoded point, multiplied by 8; for `p256` the x coordinate, with the even y. `nobodysKeys` in
 * `alarm-keys.ts` and the contract's own tests do that again.
 */
export const ALARM_SENTENCE = "Parsec signature alarm: nobody knows the private key of this point";
export const NOBODYS_ED25519 = "345cc8ecc0ded5573f42706b560fcd63b275f8c62e60992b37fbbba443535c9b";
export const NOBODYS_P256 =
  "0462b25bd03f96e7cdba9982859f6914f402d019c145142e06f825bc363c2474a9320adf3e830e45f2d7b09fa258fa3b6bcfaee24b1aaffb038606af154a5aabcc";

/** SHA-256 of a text. */
export const sha256Text = (text: string) => new Uint8Array(hash(new Uint8Array(new TextEncoder().encode(text)) as Buffer));

export interface AlarmTerms {
  ed25519Hex: string;
  p256Hex: string;
  /** A drill has keys that everybody knows, and falls quiet after this many ledgers. null: in earnest. */
  drillLedgers: number | null;
}

const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hexToBytes(hex)));

/** Constructor argument of `parsec-stop-card`. */
export function alarmTermsScVal(t: AlarmTerms): xdr.ScVal {
  const fields: Array<[string, xdr.ScVal]> = [
    ["drill_ledgers", t.drillLedgers === null ? xdr.ScVal.scvVoid() : xdr.ScVal.scvU32(t.drillLedgers)],
    ["ed25519", bytes(t.ed25519Hex)],
    ["p256", bytes(t.p256Hex)],
  ];
  return xdr.ScVal.scvMap(fields.map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })));
}

/** What has to be signed. The recipient of the reward is inside, so a copied signature pays nobody else. */
export function buildAlarmMessage(params: { networkPassphrase: string; contractId: string; finder: string }): Uint8Array {
  const xdrOf = (a: string) => new Uint8Array(Address.fromString(a).toScVal().toXDR());
  return concatBytes(
    new TextEncoder().encode("parsec/broken-signature/v1"),
    sha256Text(params.networkPassphrase),
    xdrOf(params.contractId),
    xdrOf(params.finder)
  );
}

/** Arguments of `raise_alarm`. `rewards` are the tokens whose balance goes to the finder. */
export function raiseAlarmArgs(params: { method: "Ed25519" | "P256"; signature: Uint8Array; finder: string; rewards: string[] }): xdr.ScVal[] {
  return [
    xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(params.method), xdr.ScVal.scvBytes(Buffer.from(params.signature))]),
    Address.fromString(params.finder).toScVal(),
    nativeToScVal(params.rewards.map((r) => Address.fromString(r).toScVal())),
  ];
}

/** What a drill is signed with. Everybody has these keys: they are the SHA-256 of this sentence. */
export const DRILL_SENTENCE = "Parsec signature alarm drill: everybody knows this key";
export const drillKeypair = () => Keypair.fromRawEd25519Seed(sha256Text(DRILL_SENTENCE) as Buffer);

/** Signs the alarm of a drill contract, so that `finder` raises it. */
export function signDrill(params: { networkPassphrase: string; contractId: string; finder: string }): Uint8Array {
  return new Uint8Array(drillKeypair().sign(buildAlarmMessage(params) as Buffer));
}
