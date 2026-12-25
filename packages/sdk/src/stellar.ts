import {
  Account,
  Address,
  Contract,
  Keypair,
  StrKey,
  Transaction,
  TransactionBuilder,
  authorizeEntry,
  hash,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  PQ_SIZES,
  type PqAlgorithm,
  buildPqActionMessage,
  buildRegisterTokenPayloadHash,
  bytesToHex,
} from "./pq-payloads.js";
import { withRpcRetry } from "./rpc-retry.js";

export interface TwoPassSimulationResult {
  assembledTx: Transaction;
  pass1CpuInstructions: number;
  pass2CpuInstructions: number;
  resourceFee: string;
}

export interface ParsecClientConfig {
  rpcUrl: string;
  networkPassphrase: string;
  priceGuardId?: string;
  fleetManagerId?: string;
  treasuryId?: string;
  channelId?: string;
}

export function buildPqSignatureScVal(
  publicKey: Uint8Array,
  signature: Uint8Array
): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("public_key"),
      val: xdr.ScVal.scvBytes(Buffer.from(publicKey)),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("signature"),
      val: xdr.ScVal.scvBytes(Buffer.from(signature)),
    }),
  ]);
}

export function buildPqKeyCommitmentScValStruct(
  alg: PqAlgorithm,
  pkHash: Uint8Array
): xdr.ScVal {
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

/** One `parsec-price-guard` oracle entry: SEP-40 oracle contract + its own max staleness. */
export interface OracleConfigInput {
  oracle: string;
  maxStalenessSecs: bigint | number;
}

/** `Vec<OracleConfig>` ScVal for `parsec-price-guard` (constructor and `pq_set_oracles`). */
export function buildOracleConfigsScVal(oracles: OracleConfigInput[]): xdr.ScVal {
  return xdr.ScVal.scvVec(
    oracles.map((o) =>
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("max_staleness_secs"),
          val: nativeToScVal(BigInt(o.maxStalenessSecs), { type: "u64" }),
        }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("oracle"), val: Address.fromString(o.oracle).toScVal() }),
      ])
    )
  );
}

/**
 * Contract ID that `createCustomContract` (or `stellar contract deploy --salt`) produces for
 * `deployer` + 32-byte `salt` on `networkPassphrase` (`HashIdPreimage::ContractId` from an address).
 * Lets a browser sign governance payloads for a vault before it exists on-chain.
 */
export function computeDeployedContractId(params: {
  deployer: string;
  salt: Uint8Array;
  networkPassphrase: string;
}): string {
  if (params.salt.length !== 32) throw new Error("salt must be 32 bytes");
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(params.networkPassphrase, "utf8")),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(params.deployer).toScAddress(),
          salt: Buffer.from(params.salt),
        })
      ),
    })
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

function toSafeNumber(val: unknown): number | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "number") return Number.isFinite(val) ? val : undefined;
  if (typeof val === "bigint") return Number(val);
  if (typeof val === "string" && /^\d+$/.test(val)) return Number(val);
  const maybe = val as { toString?: () => string };
  if (typeof maybe.toString === "function") {
    const s = maybe.toString();
    if (/^\d+$/.test(s)) return Number(s);
  }
  return undefined;
}

/**
 * Returns the Soroban CPU instruction budget metered by RPC simulation.
 *
 * Protocol 30 RPC responses (`@stellar/stellar-sdk@17.5.0`) no longer carry
 * `cost.cpuInsns`; the authoritative value is the `instructions` resource of the
 * returned `SorobanTransactionData`. The legacy `cost.cpuInsns` field is used only
 * as a fallback when the transaction data is absent.
 */
export function extractCpuInstructions(
  sim: rpc.Api.SimulateTransactionSuccessResponse
): number {
  const anySim = sim as unknown as {
    transactionData?: { build?: () => xdr.SorobanTransactionData } | xdr.SorobanTransactionData;
    cost?: { cpuInsns?: string | number };
  };
  const td = anySim.transactionData;
  if (td) {
    try {
      const built =
        typeof (td as { build?: unknown }).build === "function"
          ? (td as { build: () => xdr.SorobanTransactionData }).build()
          : (td as xdr.SorobanTransactionData);
      // `@stellar/stellar-sdk@17.5.0` exposes XDR struct members as properties; older
      // releases exposed them as accessor methods. Support both shapes.
      const res = (built as unknown as { resources: unknown }).resources;
      const resources = (typeof res === "function" ? (res as () => unknown).call(built) : res) as {
        instructions: unknown;
      };
      const rawInsns = resources.instructions;
      const insns = toSafeNumber(
        typeof rawInsns === "function" ? (rawInsns as () => unknown).call(resources) : rawInsns
      );
      if (insns !== undefined && insns > 0) {
        return insns;
      }
    } catch {
      // Fall through to the legacy cost field.
    }
  }
  const legacy = toSafeNumber(anySim.cost?.cpuInsns);
  return legacy ?? 0;
}

