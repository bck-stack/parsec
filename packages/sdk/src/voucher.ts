import { Address, Keypair, StrKey, hash as sha256 } from "@stellar/stellar-sdk";
import { bytesToHex, concatBytes, i128ToBeBytes, u64ToBeBytes } from "./pq.js";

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
