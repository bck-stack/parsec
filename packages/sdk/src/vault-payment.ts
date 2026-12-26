import {
  Account,
  Address,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  hash,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { withRpcRetry } from "./rpc-retry.js";
import { parsePayee } from "./vault-actions.js";
import { concatBytes, i128ToBeBytes } from "./pq-payloads.js";
import { contractErrorCodeFromEvents, decodeContractError, lookalikeRecipientWarning } from "./stellar.js";

/**
 * Payments an agent signs for a vault with its own Ed25519 key.
 *
 * The signature has the format of an ordinary Stellar account, which the guardian allows per agent
 * (`AgentPolicy.key_signs`), so any x402 facilitator can verify and settle the payment.
 */

export interface ContractErrorSummary {
  code: number;
  name: string;
  qualifiedName: string;
  firstLine: string;
}

export interface VaultTransfer {
  /** Token contract (SAC) the vault pays in. */
  asset: string;
  payTo: string;
  /** Integer amount in the token's smallest unit. */
  amount: string;
  maxTimeoutSeconds: number;
}

export interface SignedVaultPayment {
  /** XDR of the signed transfer. It names no fee payer: the facilitator resubmits its operation. */
  transaction: string;
  preflight: { ok: true } | { ok: false; error: string; contractError: ContractErrorSummary | null };
}

/** Fee of the unsent transaction the simulation needs; the facilitator sets the real one. */
const PLACEHOLDER_FEE = "100";
/** All-zero account: the payload's transaction names no payer. Written out, because a browser has no `Buffer` while this module loads. */
const NO_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

/** `ContractError` of the Stellar Asset Contract. */
const TOKEN_ERRORS: Record<number, string> = {
  6: "the destination account does not exist on Testnet",
  10: "the vault does not hold that much",
  13: "the destination account does not accept this asset",
};

/** The host's note, in the caller's name, that a contract it asked with `try_call` failed. */
function isAnswerReceived(body: unknown): boolean {
  const data = (body as { value?: { data?: xdr.ScVal } } | undefined)?.value?.data;
  const said = data ? (scValToNative(data) as unknown) : null;
  return Array.isArray(said) && said[0] === "contract try_call failed";
}

/** Every contract error in the diagnostic events of a call, with the contract that raised it, in order. */
export function raisedErrors(events: unknown): Array<{ by: string; code: number }> {
  return (Array.isArray(events) ? events : []).flatMap((e) => {
    const { contractId, body } = ((e as { event?: unknown }).event ?? e) as { contractId?: { value: Uint8Array } | null; body?: unknown };
    const code = contractErrorCodeFromEvents(body);
    return code !== undefined && contractId && !isAnswerReceived(body) ? [{ by: StrKey.encodeContract(Buffer.from(contractId.value)), code }] : [];
  });
}

/**
 * Who refused a payment, read from its diagnostic events. The vault and the token contract number
 * their errors independently (#10 is a refusal in one and a missing balance in the other), so the
 * contract that raised the error decides what the number means. The same goes for the contracts a
 * vault asks before it pays: the host repeats their code in an event of the vault ("contract
 * try_call failed"), which is an answer the vault got and not one it gave.
 */
export function readRefusal(events: unknown, vaultId: string): { vaultErrorCode: number | null; tokenError: string | null } {
  const raised = raisedErrors(events);
  const byVault = raised.filter((r) => r.by === vaultId).at(-1);
  const byToken = byVault ? undefined : raised.at(-1);
  return { vaultErrorCode: byVault?.code ?? null, tokenError: byToken ? (TOKEN_ERRORS[byToken.code] ?? `the token contract answered error #${byToken.code}`) : null };
}

/** The vault's auth entry for one transfer, signed with the agent's own key like an ordinary account signs. */
async function signedEntry(params: {
  vaultId: string;
  token: string;
  args: xdr.ScVal[];
  agent: Keypair;
  validUntil: number;
  networkPassphrase: string;
}): Promise<xdr.SorobanAuthorizationEntry> {
  const { vaultId, token, args, agent, validUntil, networkPassphrase } = params;
  const nonce = new DataView(globalThis.crypto.getRandomValues(new Uint8Array(8)).buffer).getBigInt64(0);
  const unsigned = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(vaultId).toScAddress(),
        nonce: xdr.Int64.fromString(nonce.toString()),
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
  return authorizeEntry(unsigned, agent, validUntil, networkPassphrase);
}

/**
 * `SAC.transfer(vault, payTo, amount)` signed by `agent` for the vault and simulated in enforcing
 * mode. A refusal (for example `TreasuryError::PerTxCapExceeded`) is returned, not thrown, together
 * with the signed transaction, so a caller can show the verdict or put it on the ledger.
 */
export async function signVaultTransfer(params: {
  transfer: VaultTransfer;
  vaultId: string;
  agent: Keypair;
  rpcUrl: string;
  networkPassphrase: string;
}): Promise<SignedVaultPayment> {
  const { transfer, vaultId, agent, networkPassphrase } = params;
  const server = withRpcRetry(new rpc.Server(params.rpcUrl));
  const args = [
    nativeToScVal(vaultId, { type: "address" }),
    nativeToScVal(transfer.payTo, { type: "address" }),
    nativeToScVal(BigInt(transfer.amount), { type: "i128" }),
  ];
  const { sequence } = await server.getLatestLedger();
  const validUntil = sequence + Math.ceil(transfer.maxTimeoutSeconds / 5);
  const entry = await signedEntry({ vaultId, token: transfer.asset, args, agent, validUntil, networkPassphrase });
  const tx = new TransactionBuilder(new Account(NO_ACCOUNT, "0"), { fee: PLACEHOLDER_FEE, networkPassphrase })
    .addOperation(Operation.invokeContractFunction({ contract: transfer.asset, function: "transfer", args, auth: [entry] }))
    .setTimeout(transfer.maxTimeoutSeconds)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationError(sim)) return { transaction: rpc.assembleTransaction(tx, sim).build().toXDR(), preflight: { ok: true } };
  const firstLine = String(sim.error).split("\n")[0] ?? "";
  const { vaultErrorCode, tokenError } = readRefusal(sim.events, vaultId);
  const decoded = vaultErrorCode === null ? null : decodeContractError(vaultErrorCode, "TreasuryError");
  return {
    transaction: tx.toXDR(),
    preflight: {
      ok: false,
      error: tokenError ?? firstLine,
      contractError: decoded && { code: decoded.code, name: decoded.name, qualifiedName: decoded.qualifiedName, firstLine },
    },
  };
}

