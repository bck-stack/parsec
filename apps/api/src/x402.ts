/**
 * Real x402 (v2, `exact` scheme on `stellar:testnet`) payments from a Parsec vault.
 *
 * - Payment requirements come from `@x402/stellar`'s server `ExactStellarScheme` and travel in the
 *   standard `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE` headers
 *   (`@x402/core/http`).
 * - Verification and settlement run `@x402/stellar`'s facilitator `ExactStellarScheme` unchanged
 *   (asset, `transfer` with 3 args, `payTo`, exact amount, fee ceiling, one transfer event, no
 *   sub-invocations, expiration bound, simulation, fee-sponsored resubmission, polling).
 * - One documented extension: `@x402/stellar` 2.35.0 only counts V1 / V2 address credentials as
 *   signed (`getAddressCredentials` returns undefined for the CAP-71 `AddressWithDelegates` arm),
 *   so a vault whose agent signs as its delegate would be reported as
 *   `invalid_exact_stellar_payload_unsupported_credential_type`. {@link createParsecX402Facilitator}
 *   replaces only the facilitator's auth-entry check with {@link validateCap71AuthEntries}, which
 *   applies the same rules and additionally accepts `AddressWithDelegates` entries whose every
 *   delegate signed. The vault's own `__check_auth` (allowlist, per-tx / daily USD caps, `AgentHot`
 *   debit) already ran inside the facilitator's enforcing simulation.
 *
 * The agent side ({@link createParsecX402Payment}) builds `SAC.transfer(vault, payTo, amount)` and the
 * vault's auth entry itself, signs it as a CAP-71 delegate and simulates once in enforcing mode, so
 * the first answer to every payment, however large, comes from the vault's `__check_auth`.
 */
