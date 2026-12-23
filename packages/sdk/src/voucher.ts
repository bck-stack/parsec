import { Address, Keypair, StrKey, hash as sha256 } from "@stellar/stellar-sdk";
import { bytesToHex, concatBytes, i128ToBeBytes, u64ToBeBytes } from "./pq-payloads.js";

const VOUCHER_DOMAIN = new TextEncoder().encode("parsec:mpp:v1");

export interface VoucherParams {
  networkPassphrase: string;
  contractId: string;
  channelId: bigint | number;
  cumulativeAmount: bigint;
  seq: bigint | number;
}

export function prepareVoucherMessage(params: VoucherParams): Uint8Array {
  const netId = new Uint8Array(sha256(Buffer.from(params.networkPassphrase, "utf8")));
  const contractXdr = new Uint8Array(
    Address.fromString(params.contractId).toScVal().toXDR()
  );
  const cidBytes = u64ToBeBytes(params.channelId);
  const amtBytes = i128ToBeBytes(params.cumulativeAmount);
  const seqBytes = u64ToBeBytes(params.seq);
  return concatBytes(VOUCHER_DOMAIN, netId, contractXdr, cidBytes, amtBytes, seqBytes);
}

export function signVoucher(ed25519Seed32: Uint8Array, msg: Uint8Array): Uint8Array {
  if (ed25519Seed32.length !== 32) {
    throw new Error("Ed25519 seed must be 32 bytes");
  }
  const kp = Keypair.fromRawEd25519Seed(Buffer.from(ed25519Seed32));
  return new Uint8Array(kp.sign(Buffer.from(msg)));
}

export function verifyVoucher(
  ed25519PublicKey32: Uint8Array,
  msg: Uint8Array,
  sig64: Uint8Array
): boolean {
  if (ed25519PublicKey32.length !== 32 || sig64.length !== 64) {
    return false;
  }
  const pub = Keypair.fromPublicKey(
    StrKey.encodeEd25519PublicKey(Buffer.from(ed25519PublicKey32))
  );
  return pub.verify(Buffer.from(msg), Buffer.from(sig64));
}

/** A single client-signed voucher as carried by `Authorization: Stellar-Voucher <payload>`. */
export interface VoucherAuthorization {
  channelId: string;
  cumulativeStroops: string;
  seq: number;
  sigHex: string;
}

/**
 * Verifies one voucher exactly as `parsec-channel.settle_voucher` does: Ed25519 over
 * `prepareVoucherMessage(network, contract, channelId, cumulative, seq)` with the channel's
 * `commitment_ed25519_pk`. Returns false on any malformed input instead of throwing.
 */
export function verifyVoucherSignature(params: {
  networkPassphrase: string;
  contractId: string;
  ed25519PubkeyHex: string;
  channelId: bigint | number | string;
  cumulativeStroops: bigint | string;
  seq: bigint | number;
  sigHex: string;
}): boolean {
  if (!/^[0-9a-fA-F]{64}$/.test(params.ed25519PubkeyHex) || !/^[0-9a-fA-F]{128}$/.test(params.sigHex)) {
    return false;
  }
  try {
    const msg = prepareVoucherMessage({
      networkPassphrase: params.networkPassphrase,
      contractId: params.contractId,
      channelId: BigInt(params.channelId),
      cumulativeAmount: BigInt(params.cumulativeStroops),
      seq: BigInt(params.seq),
    });
    return verifyVoucher(
      new Uint8Array(Buffer.from(params.ed25519PubkeyHex, "hex")),
      msg,
      new Uint8Array(Buffer.from(params.sigHex, "hex"))
    );
  } catch {
    return false;
  }
}

/**
 * Parses `Stellar-Voucher <payload>` where `<payload>` is JSON or base64(JSON) with
 * `channelId`, `cumulativeStroops`, `seq` and `sigHex`. Returns null when the scheme or the
 * payload shape is wrong. The signature itself is checked by `verifyVoucherSignature`.
 */