/**
 * The two ledger entries of a vault that only one payment's check reads: the owner's approval of
 * exactly this payment, and the sub-accounts its payee is limited to. Every other entry is the same
 * for all payments of an agent in one token.
 */
export function paymentOwnKeys(p: { vaultId: string; agent: string; asset: string; payTo: string; amount: bigint }): xdr.LedgerKey[] {
  const address = (a: string) => Address.fromString(a).toScVal();
  const raw = [address(p.agent), address(p.asset), address(p.payTo)].map((v) => new Uint8Array(v.toXDR()));
  const payment = hash(Buffer.from(concatBytes(...raw, i128ToBeBytes(p.amount))));
  const entry = (name: string, args: xdr.ScVal[], durability: xdr.ContractDataDurability) =>
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(p.vaultId).toScAddress(),
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), ...args]),
        durability,
      })
    );
  return [
    entry("ApprovedPayment", [xdr.ScVal.scvBytes(payment)], xdr.ContractDataDurability.temporary),
    entry("PayeeIds", [address(p.agent), address(parsePayee(p.payTo).address)], xdr.ContractDataDurability.persistent),
  ];
}

/** `PerTxCapExceeded`, `DailyCapExceeded` and `LimitsNotShown`: what a proof about hidden limits can end. */
const NEEDS_PROOF = new Set([13, 14, 36]);

interface X402Accept extends VaultTransfer {
  scheme: string;
  network: string;
}