/** Returns the minimum Soroban resource fee (in stroops) reported by RPC simulation. */
export function extractTransactionFee(
  sim: rpc.Api.SimulateTransactionSuccessResponse
): string {
  const fee = (sim as unknown as { minResourceFee?: string | number }).minResourceFee;
  if (fee === undefined || fee === null) return "0";
  return String(fee);
}

/** Exact Rust error enum names for every Parsec contract, keyed by numeric code. */
export const TREASURY_ERRORS: Record<number, string> = {
  1: "InvalidSplitRule",
  2: "InvalidAmount",
  3: "InvalidDestination",
  4: "InvalidNonce",
  5: "PqAuthFailed",
  6: "VaultLockedDown",
  7: "DelegateNotAuthorized",
  8: "AgentNotFound",
  9: "AgentRevokedOrExpired",
  10: "RecipientNotAllowlisted",
  11: "VelocityLimitExceeded",
  12: "OracleCheckFailed",
  13: "PerTxCapExceeded",
  14: "DailyCapExceeded",
  15: "InsufficientBucketBalance",
  16: "TaxReserveLocked",
  17: "AlreadyReconciled",
  18: "InsufficientUntrackedBalance",
  19: "ArithmeticOverflow",
  20: "TokenNotRegistered",
  21: "InvalidAssetSymbol",
  22: "ReconcilerNotSet",
  23: "TooManyAllowances",
  24: "FleetLockedDown",
  25: "TokenDecimalsUnsupported",
  26: "PayeeIdNotAllowed",
  27: "InvalidValidity",
  28: "FleetNotReadable",
  29: "TooManyPayeeIds",
  30: "SharedCapExceeded",
  31: "NotFrozen",
  32: "BeyondOwnBudget",
  33: "NotYourHelper",
  34: "NoKeyToReport",
  35: "HiddenAndPublic",
  36: "LimitsNotShown",
};

export const SWITCH_ERRORS: Record<number, string> = {
  1: "InvalidNonce",
  2: "PqAuthFailed",
  3: "ArithmeticOverflow",
  4: "Frozen",
  5: "SignerMissing",
  6: "AlreadyAttached",
  7: "NotAttached",
  8: "CardNeeded",
  9: "NoCardContract",
  10: "SharedCapExceeded",
  11: "NotAWallet",
  12: "InvalidAmount",
  13: "NotUnderSwitch",
  14: "TooManySigners",
};

export const CARD_ERRORS: Record<number, string> = {
  1: "NoCard",
  2: "WrongSecret",
  3: "Stopped",
  4: "NotStopped",
  5: "CardUsed",
  6: "SignerMissing",
  7: "NotUnderCard",
  8: "AlreadyAttached",
  9: "NotAttached",
  10: "AlarmAlreadyRaised",
  11: "TooManySigners",
};

/** The code of a stopped vault shares its errors with the vault and adds one answer to agents. */
export const LOCKDOWN_ERRORS: Record<number, string> = { ...TREASURY_ERRORS, 100: "FleetEmergencyLockdown" };

export const GUARD_ERRORS: Record<number, string> = {
  1: "InvalidConfig",
  2: "OracleAlreadyExists",
  3: "OracleNotFound",
  4: "InsufficientQuorum",
  5: "OracleDivergence",
  6: "InvalidAmount",
  7: "ArithmeticOverflow",
  8: "InvalidNonce",
  9: "PqAuthFailed",
};

export const CHANNEL_ERRORS: Record<number, string> = {
  1: "InvalidAmount",
  2: "InvalidConfig",
  3: "ChannelNotFound",
  4: "ChannelNotOpen",
  5: "ChannelFrozenOrClosed",
  6: "InvalidSequence",
  7: "InvalidCumulativeAmount",
  8: "InsufficientDeposit",
  9: "OracleCheckFailed",
  10: "UsdCapExceeded",
  11: "CloseNotStarted",
  12: "CloseWindowNotElapsed",
  13: "InvalidNonce",
  14: "PqAuthFailed",
  15: "UnauthorizedFunder",
  16: "ArithmeticOverflow",
  17: "TokenNotRegistered",
  18: "InvalidAssetSymbol",
  19: "TokenDecimalsUnsupported",
};

