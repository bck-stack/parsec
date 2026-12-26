import {
  Address,
  Keypair,
  Operation,
  StrKey,
  hash as sha256,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { hexToBytes } from "./pq-payloads.js";

/**
 * Prepaid shop payments: funding an unmodified `stellar-experimental/one-way-channel` contract
 * from a Parsec vault with one ML-DSA owner signature so an agent can pay any unmodified
 * `@stellar/mpp` channel seller off-chain up to the deposited cap.
 *
 * Security boundaries verified on Stellar Testnet:
 * - Opening/funding the channel requires one ML-DSA-65 owner signature via `ParsecTreasury::__check_auth`,
 *   which enforces the bucket firewall (`ColdPq` / `AgentHot` only; locked `TaxReserve` cannot be touched).
 * - An agent key cannot call `one-way-channel.top_up` (`#7 DelegateNotAuthorized`) and cannot transfer
 *   directly to an unlisted channel (`#10 RecipientNotAllowlisted`).
 * - A stolen `commitmentKey` can only sign commitments payable to the channel's immutable `to` seller
 *   up to the deposited balance.
 * - When the seller closes the channel, unspent tokens return automatically to `from` (the vault) as
 *   untracked balance, which the reconciler sweeps back into the vault's 70/20/10 buckets via
 *   `reconcile_direct_muxed_deposit`.
 * - While a stop card is pressed (`vaultFrozen === true`), `buildPrepaidShopDeployOp` and
 *   `signPrepaidShopVaultAuth` refuse to open a new channel. Funds already inside an open channel
 *   remain claimable by the seller up to signed commitments until `close` or `close_start` +
 *   `refund_waiting_period` + `refund`.
 */

export const PREPAID_SHOP_CHANNEL_REPO = "https://github.com/stellar-experimental/one-way-channel";
export const PREPAID_SHOP_CHANNEL_COMMIT = "25dea1b303495a7a4184af7605bbb7671ff08da6";
export const PREPAID_SHOP_CHANNEL_LICENSE = "Apache-2.0";
export const PREPAID_SHOP_CHANNEL_WASM_HASH =
  "b3977450c338d7a09f07c45803cfbc09edcfbd5e6f3afbe196fc62fbaa37a0a6";

export interface PrepaidShopOpenParams {
  /** Parsec vault contract ID (`C...`) that deploys and funds the channel (`from`). */
  vaultId: string;
  /** SEP-41 token contract ID (`C...`), for example the XLM or USDC SAC. */
  tokenId: string;
  /** Approved seller address (`G...` or `C...`) fixed as `to` in the channel constructor. */
  seller: string;
  /** Agent Ed25519 commitment public key (`G...` strkey or 32-byte raw key). */
  commitmentKey: string | Uint8Array;
  /** Initial deposit in token base units (stroops). Must be > 0. */
  depositStroops: bigint;
  /** Dispute waiting period in ledgers before `refund` after `close_start`. */
  refundWaitingPeriodLedgers: number;
  /** 32-byte deployment salt. */
  salt: Uint8Array;
  /** Optional custom WASM hash; defaults to the pinned unmodified `one-way-channel` hash. */
  wasmHashHex?: string;
  /** Set true when the vault or its kill switch is frozen; refuses opening a new channel. */
  vaultFrozen?: boolean;
}

function commitmentPublicKeyBytes(key: string | Uint8Array): Uint8Array {
  if (typeof key === "string") {
    if (!StrKey.isValidEd25519PublicKey(key)) {
      throw new Error("commitmentKey must be a valid Stellar Ed25519 public key (G...)");
    }
    return new Uint8Array(Keypair.fromPublicKey(key).rawPublicKey());
  }
  if (key.length !== 32) {
    throw new Error(`commitmentKey must be 32 raw bytes, got ${key.length}`);
  }
  return new Uint8Array(key);
}

/**
 * Builds the `createCustomContract` operation that deploys and funds an unmodified
 * `one-way-channel` directly from `vaultId` (`address = vaultId`, `from = vaultId`).
 */
export function buildPrepaidShopDeployOp(params: PrepaidShopOpenParams): xdr.Operation {
  if (params.vaultFrozen) {
    throw new Error("Vault is frozen (stop card or lockdown active); refusing to open a new prepaid shop channel.");
  }
  if (!StrKey.isValidContract(params.vaultId)) {
    throw new Error("vaultId must be a valid Soroban contract ID (C...)");
  }
  if (!StrKey.isValidContract(params.tokenId)) {
    throw new Error("tokenId must be a valid SEP-41 token contract ID (C...)");
  }
  if (!StrKey.isValidEd25519PublicKey(params.seller) && !StrKey.isValidContract(params.seller)) {
    throw new Error("seller must be a valid Stellar G... or C... address");
  }
  if (params.depositStroops <= 0n) {
    throw new Error("depositStroops must be positive");
  }
  if (!Number.isInteger(params.refundWaitingPeriodLedgers) || params.refundWaitingPeriodLedgers <= 0) {
    throw new Error("refundWaitingPeriodLedgers must be a positive integer");
  }
  if (params.salt.length !== 32) {
    throw new Error("salt must be 32 bytes");
  }
  const wasmHash = hexToBytes(params.wasmHashHex ?? PREPAID_SHOP_CHANNEL_WASM_HASH);
  if (wasmHash.length !== 32) {
    throw new Error("wasmHashHex must be 32 bytes (64 hex chars)");
  }
  const commitBytes = commitmentPublicKeyBytes(params.commitmentKey);

  return Operation.createCustomContract({
    address: Address.fromString(params.vaultId),
    wasmHash: Buffer.from(wasmHash),
    salt: Buffer.from(params.salt),
    constructorArgs: [
      Address.fromString(params.tokenId).toScVal(),
      Address.fromString(params.vaultId).toScVal(),
      xdr.ScVal.scvBytes(Buffer.from(commitBytes)),
      Address.fromString(params.seller).toScVal(),
      nativeToScVal(params.depositStroops, { type: "i128" }),
      xdr.ScVal.scvU32(params.refundWaitingPeriodLedgers),
    ],
  });
}

/**
 * Signs the vault's Soroban authorization entry for deploying and funding a `one-way-channel`
 * using one ML-DSA owner signature (`PqSignaturePayload`). Pass `sign: (msg) => signPqAction(sk, alg, msg).signature`
 * so browser bundles keep ML-DSA lazy-loaded.
 */
export function signPrepaidShopVaultAuth(params: {
  entry: xdr.SorobanAuthorizationEntry;
  networkPassphrase: string;
  validUntilLedger: number;
  publicKey: Uint8Array;
  sign: (payloadHash: Uint8Array) => Uint8Array;
  vaultFrozen?: boolean;
}): xdr.SorobanAuthorizationEntry {
  if (params.vaultFrozen) {
    throw new Error("Vault is frozen (stop card or lockdown active); refusing to sign prepaid shop authorization.");
  }
  const raw = params.entry as unknown as {
    credentials: {
      address?: xdr.SorobanAddressCredentials | (() => xdr.SorobanAddressCredentials);
      value?: xdr.SorobanAddressCredentials;
    };
    rootInvocation: xdr.SorobanAuthorizedInvocation;
  };
  const creds = (typeof raw.credentials.address === "function"
    ? raw.credentials.address()
    : raw.credentials.address ?? raw.credentials.value) as unknown as {
    nonce: xdr.Int64;
    signatureExpirationLedger: number | ((v: number) => void);
    signature: xdr.ScVal | ((v: xdr.ScVal) => void);
  };
  if (typeof creds.signatureExpirationLedger === "function") {
    creds.signatureExpirationLedger(params.validUntilLedger);
  } else {
    creds.signatureExpirationLedger = params.validUntilLedger;
  }
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: sha256(Buffer.from(params.networkPassphrase, "utf8")),
      nonce: creds.nonce,
      signatureExpirationLedger: params.validUntilLedger,
      invocation: raw.rootInvocation,
    })
  );
  const payloadHash = new Uint8Array(sha256(preimage.toXDR()));
  const signature = params.sign(payloadHash);
  const sigScVal = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("public_key"), val: xdr.ScVal.scvBytes(Buffer.from(params.publicKey)) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("signature"), val: xdr.ScVal.scvBytes(Buffer.from(signature)) }),
  ]);
  if (typeof creds.signature === "function") {
    creds.signature(sigScVal);
  } else {
    creds.signature = sigScVal;
  }
  return params.entry;
}

/**
 * Builds arguments for `reconcile_direct_muxed_deposit` to credit the remainder refunded to the
 * vault after a `one-way-channel` closes back into the vault's default 70/20/10 buckets.
 */
export function buildPrepaidShopReconcileArgs(params: {
  tokenId: string;
  remainderStroops: bigint;
  closeTxHashHex: string;
  muxedId?: bigint;
}): xdr.ScVal[] {
  if (!StrKey.isValidContract(params.tokenId)) {
    throw new Error("tokenId must be a valid contract ID (C...)");
  }
  if (params.remainderStroops <= 0n) {
    throw new Error("remainderStroops must be positive");
  }
  const txRef = hexToBytes(params.closeTxHashHex);
  if (txRef.length !== 32) {
    throw new Error("closeTxHashHex must be 32 bytes (64 hex chars)");
  }
  return [
    nativeToScVal(params.muxedId ?? 0n, { type: "u64" }),
    Address.fromString(params.tokenId).toScVal(),
    nativeToScVal(params.remainderStroops, { type: "i128" }),
    xdr.ScVal.scvBytes(Buffer.from(txRef)),
  ];
}
