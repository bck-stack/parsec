import { ml_dsa44, ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { Address, hash as sha256, xdr } from "@stellar/stellar-sdk";

export type PqAlgorithm = "ml-dsa-44" | "ml-dsa-65" | "ml-dsa-87";

export const PARSEC_MLDSA_CONTEXT = new TextEncoder().encode("parsec/v1");

export const PQ_SIZES: Record<
  PqAlgorithm,
  { paramSet: 44 | 65 | 87; pkBytes: number; sigBytes: number; nistCategory: number }
> = {
  "ml-dsa-44": { paramSet: 44, pkBytes: 1312, sigBytes: 2420, nistCategory: 2 },
  "ml-dsa-65": { paramSet: 65, pkBytes: 1952, sigBytes: 3309, nistCategory: 3 },
  "ml-dsa-87": { paramSet: 87, pkBytes: 2592, sigBytes: 4627, nistCategory: 5 },
};

export interface PqKeypair {
  alg: PqAlgorithm;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  pkHash: Uint8Array;
  pkHashHex: string;
}

export interface PqSignResult {
  alg: PqAlgorithm;
  signature: Uint8Array;
  signatureHex: string;
  durationMs: number;
}

function getDsa(alg: PqAlgorithm) {
  switch (alg) {
    case "ml-dsa-44":
      return ml_dsa44;
    case "ml-dsa-65":
      return ml_dsa65;
    case "ml-dsa-87":
      return ml_dsa87;
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function u64ToBeBytes(val: bigint | number): Uint8Array {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setBigUint64(0, BigInt(val), false);
  return out;
}

export function i128ToBeBytes(val: bigint): Uint8Array {
  const out = new Uint8Array(16);
  let v = val < 0n ? (1n << 128n) + val : val;
  for (let i = 15; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export function u32ToBeBytes(val: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, val >>> 0, false);
  return out;
}

export function generatePqKeypair(alg: PqAlgorithm, seed32?: Uint8Array): PqKeypair {
  if (seed32 !== undefined && seed32.length !== 32) {
    throw new Error(`Expected 32-byte seed, got ${seed32.length}`);
  }
  const dsa = getDsa(alg);
  const { publicKey, secretKey } = seed32 ? dsa.keygen(seed32) : dsa.keygen();
  const pkHash = new Uint8Array(sha256(Buffer.from(publicKey)));
  return {
    alg,
    publicKey,
    secretKey,
    pkHash,
    pkHashHex: bytesToHex(pkHash),
  };
}

export function pqKeyCommitment(alg: PqAlgorithm, publicKey: Uint8Array) {
  const expected = PQ_SIZES[alg].pkBytes;
  if (publicKey.length !== expected) {
    throw new Error(`Invalid public key length for ${alg}: expected ${expected}, got ${publicKey.length}`);
  }
  const pkHash = new Uint8Array(sha256(Buffer.from(publicKey)));
  return {
    paramSet: PQ_SIZES[alg].paramSet,
    pkHash,
    pkHashHex: bytesToHex(pkHash),
  };
}

export function signPqAction(
  secretKey: Uint8Array,
  alg: PqAlgorithm,
  message: Uint8Array
): PqSignResult {
  const dsa = getDsa(alg);
  const t0 = performance.now();
  const signature = dsa.sign(message, secretKey, { context: PARSEC_MLDSA_CONTEXT });
  const durationMs = Number((performance.now() - t0).toFixed(2));
  return {
    alg,
    signature,
    signatureHex: bytesToHex(signature),
    durationMs,
  };
}

export function verifyPqAction(
  signature: Uint8Array,
  publicKey: Uint8Array,
  alg: PqAlgorithm,
  message: Uint8Array
): boolean {
  const dsa = getDsa(alg);
  const sizes = PQ_SIZES[alg];
  if (!dsa || !sizes || signature.length !== sizes.sigBytes || publicKey.length !== sizes.pkBytes) {
    // Cross-parameter-set inputs (e.g. an ML-DSA-44 signature checked as ML-DSA-65) never verify.
    return false;
  }
  try {
    return dsa.verify(signature, message, publicKey, { context: PARSEC_MLDSA_CONTEXT });
  } catch {
    return false;
  }
}

export function buildPqActionMessage(params: {
  networkPassphrase: string;
  contractId: string;
  actionTag: string;
  nonce: bigint | number;
  payloadHash: Uint8Array;
}): Uint8Array {
  if (params.payloadHash.length !== 32) {
    throw new Error("payloadHash must be 32 bytes");
  }
  const netId = new Uint8Array(sha256(Buffer.from(params.networkPassphrase, "utf8")));
  const contractXdr = new Uint8Array(
    Address.fromString(params.contractId).toScVal().toXDR()
  );
  const tagBytes = new TextEncoder().encode(params.actionTag);
  const nonceBytes = u64ToBeBytes(params.nonce);
  return concatBytes(
    PARSEC_MLDSA_CONTEXT,
    netId,
    contractXdr,
    tagBytes,
    nonceBytes,
    params.payloadHash
  );
}

export function buildPqKeyCommitmentScVal(alg: PqAlgorithm, pkHash: Uint8Array): xdr.ScVal {
  const paramSet = PQ_SIZES[alg].paramSet;
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("param_set"),
      val: xdr.ScVal.scvU32(paramSet),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("pk_hash"),
      val: xdr.ScVal.scvBytes(Buffer.from(pkHash)),
    }),
  ]);
}