export const FLEET_ERRORS: Record<number, string> = {
  1: "InvalidNonce",
  2: "PqAuthFailed",
  3: "NoPendingUpgrade",
  4: "TimelockNotElapsed",
  5: "InvalidSplitRule",
  6: "ArithmeticOverflow",
  7: "LockdownActive",
  8: "NoAlarm",
};

export const HIDDEN_LIMITS_ERRORS: Record<number, string> = { 1: "InvalidProof" };

export const USD_POLICY_ERRORS: Record<number, string> = {
  1: "AlreadyAttached",
  2: "NotAttached",
  3: "InvalidTerms",
  4: "TooManySigners",
  5: "SignerMissing",
  6: "NotAPayment",
  7: "RecipientNotAllowed",
  8: "PerPaymentCapExceeded",
  9: "DailyCapExceeded",
  10: "NoPrice",
  11: "BadSwapPrice",
};

export type ParsecErrorDomain =
  | "TreasuryError"
  | "LockdownError"
  | "GuardError"
  | "ChannelError"
  | "FleetError"
  | "SwitchError"
  | "CardError"
  | "HiddenLimitsError"
  | "UsdPolicyError";

const ERROR_TABLES: Record<ParsecErrorDomain, Record<number, string>> = {
  TreasuryError: TREASURY_ERRORS,
  LockdownError: LOCKDOWN_ERRORS,
  GuardError: GUARD_ERRORS,
  ChannelError: CHANNEL_ERRORS,
  FleetError: FLEET_ERRORS,
  SwitchError: SWITCH_ERRORS,
  CardError: CARD_ERRORS,
  HiddenLimitsError: HIDDEN_LIMITS_ERRORS,
  UsdPolicyError: USD_POLICY_ERRORS,
};

export interface DecodedContractError {
  code: number;
  domain: ParsecErrorDomain | "Unknown";
  name: string;
  /** e.g. `TreasuryError::PerTxCapExceeded` */
  qualifiedName: string;
}

/**
 * The contract error code (`ScErrorContract.contractCode`) that ended a call, from its diagnostic
 * events: the last one, because an inner contract reports before the one that asked it. A `CustomAccount::__check_auth` rejection reaches the caller only as
 * `Error(Auth, InvalidAction)`; the vault's own `TreasuryError` code survives in the events.
 * Works with both the property-based and the accessor-based XDR object models.
 */
