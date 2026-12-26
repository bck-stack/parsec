import { Address, StrKey, hash, nativeToScVal, type rpc, xdr } from "@stellar/stellar-sdk";
import { PQ_SIZES, type PqAlgorithm } from "./pq-payloads.js";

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

/** Warning shown when a refused unlisted recipient mimics an approved address (first 4 + last 4 chars). */
export const LOOKALIKE_RECIPIENT_WARNING = "This looks like your supplier, but it is another address.";

/**
 * Returns the approved address that `recipient` mimics (same first 4 and last 4 characters,
 * different full address), or null when none matches.
 */
export function findLookalikeAddress(
  recipient: string | null | undefined,
  allowlist: readonly string[]
): string | null {
  if (!recipient) return null;
  const target = recipient.trim();
  if (target.length < 8) return null;
  const head = target.slice(0, 4);
  const tail = target.slice(-4);
  for (const raw of allowlist) {
    const approved = raw.trim();
    if (approved.length < 8 || approved === target) continue;
    if (approved.slice(0, 4) === head && approved.slice(-4) === tail) return approved;
  }
  return null;
}

/**
 * Returns the lookalike warning sentence when `recipient` is not on `allowlist` and shares the
 * first 4 and last 4 characters with an address that is.
 */
export function lookalikeRecipientWarning(
  recipient: string | null | undefined,
  allowlist: readonly string[]
): string | null {
  return findLookalikeAddress(recipient, allowlist) ? LOOKALIKE_RECIPIENT_WARNING : null;
}
