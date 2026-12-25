/**
 * Real x402 (v2, `exact` scheme on `stellar:testnet`) payments from a Parsec vault.
 *
 * - Payment requirements come from `@x402/stellar`'s server `ExactStellarScheme` and travel in the
 *   standard `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE` headers
 *   (`@x402/core/http`).
 * - Verification and settlement run `@x402/stellar`'s facilitator `ExactStellarScheme` as published.
 *   The vault's own `__check_auth` (allowlist, per-tx / daily USD caps, `AgentHot` debit) runs inside
 *   the facilitator's enforcing simulation and again when the payment settles.
 *
 * The agent signs for the vault with its own Ed25519 key, in the signature format of an ordinary
 * Stellar account, which its guardian-signed policy allows (`AgentPolicy.key_signs`). To a facilitator
 * the payment is an address credential like any other, so public ones such as x402.org settle it too.
 *
 * The agent side ({@link createParsecX402Payment}) builds `SAC.transfer(vault, payTo, amount)` and the
 * vault's auth entry itself and simulates once in enforcing mode, so the first answer to every
 * payment, however large, comes from the vault with its contract error. The stock client
 * `ExactStellarScheme` with `{ ...createEd25519Signer(agentSecret, network), address: vaultId }` pays
 * the same way and only reports refusals less precisely.
 */
import { Address, Keypair, type Transaction, TransactionBuilder, rpc, scValToNative, type xdr } from "@stellar/stellar-sdk";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import type {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import { STELLAR_TESTNET_CAIP2, createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme as ExactStellarClient } from "@x402/stellar/exact/client";
import { ExactStellarScheme as ExactStellarFacilitator } from "@x402/stellar/exact/facilitator";
import { ExactStellarScheme as ExactStellarServer } from "@x402/stellar/exact/server";
import {
  type ContractErrorSummary,
  type SignedVaultPayment,
  decodeContractError,
  readRefusal,
  signVaultTransfer,
  withRpcRetry,
} from "@parsec/sdk";
import { persistentKeysOf } from "./lifetime.js";
import { firstOperation, sorobanDataOf, submitOperation } from "./submit.js";

export {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
  encodePaymentSignatureHeader,
};
export type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse, VerifyResponse };

export const X402_VERSION = 2;
export const X402_NETWORK = STELLAR_TESTNET_CAIP2;
/** Request header carrying the signed payment payload (x402 v2). */
export const PAYMENT_SIGNATURE_HEADER = "PAYMENT-SIGNATURE";
/** Response header carrying the payment requirements (x402 v2). */
export const PAYMENT_REQUIRED_HEADER = "PAYMENT-REQUIRED";
/** Response header carrying the settlement result (x402 v2). */
export const PAYMENT_RESPONSE_HEADER = "PAYMENT-RESPONSE";
/** Price of one `agent-service` unit: 0.05 XLM. */
export const X402_UNIT_PRICE_STROOPS = 500_000n;
export const X402_MAX_UNITS = 1_000;
export const X402_MAX_TIMEOUT_SECONDS = 60;
/**
 * Fee ceiling of this API's facilitator (`maxTransactionFeeStroops`). A vault payment costs about
 * 25,000 stroops, within the package default of 50,000; the higher ceiling keeps a payment that also
 * renews the vault's storage from being refused.
 */
export const X402_MAX_FEE_STROOPS = 2_000_000;


export interface ParsecX402Facilitator {
  verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse>;
  settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse>;
  /**
   * Sends a transfer this API built itself, without a seller. `@x402/stellar` compares the payee with
   * the `to` of the transfer event, and the ledger writes the plain address there and the customer
   * number next to it, so a payment to an `M...` address never passes its check.
   */
  sendTransfer(payload: PaymentPayload): Promise<{ status: "SUCCESS" | "FAILED" | "NOT_FOUND"; hash: string }>;
  getExtra(network: string): Record<string, unknown> | undefined;
  /** Decoded Parsec contract error (`TreasuryError::...`) of a payment that fails simulation. */
  explainSimulationFailure(payload: PaymentPayload): Promise<ContractErrorSummary | null>;
}

/**
 * `@x402/stellar` facilitator that can settle from any account that is free to send, and can decode a vault's refusal.
 * `feePayerSecret` is the facilitator's settlement key (it pays the fee and never authorizes the
 * payment itself; the facilitator rejects payloads that involve it).
 */