export function contractErrorCodeFromEvents(events: unknown): number | undefined {
  const seen = new Set<unknown>();
  const visit = (v: unknown, depth: number): number | undefined => {
    if (!v || typeof v !== "object" || depth > 24 || seen.has(v) || ArrayBuffer.isView(v)) return undefined;
    seen.add(v);
    const o = v as Record<string, unknown>;
    if (o.type === "sceContract" && typeof o.contractCode === "number") return o.contractCode;
    if (typeof o.switch === "function" && typeof o.contractCode === "function") {
      try {
        const arm = (o.switch as () => { name?: string })();
        if (arm?.name === "sceContract") return Number((o.contractCode as () => number)());
      } catch {
        // not an ScError
      }
    }
    const children = Array.isArray(v) ? v : Object.values(o);
    for (const child of children) {
      const found = visit(child, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  if (!Array.isArray(events)) return visit(events, 0);
  for (const event of [...events].reverse()) {
    const code = visit(event, 0);
    if (code !== undefined) return code;
  }
  return undefined;
}

/**
 * Extracts the first `Error(Contract, #N)` code from a Soroban diagnostic string.
 * Returns `undefined` when the failure was not a contract error.
 */
export function parseContractErrorCode(diagnostic: string): number | undefined {
  const match = diagnostic.match(/Error\(Contract,\s*#(\d+)\)/);
  return match ? Number(match[1]) : undefined;
}

/**
 * Maps a numeric Soroban contract error to its exact Rust enum variant name.
 * Code `100` is unique to `LockdownError::FleetEmergencyLockdown`, so it is always
 * resolved to the lockdown image regardless of the requested domain.
 */
export function decodeContractError(
  code: number,
  domain: ParsecErrorDomain
): DecodedContractError {
  const resolvedDomain: ParsecErrorDomain = code === 100 ? "LockdownError" : domain;
  const name = ERROR_TABLES[resolvedDomain][code];
  if (!name) {
    return { code, domain: "Unknown", name: `Unknown#${code}`, qualifiedName: `ContractError #${code}` };
  }
  return { code, domain: resolvedDomain, name, qualifiedName: `${resolvedDomain}::${name}` };
}

export interface AgentPolicyInput {
  agent: string;
  dailyUsdCapE7: bigint;
  perTxUsdCapE7: bigint;
  minIntervalSecs: bigint;
  allowlist: string[];
  expiresAt: bigint;
  revoked: boolean;
  /** Lets the agent's own Ed25519 key sign for the vault like an ordinary Stellar account signs. */
  keySigns?: boolean;
  /** Limits that stay off the ledger. The allowlist is then empty and both caps are 0. */
  hidden?: { contractId: string; rootHex: string } | null;
}

/**
 * Builds the canonical `AgentPolicy` ScVal (Soroban `#[contracttype]` struct = ScMap with
 * symbol keys sorted lexicographically). Its XDR is byte-identical to Rust
 * `policy.to_xdr(&env)`, which is hashed into the `set_agent` ML-DSA payload.
 */
export function buildAgentPolicyScVal(policy: AgentPolicyInput): xdr.ScVal {
  const entries: Array<[string, xdr.ScVal]> = [
    ["agent", Address.fromString(policy.agent).toScVal()],
    [
      "allowlist",
      xdr.ScVal.scvVec(policy.allowlist.map((a) => Address.fromString(a).toScVal())),
    ],
    ["daily_usd_cap_e7", nativeToScVal(policy.dailyUsdCapE7, { type: "i128" })],
    ["expires_at", nativeToScVal(policy.expiresAt, { type: "u64" })],
    [
      "hidden",
      xdr.ScVal.scvVec(
        policy.hidden
          ? [xdr.ScVal.scvSymbol("Yes"), Address.fromString(policy.hidden.contractId).toScVal(), xdr.ScVal.scvBytes(Buffer.from(policy.hidden.rootHex, "hex"))]
          : [xdr.ScVal.scvSymbol("No")]
      ),
    ],
    ["key_signs", xdr.ScVal.scvBool(policy.keySigns ?? false)],
    ["min_interval_secs", nativeToScVal(policy.minIntervalSecs, { type: "u64" })],
    ["per_tx_usd_cap_e7", nativeToScVal(policy.perTxUsdCapE7, { type: "i128" })],
    ["revoked", xdr.ScVal.scvBool(policy.revoked)],
  ];
  return xdr.ScVal.scvMap(
    entries.map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val }))
  );
}

export interface ChannelCursor {
  channelId: string;
  lastSeq: number;
  settledAmount: bigint;
  deposit: bigint;
  recipientAddress: string | null;
  recipientMuxedId: string | null;
  status: number;
  /** Hex of the 32-byte Ed25519 key every voucher for this channel must be signed with. */
  commitmentPkHex: string | null;
  /** `G...` / `C...` account that funded the channel; only it can `top_up`. */
  funder?: string | null;
  /** USD cap (7 decimals) on the total locked deposit, checked at `open_channel` and `top_up`. */
  maxUsdCapE7?: bigint | null;
}

/** One source behind the price guard. Without a price it has no answer for the asset. */
export interface PriceSource {
  contractId: string;
  /** Older answers than this do not count. */
  maxAgeSecs: number;
  priceUsd: number | null;
  /** Unix seconds. */
  updatedAt: number | null;
}

export class ParsecRpcClient {
  public readonly server: rpc.Server;
  public readonly config: ParsecClientConfig;

  constructor(config: ParsecClientConfig) {
    this.config = config;
    this.server = withRpcRetry(new rpc.Server(config.rpcUrl, { allowHttp: config.rpcUrl.startsWith("http://") }));
  }

  /**
   * Executes the mandatory 2-pass Soroban simulation for CAP-87 ML-DSA / CAP-71
   * contract accounts: Pass 1 records auth entries, auth is attached, and
   * Pass 2 meters real enforcing CPU instructions (~2.7M for ML-DSA-65).
   */
  public async simulateTwoPass(
    tx: Transaction,
    authSigner?: (
      entry: xdr.SorobanAuthorizationEntry,
      validUntilLedgerSeq: number
    ) => Promise<xdr.SorobanAuthorizationEntry> | xdr.SorobanAuthorizationEntry
  ): Promise<TwoPassSimulationResult> {
    const sim1 = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim1)) {
      throw new Error(`Simulation pass 1 failed: ${sim1.error}`);
    }
    const pass1CpuInstructions = extractCpuInstructions(sim1);

    const latestLedger = sim1.latestLedger;
    const validUntil = latestLedger + 100;

    let txForPass2 = tx;
    const authEntries = sim1.result?.auth ?? [];
    if (authEntries.length > 0 && authSigner) {
      const signedEntries: xdr.SorobanAuthorizationEntry[] = [];
      for (const entry of authEntries) {
        signedEntries.push(await authSigner(entry, validUntil));
      }
      const op = tx.operations[0] as unknown as {
        auth?: xdr.SorobanAuthorizationEntry[];
      } | undefined;
      if (op && "auth" in op) {
        const rebuilt = TransactionBuilder.fromXDR(
          tx.toXDR(),
          this.config.networkPassphrase
        ) as Transaction;
        const innerOp = rebuilt.operations[0] as unknown as {
          auth: xdr.SorobanAuthorizationEntry[];
        };
        innerOp.auth = signedEntries;
        txForPass2 = rebuilt;
      }
    }

    const sim2 = await this.server.simulateTransaction(txForPass2);
    if (rpc.Api.isSimulationError(sim2)) {
      throw new Error(`Simulation pass 2 failed: ${sim2.error}`);
    }
    const pass2CpuInstructions = extractCpuInstructions(sim2);
    const assembledTx = rpc.assembleTransaction(txForPass2, sim2).build();

    return {
      assembledTx,
      pass1CpuInstructions,
      pass2CpuInstructions,
      resourceFee: sim2.minResourceFee ?? "0",
    };
  }

  public async readContractView<T = unknown>(
    contractId: string,
    method: string,
    args: xdr.ScVal[] = [],
    sourcePublicKey?: string
  ): Promise<T> {
    const retval = await this.readContractViewRaw(contractId, method, args, sourcePublicKey);
    return scValToNative(retval) as T;
  }

  public async readContractViewRaw(
    contractId: string,
    method: string,
    args: xdr.ScVal[] = [],
    sourcePublicKey?: string
  ): Promise<xdr.ScVal> {
    // A simulation ignores the sequence number, so the source account is not looked up.
    const account = new Account(sourcePublicKey ?? Keypair.random().publicKey(), "0");

    const contract = new Contract(contractId);
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: this.config.networkPassphrase,
    })
      .addOperation(contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new Error(`View ${method} on ${contractId} failed: ${sim.error}`);
    }
    if (!sim.result?.retval) {
      throw new Error(`View ${method} returned no value`);
    }
    return sim.result.retval;
  }

  /**
   * Reads the on-chain `parsec-channel` state cursor (`last_seq`, `settled_amount`,
   * `deposit`, recipient muxed ID) for a payment channel. Fields are decoded directly
   * from the returned ScMap so that `MuxedAddress` struct members never need native
   * conversion. Returns `null` when the channel does not exist.
   */
  public async getChannel(channelId: bigint | string | number): Promise<ChannelCursor | null> {
    if (!this.config.channelId) {
      throw new Error("channelId not configured");
    }
    const retval = await this.readContractViewRaw(this.config.channelId, "get_channel", [
      nativeToScVal(BigInt(channelId), { type: "u64" }),
    ]);
    // `Option<ChannelState>`: `None` is encoded as `ScVal::Void`, `Some(s)` as the struct ScMap.
    if (retval.type !== "scvMap") {
      return null;
    }
    const map = retval.map ?? [];
    const field = (name: string): xdr.ScVal | undefined => {
      for (const entry of map) {
        if (scValToNative(entry.key) === name) return entry.val;
      }
      return undefined;
    };
    const asBig = (v: xdr.ScVal | undefined): bigint =>
      v ? BigInt(scValToNative(v) as bigint | number) : 0n;
    const muxedIdVal = field("recipient_muxed_id");
    const muxedIdNative = muxedIdVal ? (scValToNative(muxedIdVal) as unknown) : null;
    const statusVal = field("status");
    const recipientVal = field("recipient_addr");
    const commitmentVal = field("commitment_ed25519_pk");
    const funderVal = field("funder");
    const capVal = field("max_usd_cap_e7");
    return {
      channelId: BigInt(channelId).toString(),
      lastSeq: Number(asBig(field("last_seq"))),
      settledAmount: asBig(field("settled_amount")),
      deposit: asBig(field("deposit")),
      recipientAddress: recipientVal ? String(scValToNative(recipientVal)) : null,
      recipientMuxedId:
        muxedIdNative === null || muxedIdNative === undefined ? null : String(muxedIdNative),
      status: statusVal ? Number(scValToNative(statusVal)) : 0,
      commitmentPkHex:
        commitmentVal && commitmentVal.type === "scvBytes"
          ? bytesToHex(new Uint8Array(scValToNative(commitmentVal) as Uint8Array))
          : null,
      funder: funderVal ? String(scValToNative(funderVal)) : null,
      maxUsdCapE7: capVal ? asBig(capVal) : null,
    };
  }

  public async getGuardedPriceE7(assetSymbol = "XLM") {
    if (!this.config.priceGuardId) {
      throw new Error("priceGuardId not configured");
    }
    const assetScVal = xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("Other"),
      nativeToScVal(assetSymbol, { type: "symbol" }),
    ]);
    return this.readContractView<{
      price_e7: bigint;
      timestamp_median: bigint;
      sources_used: number;
      spread_bps: number;
    }>(this.config.priceGuardId, "get_guarded_price_e7", [assetScVal]);
  }

  /** What each price source of the guard says about an asset right now, and how old that is. */
  public async readPriceSources(assetSymbol = "XLM"): Promise<PriceSource[]> {
    if (!this.config.priceGuardId) throw new Error("priceGuardId not configured");
    const asset = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), nativeToScVal(assetSymbol, { type: "symbol" })]);
    const sources = await this.readContractView<Array<{ oracle: string; max_staleness_secs: bigint }>>(this.config.priceGuardId, "get_oracles");
    return Promise.all(
      sources.map(async ({ oracle, max_staleness_secs }) => {
        const id = String(oracle);
        const [decimals, last] = await Promise.all([
          this.readContractView<number>(id, "decimals").catch(() => null),
          this.readContractView<{ price: bigint; timestamp: bigint } | null>(id, "lastprice", [asset]).catch(() => null),
        ]);
        const known = last && decimals !== null;
        return {
          contractId: id,
          maxAgeSecs: Number(max_staleness_secs),
          priceUsd: known ? Number(last.price) / 10 ** decimals : null,
          updatedAt: known ? Number(last.timestamp) : null,
        };
      })
    );
  }

  public async getFleetStatus() {
    if (!this.config.fleetManagerId) {
      throw new Error("fleetManagerId not configured");
    }
    const raw = await this.readContractView<Record<string, unknown>>(
      this.config.fleetManagerId,
      "get_fleet_status"
    );
    return {
      ...raw,
      normal_wasm_hash:
        raw.normal_wasm_hash instanceof Uint8Array
          ? bytesToHex(raw.normal_wasm_hash)
          : String(raw.normal_wasm_hash),
      lockdown_wasm_hash:
        raw.lockdown_wasm_hash instanceof Uint8Array
          ? bytesToHex(raw.lockdown_wasm_hash)
          : String(raw.lockdown_wasm_hash),
      active_wasm_hash:
        raw.active_wasm_hash instanceof Uint8Array
          ? bytesToHex(raw.active_wasm_hash)
          : String(raw.active_wasm_hash),
    };
  }

  public async listFleetVaults(): Promise<string[]> {
    if (!this.config.fleetManagerId) {
      throw new Error("fleetManagerId not configured");
    }
    return this.readContractView<string[]>(
      this.config.fleetManagerId,
      "list_fleet_vaults"
    );
  }

  public async getBucketBalances(vaultId: string, tokenId: string) {
    return this.readContractView<{
      cold_pq: bigint;
      tax_reserve: bigint;
      agent_hot: bigint;
      total_tracked: bigint;
    }>(vaultId, "get_bucket_balances", [Address.fromString(tokenId).toScVal()]);
  }

  public async getSubAccountTotal(
    vaultId: string,
    muxedId: bigint | number,
    tokenId: string
  ): Promise<bigint> {
    return this.readContractView<bigint>(vaultId, "get_subaccount_total", [
      nativeToScVal(BigInt(muxedId), { type: "u64" }),
      Address.fromString(tokenId).toScVal(),
    ]);
  }
}

export { authorizeEntry };