import { randomBytes } from "node:crypto";
import {
  Account,
  Address,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  buildWithDelegatesEntry,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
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
import { ExactStellarScheme as ExactStellarFacilitator } from "@x402/stellar/exact/facilitator";
import { ExactStellarScheme as ExactStellarServer } from "@x402/stellar/exact/server";
import { contractErrorCodeFromEvents, decodeContractError, parseContractErrorCode, withRpcRetry } from "@parsec/sdk";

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
/** Fee ceiling for the fee-sponsored settlement: the vault's `__check_auth` reads two oracles. */
export const X402_MAX_FEE_STROOPS = 2_000_000;
const SIGNATURE_EXPIRATION_LEDGER_TOLERANCE = 2;

type AuthEntry = xdr.SorobanAuthorizationEntry;

interface DelegateNode {
  address: xdr.ScAddress;
  signature: xdr.ScVal;
  nestedDelegates: DelegateNode[];
}

/** `true` for `ScVal::Void` (an unsigned address credential or delegate). */
function isVoid(val: xdr.ScVal): boolean {
  return (val as unknown as { type?: string }).type === "scvVoid";
}

function invalid(reason: string, payer?: string, message?: string): VerifyResponse {
  return { isValid: false, invalidReason: reason, payer, invalidMessage: message };
}

/** `true` when `node` and every nested delegate carry a non-void signature. */
function delegateTreeSigned(node: DelegateNode, facilitator: ReadonlySet<string>): boolean | "facilitator" {
  const addr = Address.fromScAddress(node.address).toString();
  if (facilitator.has(addr)) return "facilitator";
  if (isVoid(node.signature)) return false;
  for (const nested of node.nestedDelegates ?? []) {
    const r = delegateTreeSigned(nested, facilitator);
    if (r !== true) return r;
  }
  return true;
}

/**
 * Auth-entry rules of `@x402/stellar`'s facilitator (`validateAuthEntries`), extended to the
 * CAP-71 `AddressWithDelegates` credential arm:
 * - at least one entry; only address credentials (V1, V2 or with-delegates);
 * - no facilitator address as an authorizer or delegate;
 * - signature expiration within the payment window;
 * - no sub-invocations;
 * - the payer is authorized: its own signature is present, or it is a with-delegates entry with at
 *   least one delegate and every delegate (and nested delegate) signed;
 * - no other entry still needs a signature.
 */
export function validateCap71AuthEntries(params: {
  auth: AuthEntry[];
  facilitatorAddresses: ReadonlySet<string>;
  fromAddress: string;
  maxLedger: number;
}): VerifyResponse | undefined {
  const { auth, facilitatorAddresses, fromAddress, maxLedger } = params;
  if (!auth || auth.length === 0) {
    return invalid("invalid_exact_stellar_payload_no_auth_entries", fromAddress);
  }
  let payerAuthorized = false;
  for (const entry of auth) {
    const creds = entry.credentials as unknown as {
      type: string;
      address?: xdr.SorobanAddressCredentials;
      addressV2?: xdr.SorobanAddressCredentials;
      addressWithDelegates?: { addressCredentials: xdr.SorobanAddressCredentials; delegates: DelegateNode[] };
    };
    let addressCreds: xdr.SorobanAddressCredentials | undefined;
    let delegates: DelegateNode[] | null = null;
    if (creds.type === "sorobanCredentialsAddress") addressCreds = creds.address;
    else if (creds.type === "sorobanCredentialsAddressV2") addressCreds = creds.addressV2;
    else if (creds.type === "sorobanCredentialsAddressWithDelegates" && creds.addressWithDelegates) {
      addressCreds = creds.addressWithDelegates.addressCredentials;
      delegates = creds.addressWithDelegates.delegates ?? [];
    }
    if (!addressCreds) {
      return invalid("invalid_exact_stellar_payload_unsupported_credential_type", fromAddress);
    }
    const c = addressCreds as unknown as {
      address: xdr.ScAddress;
      signatureExpirationLedger: number;
      signature: xdr.ScVal;
    };
    const authAddress = Address.fromScAddress(c.address).toString();
    if (facilitatorAddresses.has(authAddress)) {
      return invalid("invalid_exact_stellar_payload_facilitator_in_auth", fromAddress);
    }
    if (c.signatureExpirationLedger > maxLedger + SIGNATURE_EXPIRATION_LEDGER_TOLERANCE) {
      return invalid("invalid_exact_stellar_signature_expiration_too_far", fromAddress);
    }
    const root = entry.rootInvocation as unknown as { subInvocations: unknown[] };
    if (root.subInvocations.length > 0) {
      return invalid("invalid_exact_stellar_payload_has_subinvocations", fromAddress);
    }
    let signed = !isVoid(c.signature);
    if (!signed && delegates && delegates.length > 0) {
      signed = true;
      for (const d of delegates) {
        const r = delegateTreeSigned(d, facilitatorAddresses);
        if (r === "facilitator") return invalid("invalid_exact_stellar_payload_facilitator_in_auth", fromAddress);
        if (r === false) signed = false;
      }
    }
    if (!signed) {
      return invalid("invalid_exact_stellar_payload_unexpected_pending_signatures", fromAddress);
    }
    if (authAddress === fromAddress) payerAuthorized = true;
  }
  if (!payerAuthorized) {
    return invalid("invalid_exact_stellar_payload_missing_payer_signature", fromAddress);
  }
  return undefined;
}

export interface ParsecX402Facilitator {
  verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse>;
  settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse>;
  getExtra(network: string): Record<string, unknown> | undefined;
  /** Decoded Parsec contract error (`TreasuryError::...`) of a payment that fails simulation. */
  explainSimulationFailure(payload: PaymentPayload): Promise<ContractErrorSummary | null>;
}

export interface ContractErrorSummary {
  code: number;
  name: string;
  qualifiedName: string;
  firstLine: string;
}

/**
 * `@x402/stellar` facilitator with the CAP-71 auth-entry check described at the top of this file.
 * `feePayerSecret` is the facilitator's settlement key (it pays the fee and never authorizes the
 * payment itself; the facilitator rejects payloads that involve it).
 */
export function createParsecX402Facilitator(opts: {
  feePayerSecret: string;
  rpcUrl: string;
  networkPassphrase: string;
  /** Serialises settlements with every other transaction of the fee payer. */
  submit?: <T>(job: () => Promise<T>) => Promise<T>;
}): ParsecX402Facilitator {
  // The scheme builds its own RPC client for every payment, so the retry has to sit on the class.
  withRpcRetry(rpc.Server.prototype);
  const signer = createEd25519Signer(opts.feePayerSecret, X402_NETWORK);
  const scheme = new ExactStellarFacilitator([signer], {
    rpcConfig: { url: opts.rpcUrl },
    maxTransactionFeeStroops: X402_MAX_FEE_STROOPS,
  });
  const patchable = scheme as unknown as {
    validateAuthEntries?: (...args: unknown[]) => VerifyResponse | undefined;
  };
  if (typeof patchable.validateAuthEntries !== "function") {
    throw new Error("@x402/stellar facilitator no longer exposes validateAuthEntries; re-check the CAP-71 extension");
  }
  const facilitatorAddresses = new Set(scheme.getSigners(X402_NETWORK));
  patchable.validateAuthEntries = (invokeOp: unknown, _addrs: unknown, fromAddress: unknown, maxLedger: unknown) =>
    validateCap71AuthEntries({
      auth: (invokeOp as { auth?: AuthEntry[] }).auth ?? [],
      facilitatorAddresses,
      fromAddress: String(fromAddress),
      maxLedger: Number(maxLedger),
    });
  const server = new rpc.Server(opts.rpcUrl);

  return {
    verify: (payload, requirements) => scheme.verify(payload, requirements),
    settle: (payload, requirements) => (opts.submit ?? ((job) => job()))(() => scheme.settle(payload, requirements)),
    getExtra: (network) => scheme.getExtra(network as never),
    async explainSimulationFailure(payload) {
      const txXdr = (payload.payload as { transaction?: unknown }).transaction;
      if (typeof txXdr !== "string") return null;
      try {
        const tx = TransactionBuilder.fromXDR(txXdr, opts.networkPassphrase);
        const sim = await server.simulateTransaction(tx);
        if (!rpc.Api.isSimulationError(sim)) return null;
        const full = String(sim.error);
        const code = parseContractErrorCode(full) ?? contractErrorCodeFromEvents(sim.events);
        if (code === undefined) return { code: -1, name: "HostError", qualifiedName: "HostError", firstLine: full.split("\n")[0] ?? "" };
        const decoded = decodeContractError(code, "TreasuryError");
        return { code: decoded.code, name: decoded.name, qualifiedName: decoded.qualifiedName, firstLine: full.split("\n")[0] ?? "" };
      } catch {
        return null;
      }
    },
  };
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
  preflight: { ok: true } | { ok: false; error: string; contractError: ContractErrorSummary | null };
}

/** Fee of the unsent transaction the simulation needs; the facilitator sets the real one. */
const PLACEHOLDER_FEE = "100";
/** All-zero account: the payload's transaction names no payer, because the facilitator resubmits its operation. */
const NO_ACCOUNT = StrKey.encodeEd25519PublicKey(Buffer.alloc(32));

/** `ContractError` of the Stellar Asset Contract. */
const TOKEN_ERRORS: Record<number, string> = {
  6: "the destination account does not exist on Testnet",
  10: "the vault does not hold that much",
  13: "the destination account does not accept this asset",
};

/**
 * Who refused a payment, read from its diagnostic events. The vault and the token contract number
 * their errors independently (#10 is a refusal in one and a missing balance in the other), so the
 * contract that raised the error decides what the number means.
 */
export function readRefusal(events: unknown, vaultId: string): { vaultErrorCode: number | null; tokenError: string | null } {
  const raised = (Array.isArray(events) ? events : []).flatMap((e) => {
    const { contractId, body } = ((e as { event?: unknown }).event ?? e) as { contractId?: { value: Uint8Array } | null; body?: unknown };
    const code = contractErrorCodeFromEvents(body);
    return code !== undefined && contractId ? [{ by: StrKey.encodeContract(Buffer.from(contractId.value)), code }] : [];
  });
  const byVault = raised.find((r) => r.by === vaultId);
  const byToken = byVault ? undefined : raised[0];
  return { vaultErrorCode: byVault?.code ?? null, tokenError: byToken ? (TOKEN_ERRORS[byToken.code] ?? `the token contract answered error #${byToken.code}`) : null };
}

/** The vault's auth entry for one transfer, signed by `agent` as its CAP-71 delegate. */
async function delegatedEntry(params: {
  vaultId: string;
  token: string;
  args: xdr.ScVal[];
  agent: Keypair;
  validUntil: number;
  networkPassphrase: string;
}): Promise<AuthEntry> {
  const { vaultId, token, args, agent, validUntil, networkPassphrase } = params;
  const unsigned = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(vaultId).toScAddress(),
        nonce: xdr.Int64.fromString(randomBytes(8).readBigInt64BE().toString()),
        signatureExpirationLedger: validUntil,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: Address.fromString(token).toScAddress(), functionName: "transfer", args })
      ),
      subInvocations: [],
    }),
  });
  const entry = buildWithDelegatesEntry({ entry: unsigned, validUntilLedgerSeq: validUntil, delegates: [{ address: agent.publicKey() }] });
  return authorizeEntry(entry, agent, validUntil, networkPassphrase, agent.publicKey());
}