/** Treasury bucket names and their `#[repr(u32)]` discriminants (`parsec_types::Bucket`). */
export const BUCKET_IDS = { ColdPq: 0, TaxReserve: 1, AgentHot: 2 } as const;
export type BucketName = keyof typeof BUCKET_IDS;

export function bucketToU32(bucket: BucketName): number {
  const id = BUCKET_IDS[bucket];
  if (id === undefined) {
    throw new Error(`Unknown bucket: ${String(bucket)}`);
  }
  return id;
}

/**
 * Builds the raw `pq_withdraw` payload preimage exactly as the Rust contracts do:
 *
 * ```rust
 * let mut raw = to.clone().to_xdr(&env);          // ScVal::Address (with 4-byte type tag)
 * raw.append(&token.clone().to_xdr(&env));        // ScVal::Address
 * raw.append(&bucket.to_xdr(&env));               // ScVal::U32(0 | 1 | 2)
 * raw.append(&Bytes::from_array(&env, &amount.to_be_bytes())); // 16-byte i128 BE
 * ```
 */
export function buildPqWithdrawPayload(params: {
  recipient: string;
  tokenId: string;
  bucket: BucketName;
  amountStroops: bigint | string | number;
}): Uint8Array {
  const toXdr = new Uint8Array(Address.fromString(params.recipient).toScVal().toXDR());
  const tokenXdr = new Uint8Array(Address.fromString(params.tokenId).toScVal().toXDR());
  const bucketXdr = new Uint8Array(xdr.ScVal.scvU32(bucketToU32(params.bucket)).toXDR());
  const amtBytes = i128ToBeBytes(BigInt(params.amountStroops));
  return concatBytes(toXdr, tokenXdr, bucketXdr, amtBytes);
}

/** SHA-256 of {@link buildPqWithdrawPayload}; the `payload_hash` signed for `pq_withdraw`. */
export function buildPqWithdrawPayloadHash(params: {
  recipient: string;
  tokenId: string;
  bucket: BucketName;
  amountStroops: bigint | string | number;
}): Uint8Array {
  return new Uint8Array(sha256(Buffer.from(buildPqWithdrawPayload(params))));
}

/**
 * `pq_register_token` payload hash (action tag `reg_token`), byte-identical to Rust
 * `sha256(token.to_xdr() || asset_symbol.to_xdr())`.
 */
export function buildRegisterTokenPayloadHash(tokenId: string, assetSymbol: string): Uint8Array {
  const tokenXdr = new Uint8Array(Address.fromString(tokenId).toScVal().toXDR());
  const symbolXdr = new Uint8Array(xdr.ScVal.scvSymbol(assetSymbol).toXDR());
  return new Uint8Array(sha256(Buffer.from(concatBytes(tokenXdr, symbolXdr))));
}

export interface DeployFleetVaultPayloadParams {
  salt: Uint8Array;
  vaultGuardianAlg: PqAlgorithm;
  vaultGuardianPkHash: Uint8Array;
  priceGuardId: string;
  split: { coldBps: number; reserveBps: number; hotBps: number };
  taxUnlockTimestamp: bigint | number;
}

/**
 * `deploy_fleet_vault` payload hash (action tag `dep_vault`), byte-identical to Rust
 * `parsec_fleet_manager::deploy_vault_payload`: `salt || param_set (u32 BE) || pk_hash ||
 * price_guard XDR || cold/reserve/hot bps (u32 BE) || tax_unlock_timestamp (u64 BE)`.
 */
export function buildDeployFleetVaultPayloadHash(params: DeployFleetVaultPayloadParams): Uint8Array {
  if (params.salt.length !== 32) throw new Error("salt must be 32 bytes");
  if (params.vaultGuardianPkHash.length !== 32) throw new Error("vaultGuardianPkHash must be 32 bytes");
  const raw = concatBytes(
    params.salt,
    u32ToBeBytes(PQ_SIZES[params.vaultGuardianAlg].paramSet),
    params.vaultGuardianPkHash,
    new Uint8Array(Address.fromString(params.priceGuardId).toScVal().toXDR()),
    u32ToBeBytes(params.split.coldBps),
    u32ToBeBytes(params.split.reserveBps),
    u32ToBeBytes(params.split.hotBps),
    u64ToBeBytes(params.taxUnlockTimestamp)
  );
  return new Uint8Array(sha256(Buffer.from(raw)));
}