export function parseVoucherAuthorization(header: string | undefined | null): VoucherAuthorization | null {
  if (!header) return null;
  const match = /^\s*Stellar-Voucher\s+(.+)$/i.exec(header);
  if (!match) return null;
  const raw = match[1]!.trim();
  let obj: unknown;
  try {
    obj = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8"));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  const o = obj as Record<string, unknown>;
  const channelId = typeof o.channelId === "number" ? String(o.channelId) : o.channelId;
  const cumulative = typeof o.cumulativeStroops === "number" ? String(o.cumulativeStroops) : o.cumulativeStroops;
  const seq = typeof o.seq === "string" && /^\d+$/.test(o.seq) ? Number(o.seq) : o.seq;
  const sigHex = o.sigHex ?? o.signatureHex;
  if (
    typeof channelId !== "string" ||
    !/^\d+$/.test(channelId) ||
    typeof cumulative !== "string" ||
    !/^\d+$/.test(cumulative) ||
    typeof seq !== "number" ||
    !Number.isSafeInteger(seq) ||
    seq <= 0 ||
    typeof sigHex !== "string" ||
    !/^[0-9a-fA-F]{128}$/.test(sigHex)
  ) {
    return null;
  }
  return { channelId, cumulativeStroops: cumulative, seq, sigHex };
}

/** Builds the `Authorization` header value for one signed voucher (base64 JSON payload). */
export function formatVoucherAuthorization(v: VoucherAuthorization): string {
  return `Stellar-Voucher ${Buffer.from(JSON.stringify(v), "utf8").toString("base64")}`;
}

export interface StreamTokenTick {
  seq: number;
  tokensStreamed: number;
  cumulativeStroops: string;
  voucherSigHex: string;
  elapsedMs: number;
}

export class StreamSession {
  public readonly networkPassphrase: string;
  public readonly contractId: string;
  public readonly channelId: bigint;
  public readonly rateStroopsPerToken: bigint;
  private readonly ed25519Seed32: Uint8Array;
  private readonly startedAtMs: number;

  public seq = 0;
  public tokensStreamed = 0;
  public cumulativeStroops = 0n;
  public lastVoucherSigHex = "";

  constructor(opts: {
    networkPassphrase: string;
    contractId: string;
    channelId: bigint | number;
    rateStroopsPerToken: bigint | number;
    ed25519Seed32: Uint8Array;
    initialSeq?: number;
    initialStroops?: bigint;
  }) {
    this.networkPassphrase = opts.networkPassphrase;
    this.contractId = opts.contractId;
    this.channelId = BigInt(opts.channelId);
    this.rateStroopsPerToken = BigInt(opts.rateStroopsPerToken);
    this.ed25519Seed32 = opts.ed25519Seed32;
    this.seq = opts.initialSeq ?? 0;
    this.cumulativeStroops = opts.initialStroops ?? 0n;
    this.startedAtMs = performance.now();
  }

  public issueNextTokenVoucher(tokens = 1): StreamTokenTick {
    if (tokens <= 0) {
      throw new Error("tokens must be positive");
    }
    this.seq += 1;
    this.tokensStreamed += tokens;
    this.cumulativeStroops += this.rateStroopsPerToken * BigInt(tokens);

    const msg = prepareVoucherMessage({
      networkPassphrase: this.networkPassphrase,
      contractId: this.contractId,
      channelId: this.channelId,
      cumulativeAmount: this.cumulativeStroops,
      seq: this.seq,
    });
    const sig = signVoucher(this.ed25519Seed32, msg);
    this.lastVoucherSigHex = bytesToHex(sig);

    return {
      seq: this.seq,
      tokensStreamed: this.tokensStreamed,
      cumulativeStroops: this.cumulativeStroops.toString(),
      voucherSigHex: this.lastVoucherSigHex,
      elapsedMs: Number((performance.now() - this.startedAtMs).toFixed(2)),
    };
  }
}

/**
 * Fresh random 32-byte Ed25519 seed from the platform CSPRNG (`crypto.getRandomValues`, available
 * in browsers and Node 19+). Browsers and `parsec pay` use one per session as the MPP session
 * voucher key and register only its public key with `POST /api/mpp/session`; no voucher seed is
 * ever hardcoded or published.
 */
export function generateEphemeralEd25519Seed(): Uint8Array {
  const cryptoApi = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (!cryptoApi?.getRandomValues) {
    throw new Error("crypto.getRandomValues is not available; cannot generate an ephemeral voucher key");
  }
  return cryptoApi.getRandomValues(new Uint8Array(32));
}

/** Raw 32-byte Ed25519 public key for a 32-byte seed. */
export function ed25519PublicKeyFromSeed(ed25519Seed32: Uint8Array): Uint8Array {
  if (ed25519Seed32.length !== 32) {
    throw new Error("Ed25519 seed must be 32 bytes");
  }
  const kp = Keypair.fromRawEd25519Seed(Buffer.from(ed25519Seed32));
  return new Uint8Array(kp.rawPublicKey());
}

/** One client-signed MPP voucher: `ed25519(prepareVoucherMessage(channel, cumulative, seq))`. */
export interface SignedVoucher {
  seq: number;
  cumulativeStroops: string;
  signatureHex: string;
}

export interface VoucherBatchParams {
  networkPassphrase: string;
  contractId: string;
  channelId: bigint | number | string;
  rateStroopsPerToken: bigint | number | string;
  /** Last sequence already covered (the session cursor); the first voucher uses `startSeq + 1`. */
  startSeq: number;
  /** Cumulative stroops already covered; voucher `k` commits to `startStroops + k * rate`. */
  startStroops: bigint | string;
  count: number;
}

/**
 * Signs `count` consecutive per-token vouchers on the client. The server never needs the
 * signing seed: it verifies each signature against the channel's on-chain commitment key
 * before releasing the matching token.
 */
export function signVoucherBatch(
  params: VoucherBatchParams & { ed25519Seed32: Uint8Array }
): SignedVoucher[] {
  if (!Number.isInteger(params.count) || params.count <= 0) {
    throw new Error("count must be a positive integer");
  }
  const session = new StreamSession({
    networkPassphrase: params.networkPassphrase,
    contractId: params.contractId,
    channelId: BigInt(params.channelId),
    rateStroopsPerToken: BigInt(params.rateStroopsPerToken),
    ed25519Seed32: params.ed25519Seed32,
    initialSeq: params.startSeq,
    initialStroops: BigInt(params.startStroops),
  });
  const out: SignedVoucher[] = [];
  for (let i = 0; i < params.count; i++) {
    const tick = session.issueNextTokenVoucher(1);
    out.push({ seq: tick.seq, cumulativeStroops: tick.cumulativeStroops, signatureHex: tick.voucherSigHex });
  }
  return out;
}

export type VoucherCheck =
  | { ok: true }
  | { ok: false; reason: "sequence" | "amount" | "signature" | "format" };

/**
 * Server-side check of voucher `index` (0-based) in a client-signed batch: it must extend the
 * session cursor by exactly one sequence number and exactly one token's price, and carry a valid
 * Ed25519 signature from the channel commitment key.
 */
export function checkStreamVoucher(
  params: Omit<VoucherBatchParams, "count"> & { commitmentPublicKey32: Uint8Array },
  index: number,
  voucher: SignedVoucher
): VoucherCheck {
  const rate = BigInt(params.rateStroopsPerToken);
  if (!/^[0-9a-fA-F]{128}$/.test(voucher.signatureHex) || !/^\d+$/.test(voucher.cumulativeStroops)) {
    return { ok: false, reason: "format" };
  }
  if (voucher.seq !== params.startSeq + index + 1) {
    return { ok: false, reason: "sequence" };
  }
  const expected = BigInt(params.startStroops) + rate * BigInt(index + 1);
  const cumulative = BigInt(voucher.cumulativeStroops);
  if (cumulative !== expected) {
    return { ok: false, reason: "amount" };
  }
  const msg = prepareVoucherMessage({
    networkPassphrase: params.networkPassphrase,
    contractId: params.contractId,
    channelId: BigInt(params.channelId),
    cumulativeAmount: cumulative,
    seq: voucher.seq,
  });
  const sig = new Uint8Array(Buffer.from(voucher.signatureHex, "hex"));
  return verifyVoucher(params.commitmentPublicKey32, msg, sig) ? { ok: true } : { ok: false, reason: "signature" };
}