/**
 * Agent side of an x402 payment from a Parsec vault: `SAC.transfer(vault, payTo, amount)` with the
 * vault's auth entry signed by `agent` as its CAP-71 delegate, simulated in enforcing mode. A
 * refusal (for example `TreasuryError::PerTxCapExceeded`) is returned, not thrown, together with the
 * signed transaction, so a caller can show the verdict or put it on the ledger.
 */
export async function createParsecX402Payment(params: {
  paymentRequired: PaymentRequired;
  requirements: PaymentRequirements;
  vaultId: string;
  agent: Keypair;
  rpcUrl: string;
  networkPassphrase: string;
}): Promise<ParsecX402PaymentResult> {
  const { requirements, vaultId, agent, networkPassphrase } = params;
  const server = withRpcRetry(new rpc.Server(params.rpcUrl));
  const args = [
    nativeToScVal(vaultId, { type: "address" }),
    nativeToScVal(requirements.payTo, { type: "address" }),
    nativeToScVal(BigInt(requirements.amount), { type: "i128" }),
  ];
  const { sequence } = await server.getLatestLedger();
  const validUntil = sequence + Math.ceil(requirements.maxTimeoutSeconds / 5);
  const entry = await delegatedEntry({ vaultId, token: requirements.asset, args, agent, validUntil, networkPassphrase });
  const tx = new TransactionBuilder(new Account(NO_ACCOUNT, "0"), { fee: PLACEHOLDER_FEE, networkPassphrase })
    .addOperation(Operation.invokeContractFunction({ contract: requirements.asset, function: "transfer", args, auth: [entry] }))
    .setTimeout(requirements.maxTimeoutSeconds)
    .build();
  const sim = await server.simulateTransaction(tx);
  let preflight: ParsecX402PaymentResult["preflight"] = { ok: true };
  let transaction = tx.toXDR();
  if (rpc.Api.isSimulationError(sim)) {
    const firstLine = String(sim.error).split("\n")[0] ?? "";
    const { vaultErrorCode, tokenError } = readRefusal(sim.events, vaultId);
    const decoded = vaultErrorCode === null ? null : decodeContractError(vaultErrorCode, "TreasuryError");
    preflight = {
      ok: false,
      error: tokenError ?? firstLine,
      contractError: decoded && { code: decoded.code, name: decoded.name, qualifiedName: decoded.qualifiedName, firstLine },
    };
  } else {
    transaction = rpc.assembleTransaction(tx, sim).build().toXDR();
  }
  const payload: PaymentPayload = {
    x402Version: X402_VERSION,
    resource: params.paymentRequired.resource,
    accepted: requirements,
    payload: { transaction },
  };
  return { payload, header: encodePaymentSignatureHeader(payload), preflight };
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