export interface X402Purchase {
  status: number;
  body: string;
  /** Null when the server answered without asking for money. */
  payment: { amount: string; asset: string; payTo: string; txHash: string | null } | null;
}

const toBase64 = (value: unknown) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))));
const fromBase64 = <T>(text: string) => JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(text), (c) => c.charCodeAt(0)))) as T;

/**
 * Buys an x402 v2 resource with a vault: request, 402 challenge, signed payment, paid answer. Throws
 * when the price is above `maxAmount` or when the vault contract refuses, with its error name.
 */
export async function buyWithVault(params: {
  url: string;
  init?: { method?: string; headers?: Record<string, string>; body?: string };
  vaultId: string;
  agentSecret: string;
  rpcUrl: string;
  networkPassphrase: string;
  network?: string;
  maxAmount?: bigint;
  /**
   * For a wallet with hidden limits: called once when the wallet wants a proof (#36) or more room than was
   * shown (#13, #14). The payment is signed again afterwards. See `showHiddenLimits` in `@parsec/sdk/prover`.
   */
  showLimits?: (transfer: VaultTransfer) => Promise<unknown>;
  /** Approved addresses of this agent (or lazy loader), used to flag lookalike addresses only when #10 refuses a payment. */
  allowlist?: readonly string[] | (() => Promise<readonly string[]>);
  fetchImpl?: typeof fetch;
}): Promise<X402Purchase> {
  const send = params.fetchImpl ?? fetch;
  const request = (extra: Record<string, string> = {}) =>
    send(params.url, { ...params.init, headers: { ...params.init?.headers, ...extra }, signal: AbortSignal.timeout(60_000) });
  const first = await request();
  if (first.status !== 402) return { status: first.status, body: await first.text(), payment: null };

  const header = first.headers.get("PAYMENT-REQUIRED");
  const challenge = header
    ? fromBase64<{ accepts?: X402Accept[]; resource?: unknown }>(header)
    : ((await first.json()) as { accepts?: X402Accept[]; resource?: unknown });
  const network = params.network ?? "stellar:testnet";
  const accepted = challenge.accepts?.find((a) => a.scheme === "exact" && a.network === network);
  if (!accepted) throw new Error(`the server does not accept an exact payment on ${network}`);
  if (params.maxAmount !== undefined && BigInt(accepted.amount) > params.maxAmount) {
    throw new Error(`the price is ${accepted.amount} units, above the ${params.maxAmount} this call allows`);
  }
  const sign = () =>
    signVaultTransfer({
      transfer: accepted,
      vaultId: params.vaultId,
      agent: Keypair.fromSecret(params.agentSecret),
      rpcUrl: params.rpcUrl,
      networkPassphrase: params.networkPassphrase,
    });
  let signed = await sign();
  if (params.showLimits && !signed.preflight.ok && NEEDS_PROOF.has(signed.preflight.contractError?.code ?? 0)) {
    await params.showLimits(accepted);
    signed = await sign();
  }
  const { transaction, preflight } = signed;
  if (!preflight.ok) {
    const e = preflight.contractError;
    const list = e?.code === 10 && params.allowlist ? (typeof params.allowlist === "function" ? await params.allowlist().catch(() => []) : params.allowlist) : [];
    const warn = e?.code === 10 && list.length > 0 ? lookalikeRecipientWarning(accepted.payTo, list) : null;
    throw new Error(e ? `the vault refused the payment: #${e.code} ${e.qualifiedName}${warn ? ` (${warn})` : ""}` : preflight.error);
  }
  const paid = await request({ "PAYMENT-SIGNATURE": toBase64({ x402Version: 2, resource: challenge.resource, accepted, payload: { transaction } }) });
  const receipt = paid.headers.get("PAYMENT-RESPONSE");
  return {
    status: paid.status,
    body: await paid.text(),
    payment: {
      amount: accepted.amount,
      asset: accepted.asset,
      payTo: accepted.payTo,
      txHash: receipt ? (fromBase64<{ transaction?: string }>(receipt).transaction ?? null) : null,
    },
  };
}
