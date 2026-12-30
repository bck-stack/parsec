import { Buffer } from "buffer";
import { ml_dsa44, ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { Address, StrKey, hash as sha256, xdr } from "@stellar/stellar-sdk";

/*
 * Standalone (zero-dependency on @parsec/sdk) payload builders for the offline recovery
 * signer. These functions MUST stay byte-for-byte identical to
 * `packages/sdk/src/pq.ts` (`buildPqWithdrawPayloadHash`, `buildPqActionMessage`) and to
 * the Rust `pq_withdraw` / `pq_detach_from_fleet` preimages in `parsec-treasury` and
 * `parsec-lockdown-wasm`.
 */

export type Alg = "ml-dsa-44" | "ml-dsa-65" | "ml-dsa-87";
export type BucketName = "ColdPq" | "TaxReserve" | "AgentHot";

export const CONTEXT = new TextEncoder().encode("parsec/v1");
export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

/** `#[repr(u32)]` discriminants of `parsec_types::Bucket`. */
export const BUCKET_IDS: Record<BucketName, number> = { ColdPq: 0, TaxReserve: 1, AgentHot: 2 };

/** Returns `?vault=C...` only when it is a checksum-valid Stellar contract ID; ignores everything else. */
export function validVaultParam(search: string): string | null {
  const raw = new URLSearchParams(search).get("vault")?.trim() ?? "";
  if (!raw || !/^C[A-Z2-7]{55}$/.test(raw)) return null;
  return StrKey.isValidContract(raw) ? raw : null;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^0x/, "");
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function u64ToBeBytes(val: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, val, false);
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

function sha256Bytes(data: Uint8Array): Uint8Array {
  return new Uint8Array(sha256(Buffer.from(data)));
}

function getDsa(alg: Alg) {
  if (alg === "ml-dsa-44") return ml_dsa44;
  if (alg === "ml-dsa-65") return ml_dsa65;
  return ml_dsa87;
}

export function bucketToU32(bucket: BucketName): number {
  const id = BUCKET_IDS[bucket];
  if (id === undefined) {
    throw new Error(`Unknown bucket: ${String(bucket)}`);
  }
  return id;
}

/**
 * Raw `pq_withdraw` preimage: `ScVal(to) || ScVal(token) || ScVal::U32(bucket) || i128_be(amount)`.
 * Addresses are serialized as full `ScVal::Address` XDR (including the 4-byte `ScValType` tag),
 * matching Rust `to_xdr(&env)`.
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

export function buildPqWithdrawPayloadHash(params: {
  recipient: string;
  tokenId: string;
  bucket: BucketName;
  amountStroops: bigint | string | number;
}): Uint8Array {
  return sha256Bytes(buildPqWithdrawPayload(params));
}

export function buildPqActionMessage(params: {
  networkPassphrase: string;
  contractId: string;
  actionTag: string;
  nonce: bigint;
  payloadHash: Uint8Array;
}): Uint8Array {
  const netId = sha256Bytes(new TextEncoder().encode(params.networkPassphrase));
  const contractXdr = new Uint8Array(Address.fromString(params.contractId).toScVal().toXDR());
  return concatBytes(
    CONTEXT,
    netId,
    contractXdr,
    new TextEncoder().encode(params.actionTag),
    u64ToBeBytes(params.nonce),
    params.payloadHash
  );
}

export interface SignActionOptions {
  seedHex: string;
  alg: Alg;
  action: "withdraw" | "detach";
  vaultId: string;
  nonce: string;
  recipient?: string;
  tokenId?: string;
  bucket?: BucketName;
  amountStroops?: string;
  pinnedWasmHash?: string;
  networkPassphrase: string;
}

export interface SignActionResult {
  pkHashHex: string;
  pkBytes: number;
  sigBytes: number;
  pkHex: string;
  sigHex: string;
  payloadHashHex: string;
  /** Argument vector after `stellar contract invoke --id <vault> --network testnet --`. */
  invokeArgs: string[];
  cliCommand: string;
}

export function signAction(opts: SignActionOptions): SignActionResult {
  const seed = hexToBytes(opts.seedHex);
  if (seed.length !== 32) {
    throw new Error("Seed must be 32 bytes (64 hex characters).");
  }
  const dsa = getDsa(opts.alg);
  const { publicKey, secretKey } = dsa.keygen(seed);
  const pkHash = sha256Bytes(publicKey);

  let payloadHash: Uint8Array;
  let actionTag: string;
  const bucket: BucketName = opts.bucket ?? "ColdPq";
  const wasmHash = (opts.pinnedWasmHash ?? "").replace(/^0x/i, "");
  if (opts.action === "withdraw") {
    actionTag = "withdraw";
    if (!opts.recipient || !opts.tokenId) {
      throw new Error("Recipient and token are required for pq_withdraw.");
    }
    payloadHash = buildPqWithdrawPayloadHash({
      recipient: opts.recipient,
      tokenId: opts.tokenId,
      bucket,
      amountStroops: opts.amountStroops || "0",
    });
  } else {
    actionTag = "detach";
    const wasmBytes = hexToBytes(wasmHash);
    if (wasmBytes.length !== 32) {
      throw new Error("Pinned WASM hash must be 32 bytes (64 hex characters).");
    }
    payloadHash = sha256Bytes(wasmBytes);
  }

  const msg = buildPqActionMessage({
    networkPassphrase: opts.networkPassphrase,
    contractId: opts.vaultId,
    actionTag,
    nonce: BigInt(opts.nonce),
    payloadHash,
  });

  const signature = dsa.sign(msg, secretKey, { context: CONTEXT });
  const pkHex = bytesToHex(publicKey);
  const sigHex = bytesToHex(signature);
  const pqSigJson = JSON.stringify({ public_key: pkHex, signature: sigHex });

  const invokeArgs =
    opts.action === "withdraw"
      ? [
          "pq_withdraw",
          "--to",
          String(opts.recipient),
          "--token",
          String(opts.tokenId),
          "--bucket",
          String(bucketToU32(bucket)),
          "--amount",
          String(opts.amountStroops || "0"),
          "--nonce",
          String(opts.nonce),
          "--pq_sig",
          pqSigJson,
        ]
      : [
          "pq_detach_from_fleet",
          "--pinned_wasm_hash",
          wasmHash,
          "--nonce",
          String(opts.nonce),
          "--pq_sig",
          pqSigJson,
        ];

  const quoted = invokeArgs.map((a) => (a.startsWith("{") ? `'${a}'` : a)).join(" ");
  const network = opts.networkPassphrase === TESTNET_PASSPHRASE ? "--network testnet" : `--rpc-url <RPC_URL> --network-passphrase "${opts.networkPassphrase}"`;
  const cliCommand = `stellar contract invoke --id ${opts.vaultId} ${network} --source-account <FEE_PAYER_ALIAS> -- ${quoted}`;

  return {
    pkHashHex: bytesToHex(pkHash),
    pkBytes: publicKey.length,
    sigBytes: signature.length,
    pkHex,
    sigHex,
    payloadHashHex: bytesToHex(payloadHash),
    invokeArgs,
    cliCommand,
  };
}