export function createParsecX402Facilitator(opts: {
  feePayerSecret: string;
  rpcUrl: string;
  networkPassphrase: string;
  /** Runs a settlement with an account that is free to send it; without one the fee payer sends. */
  submit?: <T>(job: (sender?: Keypair) => Promise<T>) => Promise<T>;
  /** Gets the entries that a settled payment touched. */
  keepAlive?: (keys: xdr.LedgerKey[]) => void;
}): ParsecX402Facilitator {
  // The scheme builds its own RPC client for every payment, so the retry has to sit on the class.
  withRpcRetry(rpc.Server.prototype);
  const schemeOf = (secret: string) =>
    new ExactStellarFacilitator([createEd25519Signer(secret, X402_NETWORK)], { rpcConfig: { url: opts.rpcUrl }, maxTransactionFeeStroops: X402_MAX_FEE_STROOPS });
  const scheme = schemeOf(opts.feePayerSecret);
  const bySender = new Map<string, typeof scheme>();
  const schemeFrom = (sender?: Keypair) => {
    if (!sender) return scheme;
    const own = bySender.get(sender.publicKey()) ?? schemeOf(sender.secret());
    bySender.set(sender.publicKey(), own);
    return own;
  };
  const server = new rpc.Server(opts.rpcUrl);
  const payer = Keypair.fromSecret(opts.feePayerSecret);
  const queued = opts.submit ?? ((job) => job());
  /** The payment is through, so a transaction that cannot be read here is no reason to call it failed. */
  const touched = (payload: PaymentPayload): xdr.LedgerKey[] => {
    try {
      return persistentKeysOf(sorobanDataOf(TransactionBuilder.fromXDR((payload.payload as { transaction: string }).transaction, opts.networkPassphrase) as Transaction));
    } catch (e) {
      console.warn(`[parsec-api] the entries of a settled payment could not be read: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
  };

  return {
    verify: (payload, requirements) => scheme.verify(payload, requirements),
    settle: async (payload, requirements) => {
      const settled = await queued((sender) => schemeFrom(sender).settle(payload, requirements));
      if (settled.success) opts.keepAlive?.(touched(payload));
      return settled;
    },
    sendTransfer: (payload) =>
      queued(async (sender = payer) => {
        const tx = TransactionBuilder.fromXDR((payload.payload as { transaction: string }).transaction, opts.networkPassphrase) as Transaction;
        const { hash, final } = await submitOperation({ server, payer: sender, networkPassphrase: opts.networkPassphrase, operation: firstOperation(tx), data: sorobanDataOf(tx) });
        if (final.status === "SUCCESS") opts.keepAlive?.(touched(payload));
        return { status: final.status, hash };
      }),
    getExtra: (network) => scheme.getExtra(network as never),
    async explainSimulationFailure(payload) {
      const txXdr = (payload.payload as { transaction?: unknown }).transaction;
      if (typeof txXdr !== "string") return null;
      try {
        const tx = TransactionBuilder.fromXDR(txXdr, opts.networkPassphrase);
        const sim = await server.simulateTransaction(tx);
        if (!rpc.Api.isSimulationError(sim)) return null;
        const firstLine = String(sim.error).split("\n")[0] ?? "";
        const { vaultErrorCode, tokenError } = readRefusal(sim.events, payerOf(tx as Transaction));
        if (vaultErrorCode === null) return { code: -1, name: "HostError", qualifiedName: "HostError", firstLine: tokenError ?? firstLine };
        const decoded = decodeContractError(vaultErrorCode, "TreasuryError");
        return { code: decoded.code, name: decoded.name, qualifiedName: decoded.qualifiedName, firstLine };
      } catch {
        return null;
      }
    },
  };
}

/** The wallet a transfer takes the money from: its first argument. */
function payerOf(tx: Transaction): string {
  const body = firstOperation(tx).body as unknown as { invokeHostFunctionOp: { hostFunction: { invokeContract: { args: xdr.ScVal[] } } } };
  return String(scValToNative(body.invokeHostFunctionOp.hostFunction.invokeContract.args[0]!));
}

/** x402 v2 payment requirements for `units` x 0.05 XLM, paid to `payTo` in the XLM SAC. */
export async function buildX402Requirements(params: {
  xlmSacId: string;
  payTo: string;
  units: number;
  facilitatorExtra?: Record<string, unknown>;
  vaultHint?: string;
}): Promise<PaymentRequirements> {
  const server = new ExactStellarServer();
  const amount = (X402_UNIT_PRICE_STROOPS * BigInt(params.units)).toString();
  const asset = await server.parsePrice({ amount, asset: params.xlmSacId }, X402_NETWORK);
  const base: PaymentRequirements = {
    scheme: "exact",
    network: X402_NETWORK,
    asset: asset.asset,
    amount: asset.amount,
    payTo: params.payTo,
    maxTimeoutSeconds: X402_MAX_TIMEOUT_SECONDS,
    extra: {
      ...(asset.extra ?? {}),
      assetSymbol: "XLM",
      decimals: 7,
      ...(params.vaultHint ? { parsecVault: params.vaultHint } : {}),
    },
  };
  return server.enhancePaymentRequirements(
    base,
    { x402Version: X402_VERSION, scheme: "exact", network: X402_NETWORK, extra: params.facilitatorExtra ?? { areFeesSponsored: true } },
    []
  );
}

/** `true` when two requirements describe the same payment (what the server would charge). */
export function sameRequirements(a: PaymentRequirements, b: PaymentRequirements): boolean {
  return (
    a.scheme === b.scheme &&
    a.network === b.network &&
    a.asset === b.asset &&
    a.amount === b.amount &&
    a.payTo === b.payTo &&
    a.maxTimeoutSeconds === b.maxTimeoutSeconds
  );
}

export interface ParsecX402PaymentResult {
  payload: PaymentPayload;
  /** Header value for `PAYMENT-SIGNATURE`. */
  header: string;
  /** Enforcing-mode simulation of the signed payment (the vault's real `__check_auth`). */
  preflight: SignedVaultPayment["preflight"];
}

/**
 * Agent side of an x402 payment from a Parsec vault (see `signVaultTransfer` in `@parsec/sdk`). A
 * refusal is returned, not thrown, together with the signed transaction.
 */
export async function createParsecX402Payment(params: {
  paymentRequired: PaymentRequired;
  requirements: PaymentRequirements;
  vaultId: string;
  agent: Keypair;
  rpcUrl: string;
  networkPassphrase: string;
}): Promise<ParsecX402PaymentResult> {
  const { requirements, vaultId, agent, rpcUrl, networkPassphrase } = params;
  const { transaction, preflight } = await signVaultTransfer({ transfer: requirements, vaultId, agent, rpcUrl, networkPassphrase });
  const payload: PaymentPayload = {
    x402Version: X402_VERSION,
    resource: params.paymentRequired.resource,
    accepted: requirements,
    payload: { transaction },
  };
  return { payload, header: encodePaymentSignatureHeader(payload), preflight };
}

/** Facilitator of the x402 Foundation. It knows nothing about Parsec. */
export const PUBLIC_FACILITATOR_URL = "https://x402.org/facilitator";

/**
 * The same payment with nothing of Parsec in the loop: the stock client of `@x402/stellar` signs with
 * the agent's key, its address is the vault, and a public facilitator verifies and settles.
 */
export async function payThroughPublicFacilitator(params: {
  requirements: PaymentRequirements;
  resourceUrl: string;
  vaultId: string;
  agentSecret: string;
  rpcUrl: string;
  facilitatorUrl?: string;
}): Promise<SettleResponse> {
  const { requirements, vaultId } = params;
  const signer = { ...createEd25519Signer(params.agentSecret, X402_NETWORK), address: vaultId };
  const signed = await new ExactStellarClient(signer, { url: params.rpcUrl }).createPaymentPayload(X402_VERSION, requirements);
  const paymentPayload = { ...signed, accepted: requirements, resource: { url: params.resourceUrl } };
  return settleElsewhere(paymentPayload, requirements, params.facilitatorUrl);
}

/** Lets a facilitator of somebody else check a signed payment and send it. */
export async function settleElsewhere(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements, facilitatorUrl = PUBLIC_FACILITATOR_URL): Promise<SettleResponse> {
  const ask = async <T>(step: "verify" | "settle"): Promise<T> => {
    const res = await fetch(`${facilitatorUrl}/${step}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x402Version: X402_VERSION, paymentPayload, paymentRequirements }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) throw new Error(`${step}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as T;
  };
  const verdict = await ask<VerifyResponse>("verify");
  if (!verdict.isValid) throw new Error(`refused: ${verdict.invalidReason}`);
  return ask<SettleResponse>("settle");
}

/** Builds the 402 body + header for a request. */
export function paymentRequiredFor(params: {
  url: string;
  description: string;
  requirements: PaymentRequirements;
  error?: string;
}): { body: PaymentRequired; header: string } {
  const body: PaymentRequired = {
    x402Version: X402_VERSION,
    error: params.error,
    resource: { url: params.url, description: params.description, mimeType: "application/json" },
    accepts: [params.requirements],
  };
  return { body, header: encodePaymentRequiredHeader(body) };
}

/** Accepts a Stellar account or contract ID; used to validate configured payees. */
export function isStellarAddress(value: string | undefined): value is string {
  if (!value) return false;
  try {
    Address.fromString(value);
    return true;
  } catch {
    return false;
  }
}
