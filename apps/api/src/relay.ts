import { randomBytes } from "node:crypto";
import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  hash as sha256,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  ParsecRpcClient,
  type ChannelCursor,
  type ParsecErrorDomain,
  authorizeEntry,
  buildPqKeyCommitmentScValStruct,
  buildPqSignatureScVal,
  bytesToHex,
  decodeContractError,
  encodeSubAccountAddress,
  extractCpuInstructions,
  generatePqKeypair,
  hexToBytes,
  parseContractErrorCode,
  sendSigned,
  withFreshSequence,
  signPqAction,
  stopCardScVal,
  type GuardPolicySnapshot,
  type GuardQuote,
  type GuardianCommitmentObservation,
  type LiveGuardObservation,
  type VaultActionCall,
} from "@parsec/sdk";
import type { ApiConfig } from "./config.js";
import { assertSponsorAgreesOnlyTo } from "./sponsor-guard.js";
import { type TtlStatus, buildTtlTargets, summarizeTtl } from "./ttl.js";

/** Compact, JSON-safe text for an event topic or value (bigints as strings, bytes as hex). */
export function scValToText(val: xdr.ScVal): string {
  let native: unknown;
  try {
    native = scValToNative(val);
  } catch {
    return val.type;
  }
  if (typeof native === "string") return native;
  if (typeof native === "bigint" || typeof native === "number" || typeof native === "boolean") {
    return String(native);
  }
  return JSON.stringify(native, (_key, v: unknown) => {
    if (typeof v === "bigint") return v.toString();
    if (v instanceof Uint8Array) return bytesToHex(v);
    if (v && typeof v === "object" && (v as { type?: string }).type === "Buffer" && Array.isArray((v as { data?: unknown }).data)) {
      return bytesToHex(Uint8Array.from((v as { data: number[] }).data));
    }
    if (v instanceof Map) return Object.fromEntries(v);
    return v;
  });
}

export type RedteamAttack =
  | "over_usd_cap"
  | "unlisted_recipient"
  | "stale_oracle"
  | "divergent_oracle"
  | "locked_vault_agent";

export interface BucketSnapshot {
  cold_pq: string;
  tax_reserve: string;
  agent_hot: string;
  total_tracked: string;
}

export interface SettleVoucherResult {
  txHash: string;
  explorerUrl: string;
  reconcileTxHash: string | null;
  reconcileExplorerUrl: string | null;
  reconcileError: string | null;
  settledStroops: string;
  deltaStroops: string;
  subAccountW: string;
  waterfallSplit: { coldBps: number; reserveBps: number; hotBps: number };
  updatedBuckets: BucketSnapshot | null;
  /** Sponsor `top_up` submitted first because the demo channel was nearly drained, else null. */
  channelTopUp?: ChannelTopUp | null;
  /** Why a needed demo-channel top-up was skipped while the voucher still fit the deposit. */
  channelTopUpWarning?: string | null;
}

export interface RedteamResult {
  attack: RedteamAttack;
  rejected: boolean;
  errorCode: string;
  errorName: string;
  diagnostic: string;
  explanation: string;
}

export interface ChannelCursorResult {
  lastSeq: number;
  settledStroops: string;
  depositStroops: string;
  /** Hex of the on-chain `commitment_ed25519_pk` that must sign every voucher. */
  commitmentPkHex?: string | null;
}

export interface MeteringPrice {
  priceUsd: number;
  priceE7: string;
  timestampMedian: string;
}

export interface SimulateSpendResult {
  allowed: boolean;
  amountXlm: number;
  stroops: string;
  recipient: string;
  /** Exact on-chain `usd_e7` returned by `agent_spend` when the simulation succeeds. */
  usdE7: string | null;
  /** On-chain USD value when allowed; otherwise the live SEP-40 XLM/USD quote times the amount. */
  estimatedUsd: number | null;
  capUsd: number;
  errorCode: string;
  errorName: string;
  diagnostic: string;
  cpuInstructions: number;
}

/**
 * Result of `executeAgentSpend`: the live simulation verdict plus, when the guard allowed it,
 * the submitted Testnet transaction. A blocked spend is never submitted.
 */
export interface ExecuteAgentSpendResult extends SimulateSpendResult {
  executed: boolean;
  txHash: string | null;
  explorerUrl: string | null;
  /**
   * Shared-demo refill submitted before this spend because Vault Alpha's live `AgentHot` was
   * below `AGENT_HOT_REFILL_THRESHOLD_STROOPS` (or the guard reported #15): a sponsor
   * `deposit_muxed` of `AGENT_HOT_REFILL_DEPOSIT_STROOPS` through the 70/20/10 waterfall.
   */
  topUp?: AgentHotTopUp | null;
}

export interface AgentHotTopUp {
  txHash: string;
  explorerUrl: string;
  depositStroops: string;
  agentHotBeforeStroops: string;
  agentHotAfterStroops: string | null;
}

/** Refill Vault Alpha when its live `AgentHot` bucket holds less than 1 XLM. */
export const AGENT_HOT_REFILL_THRESHOLD_STROOPS = 10_000_000n;
/** 10 XLM `deposit_muxed`: +1 XLM AgentHot, +7 XLM ColdPq, +2 XLM time-locked reserve. */
export const AGENT_HOT_REFILL_DEPOSIT_STROOPS = 100_000_000n;
/** `TreasuryError::InsufficientBucketBalance`. */
const INSUFFICIENT_BUCKET_BALANCE = "ContractError #15";

/** Top up the shared demo MPP channel when its remaining `deposit - settled` drops below 1 XLM. */
export const CHANNEL_REFILL_THRESHOLD_STROOPS = 10_000_000n;
/** Size of one sponsor `parsec-channel.top_up` of the demo channel: 5 XLM. */
export const CHANNEL_TOP_UP_STROOPS = 50_000_000n;
/** Margin kept below the channel's USD cap when sizing a top-up, for price moves (1%). */
const CHANNEL_CAP_MARGIN_BPS = 100n;
/** `ChannelStatus::Open`. */
const CHANNEL_STATUS_OPEN = 0;

/** Sponsor `parsec-channel.top_up` submitted before a demo-channel settlement. */
export interface ChannelTopUp {
  channelId: string;
  txHash: string;
  explorerUrl: string;
  amountStroops: string;
  depositBeforeStroops: string;
  depositAfterStroops: string;
  remainingBeforeStroops: string;
}

/** Why the demo channel cannot be topped up automatically. */
export type ChannelTopUpBlock =
  | "ChannelNotOpen"
  | "SponsorNotFunder"
  | "VoucherExceedsRefill"
  | "UsdCapReached"
  | "TopUpFailed";

export type ChannelTopUpPlan =
  | { action: "none"; remainingStroops: bigint }
  | { action: "top_up"; amountStroops: bigint; remainingStroops: bigint }
  | { action: "blocked"; code: ChannelTopUpBlock; reason: string; remainingStroops: bigint };

/** Thrown by `settleVoucher` when the demo channel cannot cover the voucher and cannot be refilled. */
export class ChannelTopUpError extends Error {
  constructor(
    public readonly code: ChannelTopUpBlock,
    message: string
  ) {
    super(message);
    this.name = "ChannelTopUpError";
  }
}

const xlm = (stroops: bigint) => (Number(stroops) / 1e7).toString();

/**
 * Decides whether the shared demo channel needs a sponsor `top_up` before settling a voucher for
 * `requestedCumulativeStroops`. It tops up `CHANNEL_TOP_UP_STROOPS` (5 XLM) when the remaining
 * balance is below `CHANNEL_REFILL_THRESHOLD_STROOPS` (1 XLM) or the deposit cannot cover the
 * voucher, shrinking the amount to stay 1% under the on-chain USD cap on the total deposit. A
 * voucher that exceeds the deposit by more than one top-up is never refilled, so one oversized
 * voucher cannot pull an unbounded amount from the sponsor.
 */
export function planChannelTopUp(input: {
  channelId: string;
  depositStroops: bigint;
  settledStroops: bigint;
  requestedCumulativeStroops: bigint;
  status: number;
  funder: string | null;
  sponsor: string | null;
  maxUsdCapE7: bigint | null;
  priceE7: bigint | null;
}): ChannelTopUpPlan {
  const remainingStroops = input.depositStroops - input.settledStroops;
  const shortfall = input.requestedCumulativeStroops - input.depositStroops;
  if (remainingStroops >= CHANNEL_REFILL_THRESHOLD_STROOPS && shortfall <= 0n) {
    return { action: "none", remainingStroops };
  }
  const id = input.channelId;
  const blocked = (code: ChannelTopUpBlock, reason: string): ChannelTopUpPlan => ({
    action: "blocked",
    code,
    reason,
    remainingStroops,
  });
  if (input.status !== CHANNEL_STATUS_OPEN) {
    return blocked(
      "ChannelNotOpen",
      `Demo channel #${id} is not Open (status ${input.status}: closing, frozen or closed), so top_up is refused on-chain. Open a new channel with open_channel and point activeChannelId (PARSEC_ACTIVE_CHANNEL_ID) at it.`
    );
  }
  if (!input.sponsor || !input.funder || input.funder !== input.sponsor) {
    return blocked(
      "SponsorNotFunder",
      `Only the channel #${id} funder ${input.funder ?? "(unknown)"} can top_up; configure PARSEC_FEE_PAYER_SECRET with that funded sponsor key on this API.`
    );
  }
  if (shortfall > CHANNEL_TOP_UP_STROOPS) {
    return blocked(
      "VoucherExceedsRefill",
      `Voucher cumulative ${xlm(input.requestedCumulativeStroops)} XLM exceeds the channel #${id} deposit of ${xlm(input.depositStroops)} XLM by more than one ${xlm(CHANNEL_TOP_UP_STROOPS)} XLM demo refill; sign a smaller voucher from GET /api/mpp/session.`
    );
  }
  let amount = CHANNEL_TOP_UP_STROOPS;
  if (input.maxUsdCapE7 !== null && input.priceE7 !== null && input.priceE7 > 0n) {
    // usd_e7 = deposit * price_e7 / 1e7 must stay <= max_usd_cap_e7 (checked on the new total).
    const maxDeposit = (input.maxUsdCapE7 * 10_000_000n * (10_000n - CHANNEL_CAP_MARGIN_BPS)) / (input.priceE7 * 10_000n);
    const headroom = maxDeposit - input.depositStroops;
    if (headroom < amount) amount = headroom;
    const needed = shortfall > 0n ? shortfall : 1n;
    if (amount < needed) {
      return blocked(
        "UsdCapReached",
        `Demo channel #${id} total deposit (${xlm(input.depositStroops)} XLM) is at its $${(Number(input.maxUsdCapE7) / 1e7).toFixed(2)} USD cap, so top_up would fail with ChannelError::UsdCapExceeded (#10). Open a new channel with open_channel and point activeChannelId (PARSEC_ACTIVE_CHANNEL_ID) at it.`
      );
    }
  }
  return { action: "top_up", amountStroops: amount, remainingStroops };
}

/** Thrown when the API does not hold the registered agent key, so it cannot sign agent_spend. */
export class AgentKeyNotConfiguredError extends Error {
  constructor() {
    super(
      "PARSEC_FEE_PAYER_SECRET (the registered Vault Alpha agent key) is not configured on this API, so agent_spend cannot be signed; use POST /api/demo/simulate-spend instead"
    );
  }
}

/** Guardian-signed per-transaction cap used when the live policy cannot be read. */
const DEFAULT_PER_TX_CAP_USD = 1.0;
/** Maximum deviation from $1.00 for USDC to be reported as depeg-healthy. */
const USDC_DEPEG_TOLERANCE = 0.02;
/** Soroban RPC scans at most about 10,000 ledgers per `getEvents` request; stay inside that. */
const EVENTS_WINDOW_LEDGERS = 9_000;
const HOST_STORAGE_BORROW_BUG = "try_borrow_mut";

export interface ContractEventRecord {
  id: string;
  contractId: string;
  contractName: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  topics: string[];
  value: string;
}

export interface ContractEventsResult {
  startLedger: number;
  latestLedger: number;
  events: ContractEventRecord[];
}

export interface P30AuthVerification {
  txHash: string;
  ledger: number | null;
  txStatus: string;
  txVerifiedVia: "soroban-rpc" | "horizon" | "none";
  vaultId: string;
  guardianParamSet: number | null;
  guardianPkHashHex: string | null;
  guardianCommitmentMatches: boolean;
  /** CPU instructions metered by the recorded on-chain enforcing proof. */
  enforcingCpuInstructions: number;
  /** CPU instructions metered by this run's live enforcing-mode simulation (0 when not run). */
  liveEnforcingCpuInstructions: number;
  /**
   * `SKIPPED` when `PARSEC_VAULT_GUARDIAN_SEED_HEX` is not configured (the normal hosted and CI
   * state: the vault custody guardian stays offline by design, so no fresh signature exists).
   */
  liveEnforcingSimulation: "SUCCESS" | "FAILED" | "SKIPPED";
  liveEnforcingError: string | null;
  /** True when recording-mode simulation still fails with `host.0.storage.try_borrow_mut`. */
  recordingModeBugConfirmed: boolean;
  /** `null` when recording mode works, which is the case once the RPC runs the upstream host fix (rs-soroban-env #1783). */
  recordingModeError: string | null;
  /**
   * True when the recorded tx is SUCCESS and the on-chain guardian commitment matches, plus: the
   * fresh enforcing-mode simulation passes (guardian seed configured), or recording mode
   * behaves as documented (guardian offline, simulation `SKIPPED`): the known host error, or success
   * on an RPC that has the upstream fix. Any other recording-mode error is not verified.
   */
  liveRpcVerified: boolean;
  submitted: false;
  xlmSpent: "0";
  latestLedger: number | null;
  elapsedMs: number;
}

export interface ParsecRelay {
  getState(): Promise<Record<string, unknown>>;
  /** Live on-chain `parsec-channel` cursor for the active MPP channel. */
  getChannelCursor(): Promise<ChannelCursorResult | null>;
  /** Live Reflector XLM/USD price via `parsec-price-guard` (SEP-40 median). */
  getXlmPriceUsd(): Promise<MeteringPrice | null>;
  settleVoucher(params: {
    channelId: string;
    cumulativeStroops: string;
    seq: number;
    signatureHex: string;
    muxedId?: string;
  }): Promise<SettleVoucherResult>;
  depositMuxed(params: {
    muxedId: string;
    amountStroops: string;
  }): Promise<{
    txHash: string;
    explorerUrl: string;
    subAccountW: string;
    buckets: BucketSnapshot;
  }>;
  runRedteam(attack: RedteamAttack): Promise<RedteamResult>;
  /** Live Soroban simulation of `VaultAlpha.agent_spend` for a custom XLM amount. */
  simulateSpend(params: { amountXlm: number; recipient?: string }): Promise<SimulateSpendResult>;
  /**
   * Live `VaultAlpha.agent_spend`: simulates first and returns the on-chain block when the guard
   * rejects it; otherwise submits the spend on Testnet with the registered agent key.
   */
  executeAgentSpend?(params: { amountXlm: number; recipient?: string }): Promise<ExecuteAgentSpendResult>;
  qdayLockdown(params: {
    publicKeyHex: string;
    signatureHex: string;
    nonce: string;
    restore?: boolean;
  }): Promise<{
    txHash: string;
    ledger?: number;
    explorerUrl: string;
    cpuInstructions: number;
    ed25519BaselineCpu: number;
    fleetVaultsLocked: number;
    lockdownActive: boolean;
  }>;
  /** Best-effort recent Soroban contract events for the given contracts (RPC retention bound). */
  getRecentContractEvents(params: { contractIds: string[]; limit: number }): Promise<ContractEventsResult>;
  /** Read-only live re-verification of the recorded `CustomAccount::__check_auth` proof. */
  verifyP30Auth(): Promise<P30AuthVerification>;
  /** Live SEP-40 median for any asset symbol via `parsec-price-guard` (used by the HTTP MCP tools). */
  getGuardedPrice?(assetSymbol: string): Promise<GuardedPriceResult>;
  /** Read-only live guard check (prices, policy, buckets, 2 / 20 XLM simulations, fleet mode). */
  observeGuard?(source: LiveGuardObservation["source"]): Promise<LiveGuardObservation>;
  /** Live protocol version, ledger and Reflector XLM + USDC quotes for /api/stats. */
  getLiveTelemetry?(): Promise<LiveTelemetry>;
  /** Live-until ledgers of every contract instance, WASM code and live persistent data entry. */
  getTtlStatus?(): Promise<TtlStatus>;
  /** Runs `job` in the fee payer's submission queue: the network takes one pending transaction per account. */
  withFeePayer?<T>(job: () => Promise<T>): Promise<T>;
  /** Live XLM bucket balances of any Parsec vault (x402 vault, self-service vaults). */
  getVaultBuckets?(vaultId: string, tokenId?: string): Promise<BucketSnapshot | null>;
  /** Deposits 10 XLM into a shared demo vault whose `AgentHot` fell below 1 XLM; null when it still has enough. */
  refillSharedVault?(vaultId: string): Promise<AgentHotTopUp | null>;
  /** Policy of `agent` on a vault that runs this deployment's treasury code; null for anything else. */
  readAgentVault?(contractId: string, agent: string): Promise<{ allowlist: string[] } | null>;
  /** Several guardian-signed orders to one vault in one transaction. */
  submitVaultOrders?(params: VaultOrders): Promise<{ txHash: string; explorerUrl: string }>;
  /** Whether a key still works on a vault, and what reporting it as leaked pays; null when the vault does not know it. */
  readAgentKey?(contractId: string, agent: string): Promise<AgentKeyState | null>;
  /** Hands in a leaked agent key: the vault never accepts it again and pays the finder. */
  reportLeakedKey?(params: LeakReport): Promise<{ txHash: string; explorerUrl: string }>;
  /** Asks Friendbot for test XLM for a new account. */
  fundWithFriendbot?(publicKey: string): Promise<void>;
  /** Guardian commitment and next nonce of a vault that runs this deployment's treasury code; null for anything else. */
  readVaultGuardian?(contractId: string): Promise<{ pkHashHex: string; nonce: string } | null>;
  /** Submits one guardian-signed order to a self-service vault. The sponsor pays the fee and cannot change the order. */
  submitVaultAction?(params: VaultActionParams): Promise<{ txHash: string; explorerUrl: string; ledger: number; cpuInstructions: number }>;
  /** Guardian commitment, next nonce and position of a kill switch that runs this deployment's code; null for anything else. */
  readSwitch?(contractId: string): Promise<KillSwitchState | null>;
  /** The stop card of any contract or account, on this deployment's card contract; null when it has none. */
  readStopCard?(owner: string): Promise<StopCardState | null>;
  /** Uses a card. Whoever holds the secret may, and nobody can undo it but the owner. */
  stopByCard?(owner: string, secretHex: string): Promise<{ txHash: string; explorerUrl: string }>;
  /** Opens a self-service wallet in one transaction. Every order in it carries the visitor's signature. */
  openWallet?(params: WalletOpening): Promise<OpenedWallet>;
  /** Pays 20 more test XLM into a self-service wallet. */
  topUpWallet?(contractId: string): Promise<{ txHash: string; explorerUrl: string }>;
  /** Counts XLM and USDC that reached a wallet by a plain transfer and splits it like any deposit. */
  collectDeposits?(contractId: string): Promise<CollectedDeposit[]>;
  /** Read-only view of a vault: guardian, nonce, policy, buckets and a simulated over-cap spend. */
  inspectCustomVault?(params: { contractId: string; agent: string; recipient: string }): Promise<CustomVaultInspection>;
}

/** Test XLM in every new self-service vault: 2 for the agent, 14 in savings, 4 time-locked. */
export const CUSTOM_VAULT_DEPOSIT_STROOPS = 200_000_000n;
/** And 0.50 test USDC, 0.05 of it for the agent: x402 sellers on Stellar usually ask for USDC. */
const CUSTOM_VAULT_USDC_STROOPS = 5_000_000n;
/** The sponsor buys this much USDC on the Testnet exchange when it holds less than one deposit. */
const TESTNET_USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
const USDC_PURCHASE = "10";
const USDC_PURCHASE_MAX_XLM = "100";

const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.entries(fields).map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val })));
/** One call in the list that `parsec-batch` runs. */
const batchedCall = (contractId: string, method: string, args: xdr.ScVal[]) =>
  struct({ args: xdr.ScVal.scvVec(args), contract: Address.fromString(contractId).toScVal(), function: xdr.ScVal.scvSymbol(method) });

interface SubmittedTx {
  txHash: string;
  ledger: number;
  cpuInstructions: number;
  returnValue: xdr.ScVal | undefined;
}

export interface VaultActionParams {
  contractId: string;
  call: VaultActionCall;
  nonce: bigint;
  publicKey: Uint8Array;
  signature: Uint8Array;
  /** Stopped wallets whose approved but unmade payments end in the same transaction, before a resume and after a stop. */
  cancelPendingOn?: string[];
}

export interface VaultOrders {
  contractId: string;
  publicKey: Uint8Array;
  /** Each signed for the nonce it runs at. */
  orders: Array<{ call: VaultActionCall; nonce: bigint; signature: Uint8Array }>;
  label: string;
}

export interface AgentKeyState {
  revoked: boolean;
  /** Set aside in the vault for whoever hands the key in. */
  reward: { tokenId: string; amountStroops: string } | null;
}

export interface LeakReport {
  contractId: string;
  /** `G...` of the leaked key. */
  agent: string;
  finder: string;
  /** Ed25519 signature of the leaked key over `buildLeakReportMessage`. */
  signatureHex: string;
}

export interface KillSwitchState {
  pkHashHex: string;
  nonce: string;
  frozen: boolean;
  /** The card was used: only the owner with a new card opens again. */
  stoppedByCard: boolean;
  hasCard: boolean;
  /** One 24-hour cap over all wallets of the owner; null without one. */
  sharedCap: { capUsd: number; spentUsd: number } | null;
}

export interface StopCardState {
  hashHex: string;
  /** Ledger in which the card was used; null while it is unused. */
  stoppedAt: number | null;
}

export interface WalletOpening {
  /** ID the salt produces; the visitor's signatures are made for it. */
  contractId: string;
  saltHex: string;
  guardianPublicKey: Uint8Array;
  /** The switch the wallet follows. With a salt it is deployed in the same transaction. */
  killSwitch: { contractId: string; saltHex?: string; /** SHA-256 of the secret on a new switch's stop card. */ cardHashHex?: string };
  /** One signed order to an existing switch, such as putting the new wallet under the shared cap. */
  switchOrder?: { call: VaultActionCall; nonce: bigint; signature: Uint8Array };
  /** `buildOpeningOrders`, each with its signature. */
  orders: Array<{ call: VaultActionCall; signature: Uint8Array }>;
}

export interface OpenedWallet {
  contractId: string;
  killSwitchId: string;
  explorerUrl: string;
  txs: Array<{ label: string; txHash: string; explorerUrl: string }>;
}

export interface CollectedDeposit {
  asset: "XLM" | "USDC";
  amountStroops: string;
  txHash: string;
  explorerUrl: string;
}

export interface CustomVaultInspection {
  contractId: string;
  guardianPkHashHex: string | null;
  paramSet: number | null;
  pqNonce: string | null;
  isLockdownImage: boolean | null;
  /** Frozen by its own guardian. */
  frozen: boolean | null;
  tokenSymbolXlm: string | null;
  policy: { perTxUsd: number; dailyUsd: number; allowlist: string[]; expiresAt: string; revoked: boolean } | null;
  buckets: BucketSnapshot | null;
  usdcBuckets: BucketSnapshot | null;
  killSwitch: (KillSwitchState & { contractId: string }) | null;
  overCapSimulation: { amountXlm: number; allowed: boolean; errorCode: string; errorName: string } | null;
}

export interface LiveTelemetry {
  protocolVersion: number | null;
  latestLedger: number | null;
  xlm: GuardQuote | null;
  usdc: (GuardQuote & { depegHealthy: boolean }) | null;
}

export interface GuardedPriceResult {
  assetSymbol: string;
  priceUsd: number;
  priceE7: string;
  timestampMedian: string;
  sourcesUsed: number;
  spreadBps: number;
}

/**
 * `liveEnforcingError` of `verifyP30Auth` when the offline vault custody guardian seed is absent
 * (the normal state on the hosted API and in CI). Checkers match on this exact text.
 */
export const VAULT_GUARDIAN_NOT_CONFIGURED =
  "PARSEC_VAULT_GUARDIAN_SEED_HEX is not configured on this API (the vault custody guardian is offline by design), so the live enforcing-mode simulation was skipped";

/** Lower-cased 64-hex pk_hash, or null when absent or malformed. */
function pinnedHash(value: string | undefined): string | null {
  return value && /^[0-9a-fA-F]{64}$/.test(value) ? value.toLowerCase() : null;
}

/** Approximate Soroban CPU cost of a classical Ed25519 auth verification. */
export const ED25519_BASELINE_CPU = 820_000;
/** Sub-account number of the first deposit into a self-service vault. */
const SELF_SERVICE_SUB_ACCOUNT = 1;
const DEFAULT_SPLIT = { coldBps: 7000, reserveBps: 2000, hotBps: 1000 };
const MAX_DIAGNOSTIC_CHARS = 1_500;

function explorerTxUrl(txHash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${txHash}`;
}

function toBucketSnapshot(bal: {
  cold_pq: bigint;
  tax_reserve: bigint;
  agent_hot: bigint;
  total_tracked: bigint;
}): BucketSnapshot {
  return {
    cold_pq: bal.cold_pq.toString(),
    tax_reserve: bal.tax_reserve.toString(),
    agent_hot: bal.agent_hot.toString(),
    total_tracked: bal.total_tracked.toString(),
  };
}

export class LiveStellarRelay implements ParsecRelay {
  private readonly cfg: ApiConfig;
  private readonly rpcClient: ParsecRpcClient;
  private readonly recentTxs: Array<{
    label: string;
    txHash: string;
    explorerUrl: string;
    timestamp: string;
  }>;
  /** Serializes sponsor-signed submissions so concurrent requests never reuse a sequence number. */
  private submitQueue: Promise<unknown> = Promise.resolve();

  constructor(cfg: ApiConfig) {
    this.cfg = cfg;
    this.rpcClient = new ParsecRpcClient({
      rpcUrl: cfg.rpcUrl,
      networkPassphrase: cfg.networkPassphrase,
      priceGuardId: cfg.deployment.contracts.priceGuardId,
      fleetManagerId: cfg.deployment.contracts.fleetManagerId,
      channelId: cfg.deployment.contracts.channelId,
    });
    this.recentTxs = [...cfg.deployment.recentTxs];
  }

  /** Registered agent (the sponsor). Read-only simulations need only its public key. */
  private agentPublicKey(): string {
    if (this.cfg.feePayerSecret) return Keypair.fromSecret(this.cfg.feePayerSecret).publicKey();
    if (this.cfg.deployment.sponsorPublicKey) return this.cfg.deployment.sponsorPublicKey;
    throw new Error("PARSEC_FEE_PAYER_SECRET or deployments/testnet.json sponsorPublicKey is required");
  }

  /** In-memory Testnet fee payer used when `PARSEC_FEE_PAYER_SECRET` is unset (never persisted). */
  private ephemeralPayer: { kp: Keypair; funded: Promise<void> | null } | null = null;

  /**
   * Fee payer for relay writes. With `PARSEC_FEE_PAYER_SECRET` set it is that account. Otherwise,
   * on Testnet only, a random keypair is generated in memory and funded once through Friendbot
   * on the first write; only its public key is logged. Read-only routes never call this, so they
   * keep spending 0 XLM and need no funded account.
   */
  private async getSponsorKeypair(): Promise<Keypair> {
    if (this.cfg.feePayerSecret) return Keypair.fromSecret(this.cfg.feePayerSecret);
    if (this.cfg.networkPassphrase !== Networks.TESTNET) {
      throw new Error("PARSEC_FEE_PAYER_SECRET is required for relay writes outside Stellar Testnet");
    }
    if (!this.ephemeralPayer) {
      const kp = this.cfg.local ? Keypair.fromSecret(this.cfg.local.feePayerSecret) : Keypair.random();
      this.ephemeralPayer = { kp, funded: null };
      console.log(
        `[parsec-api] PARSEC_FEE_PAYER_SECRET unset: using ephemeral Testnet fee payer ${kp.publicKey()} (funded via Friendbot on first write)`
      );
    }
    const payer = this.ephemeralPayer;
    payer.funded ??= this.fundWithFriendbot(payer.kp.publicKey()).catch((err) => {
      payer.funded = null;
      throw err;
    });
    await payer.funded;
    return payer.kp;
  }

  public async fundWithFriendbot(publicKey: string): Promise<void> {
    const base = (this.cfg.friendbotUrl || "https://friendbot.stellar.org").replace(/\/+$/, "");
    const res = await fetch(`${base}/?addr=${encodeURIComponent(publicKey)}`, { signal: AbortSignal.timeout(30_000) });
    // Friendbot answers 400 when the account already exists; the account is usable either way.
    if (!res.ok && res.status !== 400) {
      throw new Error(`Friendbot funding failed for ${publicKey}: HTTP ${res.status}`);
    }
    for (let i = 0; i < 10; i++) {
      const found = await this.rpcClient.server.getAccount(publicKey).then(
        () => true,
        () => false
      );
      if (found) return;
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`Friendbot-funded account ${publicKey} is not visible on Soroban RPC yet`);
  }

  /**
   * Pinned vault custody guardian commitment (Vault Alpha/Beta/Gamma): deployments/testnet.json
   * `vaultGuardianPkHashHex`, else the legacy `guardianPkHashHex`, else the commitment of a
   * locally configured `PARSEC_VAULT_GUARDIAN_SEED_HEX`.
   */
  private expectedVaultGuardianPkHashHex(): string | null {
    const dep = this.cfg.deployment;
    const pinned = pinnedHash(dep.vaultGuardianPkHashHex) ?? pinnedHash(dep.guardianPkHashHex);
    if (pinned) return pinned;
    if (this.cfg.vaultGuardianSeedHex) {
      return generatePqKeypair("ml-dsa-65", hexToBytes(this.cfg.vaultGuardianSeedHex)).pkHashHex;
    }
    return null;
  }

  /**
   * Pinned fleet lockdown guardian commitment (`parsec-fleet-manager`): `fleetGuardianPkHashHex`,
   * else the legacy single-key `guardianPkHashHex`, else the server-held fleet guardian seed.
   */
  private expectedFleetGuardianPkHashHex(): string | null {
    const dep = this.cfg.deployment;
    const pinned = pinnedHash(dep.fleetGuardianPkHashHex) ?? pinnedHash(dep.guardianPkHashHex);
    if (pinned) return pinned;
    if (this.cfg.fleetGuardianSeedHex) {
      return generatePqKeypair("ml-dsa-65", hexToBytes(this.cfg.fleetGuardianSeedHex)).pkHashHex;
    }
    return null;
  }

  public withFeePayer<T>(job: () => Promise<T>): Promise<T> {
    // Without a configured key the first job funds the in-memory payer, whoever builds its transaction.
    const run = this.submitQueue.then(() => (this.cfg.local ? this.getSponsorKeypair() : undefined)).then(job);
    this.submitQueue = run.catch(() => undefined);
    return run;
  }

  private submitContractTx(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    label: string
  ): Promise<SubmittedTx> {
    return this.withFeePayer(() => this.submitContractTxUnqueued(contractId, method, args, label));
  }

  private async submitContractTxUnqueued(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    label: string
  ): Promise<SubmittedTx> {
    return this.submitOperationUnqueued(new Contract(contractId).call(method, ...args), method, label, { contractId, args });
  }

  /** Queued sponsor-signed submission of any single Soroban operation. */
  private submitOperation(
    op: xdr.Operation,
    what: string,
    label: string
  ): Promise<SubmittedTx> {
    return this.withFeePayer(() => this.submitOperationUnqueued(op, what, label));
  }

  private async submitOperationUnqueued(
    op: xdr.Operation,
    method: string,
    label: string,
    target?: { contractId: string; args: xdr.ScVal[] }
  ): Promise<SubmittedTx> {
    const sponsor = await this.getSponsorKeypair();
    const { cpuInstructions, ...sent } = await withFreshSequence(async () => {
      const account = await this.rpcClient.server.getAccount(sponsor.publicKey());
      const tx = new TransactionBuilder(account, {
        fee: "100000",
        networkPassphrase: this.cfg.networkPassphrase,
      })
        .addOperation(op)
        .setTimeout(60)
        .build();

      const sim = await this.rpcClient.server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim)) {
        throw new Error(`Simulation failed for ${method}: ${this.describeSimError(String(sim.error))}`);
      }
      if (target) assertSponsorAgreesOnlyTo(sim.result?.auth ?? [], { ...target, tokenIds: [this.cfg.deployment.contracts.xlmSacId, this.cfg.deployment.contracts.usdcSacId] });
      const cpuInstructions = extractCpuInstructions(sim);
      const assembled = rpc.assembleTransaction(tx, sim).build();
      assembled.sign(sponsor);

      return { ...(await sendSigned(this.rpcClient.server, assembled)), cpuInstructions };
    });
    const final = await this.confirm(sent.hash);

    this.recentTxs.unshift({
      label,
      txHash: sent.hash,
      explorerUrl: explorerTxUrl(sent.hash),
      timestamp: new Date().toISOString(),
    });
    if (this.recentTxs.length > 20) {
      this.recentTxs.length = 20;
    }

    return { txHash: sent.hash, ledger: final.ledger, cpuInstructions, returnValue: final.returnValue };
  }

  /** Waits for a submitted transaction and throws unless it succeeded. */
  private async confirm(txHash: string): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
    let final = await this.rpcClient.server.getTransaction(txHash);
    for (let i = 0; i < 30 && final.status === "NOT_FOUND"; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      final = await this.rpcClient.server.getTransaction(txHash);
    }
    if (final.status !== "SUCCESS") throw new Error(`Transaction ${txHash} ended with status ${final.status}`);
    return final;
  }

  private describeSimError(errStr: string): string {
    const code = parseContractErrorCode(errStr);
    const head = errStr.split("\n")[0] ?? errStr;
    return code === undefined ? head : `ContractError #${code} (${head})`;
  }

  public async getChannelCursor(): Promise<ChannelCursorResult | null> {
    if (!this.cfg.deployment.contracts.channelId) {
      return null;
    }
    const ch = await this.rpcClient.getChannel(this.cfg.deployment.activeChannelId || "1");
    if (!ch) {
      return null;
    }
    return {
      lastSeq: ch.lastSeq,
      settledStroops: ch.settledAmount.toString(),
      depositStroops: ch.deposit.toString(),
      commitmentPkHex: ch.commitmentPkHex,
    };
  }

  public async getXlmPriceUsd(): Promise<MeteringPrice | null> {
    if (!this.cfg.deployment.contracts.priceGuardId) {
      return null;
    }
    const price = await this.rpcClient.getGuardedPriceE7("XLM");
    return {
      priceUsd: Number(price.price_e7) / 1e7,
      priceE7: price.price_e7.toString(),
      timestampMedian: price.timestamp_median.toString(),
    };
  }

  public async getGuardedPrice(assetSymbol: string): Promise<GuardedPriceResult> {
    if (!this.cfg.deployment.contracts.priceGuardId) {
      throw new Error("parsec-price-guard is not deployed");
    }
    const symbol = assetSymbol.trim().toUpperCase();
    const price = await this.rpcClient.getGuardedPriceE7(symbol);
    return {
      assetSymbol: symbol,
      priceUsd: Number(price.price_e7) / 1e7,
      priceE7: price.price_e7.toString(),
      timestampMedian: price.timestamp_median.toString(),
      sourcesUsed: price.sources_used,
      spreadBps: price.spread_bps,
    };
  }

  public async getState(): Promise<Record<string, unknown>> {
    const { contracts } = this.cfg.deployment;
    const [latestLedger, price, usdcPrice, fleet, vaults, channel] = await Promise.all([
      this.rpcClient.server.getLatestLedger().catch(() => null),
      contracts.priceGuardId
        ? this.rpcClient.getGuardedPriceE7("XLM").catch(() => null)
        : Promise.resolve(null),
      contracts.priceGuardId
        ? this.rpcClient.getGuardedPriceE7("USDC").catch(() => null)
        : Promise.resolve(null),
      contracts.fleetManagerId
        ? this.rpcClient.getFleetStatus().catch(() => null)
        : Promise.resolve(null),
      // Per-vault detail only for the funded showcase vaults (Alpha, Beta, Gamma); the rest of the
      // fleet is summarized by `fleet_size` so a 25-vault fleet costs the same RPC reads as 3.
      Promise.resolve(contracts.treasuryVaults),
      contracts.channelId
        ? this.rpcClient.getChannel(this.cfg.deployment.activeChannelId || "1").catch(() => null)
        : Promise.resolve(null),
    ]);

    const vaultDetails = await Promise.all(
      (vaults.length > 0 ? vaults : contracts.treasuryVaults).map(async (vid, idx) => {
        const names = ["Vault Alpha", "Vault Beta", "Vault Gamma"];
        const [balances, sub4021, lockdownImage] = await Promise.all([
          contracts.xlmSacId
            ? this.rpcClient.getBucketBalances(vid, contracts.xlmSacId).catch(() => null)
            : Promise.resolve(null),
          contracts.xlmSacId
            ? this.rpcClient.getSubAccountTotal(vid, 4021, contracts.xlmSacId).catch(() => 0n)
            : Promise.resolve(0n),
          this.rpcClient
            .readContractView<boolean>(vid, "is_lockdown_image")
            .catch(() => null),
        ]);
        return {
          name: names[idx] ?? `Vault ${idx + 1}`,
          contractId: vid,
          subAccount4021W: encodeSubAccountAddress(vid, 4021),
          subAccount4021TotalStroops: sub4021.toString(),
          isLockdownImage: lockdownImage,
          buckets: balances ? toBucketSnapshot(balances) : null,
        };
      })
    );

    return {
      protocolVersion: 30,
      network: "Stellar Testnet",
      latestLedger: latestLedger?.sequence ?? null,
      contracts,
      wasmHashes: this.cfg.deployment.wasmHashes,
      activeChannelId: this.cfg.deployment.activeChannelId,
      sampleMuxedAddress: this.cfg.deployment.sampleMuxedAddress,
      deployedAt: this.cfg.deployment.deployedAt ?? null,
      sponsorPublicKey: this.cfg.deployment.sponsorPublicKey ?? null,
      merchantPublicKey: this.cfg.deployment.merchantPublicKey ?? null,
      fleetSize: this.cfg.deployment.fleetSize ?? null,
      fleetLockdownCpu: this.cfg.deployment.fleetLockdownCpu ?? null,
      oracleQuorum: this.cfg.deployment.oracleQuorum ?? null,
      mldsaLockdownCpuInstructions: this.cfg.deployment.mldsaLockdownCpuInstructions ?? 0,
      ed25519BaselineCpu: ED25519_BASELINE_CPU,
      proofs: this.cfg.deployment.proofs ?? {},
      channel: channel
        ? {
            channelId: channel.channelId,
            lastSeq: channel.lastSeq,
            settledStroops: channel.settledAmount.toString(),
            depositStroops: channel.deposit.toString(),
            recipientAddress: channel.recipientAddress,
            recipientMuxedId: channel.recipientMuxedId,
            status: channel.status,
          }
        : null,
      priceGuard: price
        ? {
            asset: "XLM",
            priceUsd: Number(price.price_e7) / 1e7,
            priceE7: price.price_e7.toString(),
            sourcesUsed: price.sources_used,
            spreadBps: price.spread_bps,
            timestampMedian: price.timestamp_median.toString(),
          }
        : null,
      usdcPriceGuard: usdcPrice
        ? (() => {
            const priceUsd = Number(usdcPrice.price_e7) / 1e7;
            return {
              asset: "USDC",
              priceUsd,
              priceE7: usdcPrice.price_e7.toString(),
              sourcesUsed: usdcPrice.sources_used,
              spreadBps: usdcPrice.spread_bps,
              timestampMedian: usdcPrice.timestamp_median.toString(),
              depegHealthy: Math.abs(priceUsd - 1) <= USDC_DEPEG_TOLERANCE,
            };
          })()
        : null,
      fleet: fleet
        ? {
            lockdownActive: Boolean((fleet as { lockdown_active?: boolean }).lockdown_active),
            activeWasmHash: (fleet as { active_wasm_hash?: string }).active_wasm_hash,
            normalWasmHash: (fleet as { normal_wasm_hash?: string }).normal_wasm_hash,
            lockdownWasmHash: (fleet as { lockdown_wasm_hash?: string }).lockdown_wasm_hash,
            tag: String((fleet as { tag?: string }).tag ?? "parsec-fleet-v1"),
            pqNonce: String((fleet as { pq_nonce?: bigint | number }).pq_nonce ?? 0),
            fleetSize: (fleet as { fleet_size?: number }).fleet_size ?? vaultDetails.length,
          }
        : null,
      vaults: vaultDetails,
      recentTxs: this.recentTxs,
    };
  }

  public async settleVoucher(params: {
    channelId: string;
    cumulativeStroops: string;
    seq: number;
    signatureHex: string;
    muxedId?: string;
  }): Promise<SettleVoucherResult> {
    const { channelId: chanContract, treasuryVaults, xlmSacId } = this.cfg.deployment.contracts;
    if (!chanContract) {
      throw new Error("PARSEC_CHANNEL_ID not configured");
    }
    const sigBytes = hexToBytes(params.signatureHex);
    if (sigBytes.length !== 64) {
      throw new Error("Ed25519 voucher signature must be 64 bytes");
    }

    // The channel recipient (vault + W... muxed ID) is fixed on-chain at open_channel time.
    const before = await this.rpcClient.getChannel(params.channelId).catch(() => null);

    // Shared-demo resilience: the demo voucher key is public, so one voucher can drain the demo
    // channel. Refill it from the funded sponsor first so the next visitor can still settle.
    const refill = await this.ensureDemoChannelFunded(params.channelId, before, BigInt(params.cumulativeStroops));

    const args = [
      nativeToScVal(BigInt(params.channelId), { type: "u64" }),
      nativeToScVal(BigInt(params.cumulativeStroops), { type: "i128" }),
      nativeToScVal(BigInt(params.seq), { type: "u64" }),
      xdr.ScVal.scvBytes(Buffer.from(sigBytes)),
    ];
    const settled = await this.submitContractTx(
      chanContract,
      "settle_voucher",
      args,
      `settle_voucher (seq ${params.seq})`
    );

    // `settle_voucher` returns the transferred delta (i128).
    let delta: bigint;
    if (settled.returnValue) {
      delta = BigInt(scValToNative(settled.returnValue) as bigint | number);
    } else {
      delta = BigInt(params.cumulativeStroops) - (before?.settledAmount ?? 0n);
    }

    const vaultId =
      before?.recipientAddress && treasuryVaults.includes(before.recipientAddress)
        ? before.recipientAddress
        : (treasuryVaults[0] ?? chanContract);
    const muxedId = before?.recipientMuxedId ?? params.muxedId ?? "4021";
    const subAccountW = encodeSubAccountAddress(vaultId, muxedId);

    // CAP-84 waterfall reconciliation: credit the direct SAC transfer into 70/20/10 buckets.
    let reconcileTxHash: string | null = null;
    let reconcileError: string | null = null;
    if (delta > 0n && treasuryVaults.includes(vaultId)) {
      try {
        const reconciled = await this.submitContractTx(
          vaultId,
          "reconcile_direct_muxed_deposit",
          [
            nativeToScVal(BigInt(muxedId), { type: "u64" }),
            Address.fromString(xlmSacId).toScVal(),
            nativeToScVal(delta, { type: "i128" }),
            xdr.ScVal.scvBytes(Buffer.from(hexToBytes(settled.txHash))),
          ],
          `reconcile_direct_muxed_deposit (W... #${muxedId})`
        );
        reconcileTxHash = reconciled.txHash;
      } catch (err) {
        reconcileError = err instanceof Error ? err.message : String(err);
      }
    }

    const updated = await this.rpcClient.getBucketBalances(vaultId, xlmSacId).catch(() => null);

    return {
      txHash: settled.txHash,
      explorerUrl: explorerTxUrl(settled.txHash),
      reconcileTxHash,
      reconcileExplorerUrl: reconcileTxHash ? explorerTxUrl(reconcileTxHash) : null,
      reconcileError,
      settledStroops: params.cumulativeStroops,
      deltaStroops: delta.toString(),
      subAccountW,
      waterfallSplit: DEFAULT_SPLIT,
      updatedBuckets: updated ? toBucketSnapshot(updated) : null,
      channelTopUp: refill.topUp,
      channelTopUpWarning: refill.warning,
    };
  }

  /**
   * Sponsor `parsec-channel.top_up(channel_id, funder, amount)`. The channel only accepts a top-up
   * from its recorded funder, so this needs `PARSEC_FEE_PAYER_SECRET` (an ephemeral Friendbot
   * payer is never the funder).
   */
  public async topUpChannel(channelId: string, amountStroops: bigint): Promise<{ txHash: string; explorerUrl: string }> {
    const chanContract = this.cfg.deployment.contracts.channelId;
    if (!chanContract) throw new Error("PARSEC_CHANNEL_ID not configured");
    if (!this.cfg.feePayerSecret) {
      throw new ChannelTopUpError(
        "SponsorNotFunder",
        "PARSEC_FEE_PAYER_SECRET (the channel funder) is required to top_up the demo channel"
      );
    }
    if (amountStroops <= 0n) throw new Error("top_up amount must be positive");
    const sponsor = Keypair.fromSecret(this.cfg.feePayerSecret);
    const { txHash } = await this.submitContractTx(
      chanContract,
      "top_up",
      [
        nativeToScVal(BigInt(channelId), { type: "u64" }),
        Address.fromString(sponsor.publicKey()).toScVal(),
        nativeToScVal(amountStroops, { type: "i128" }),
      ],
      `top_up (channel #${channelId}, ${xlm(amountStroops)} XLM shared-demo refill)`
    );
    return { txHash, explorerUrl: explorerTxUrl(txHash) };
  }

  /**
   * Refill guard run before every settlement of the active demo channel (see `planChannelTopUp`).
   * When a needed top-up is impossible or fails but the voucher still fits the current deposit,
   * the settlement goes ahead with a warning; otherwise it throws a `ChannelTopUpError` that says
   * what to do instead of letting `settle_voucher` fail with `InsufficientDeposit` (#8).
   */
  private async ensureDemoChannelFunded(
    channelId: string,
    before: ChannelCursor | null,
    requestedCumulativeStroops: bigint
  ): Promise<{ topUp: ChannelTopUp | null; warning: string | null }> {
    const none = { topUp: null, warning: null };
    if (!before || channelId !== (this.cfg.deployment.activeChannelId || "1")) return none;
    const base = {
      channelId,
      depositStroops: before.deposit,
      settledStroops: before.settledAmount,
      requestedCumulativeStroops,
      status: before.status,
      funder: before.funder ?? null,
      sponsor: this.cfg.feePayerSecret ? Keypair.fromSecret(this.cfg.feePayerSecret).publicKey() : null,
      maxUsdCapE7: before.maxUsdCapE7 ?? null,
    };
    let plan = planChannelTopUp({ ...base, priceE7: null });
    if (plan.action === "none") return none;
    if (plan.action === "top_up" && base.maxUsdCapE7 !== null && this.cfg.deployment.contracts.priceGuardId) {
      const price = await this.rpcClient.getGuardedPriceE7("XLM").catch(() => null);
      plan = planChannelTopUp({ ...base, priceE7: price ? BigInt(price.price_e7) : null });
    }
    const fits = requestedCumulativeStroops <= before.deposit;
    const giveUp = (code: ChannelTopUpBlock, reason: string) => {
      if (!fits) throw new ChannelTopUpError(code, reason);
      console.warn(`[parsec-api] demo channel #${channelId} top-up skipped: ${reason}`);
      return { topUp: null, warning: reason };
    };
    if (plan.action === "blocked") return giveUp(plan.code, plan.reason);
    if (plan.action !== "top_up") return none;

    try {
      const { txHash, explorerUrl } = await this.topUpChannel(channelId, plan.amountStroops);
      const after = before.deposit + plan.amountStroops;
      console.log(
        `[parsec-api] demo channel #${channelId} topped up by ${xlm(plan.amountStroops)} XLM (remaining was ${xlm(plan.remainingStroops)} XLM): ${txHash}`
      );
      return {
        topUp: {
          channelId,
          txHash,
          explorerUrl,
          amountStroops: plan.amountStroops.toString(),
          depositBeforeStroops: before.deposit.toString(),
          depositAfterStroops: after.toString(),
          remainingBeforeStroops: plan.remainingStroops.toString(),
        },
        warning: null,
      };
    } catch (err) {
      if (err instanceof ChannelTopUpError) return giveUp(err.code, err.message);
      const message = err instanceof Error ? err.message : String(err);
      return giveUp(
        "TopUpFailed",
        `Demo channel #${channelId} top_up failed (${message}). If parsec-channel reports #10 (UsdCapExceeded), the total deposit is at its USD cap: open a new channel with open_channel and point activeChannelId (PARSEC_ACTIVE_CHANNEL_ID) at it; otherwise check the sponsor's XLM balance and retry.`
      );
    }
  }

  public async depositMuxed(params: { muxedId: string; amountStroops: string }) {
    const { treasuryVaults, xlmSacId } = this.cfg.deployment.contracts;
    const vaultId = treasuryVaults[0];
    if (!vaultId) {
      throw new Error("No treasury vault deployed");
    }
    const sponsor = await this.getSponsorKeypair();
    const wAddr = encodeSubAccountAddress(vaultId, params.muxedId);
    const args = [
      Address.fromString(sponsor.publicKey()).toScVal(),
      Address.fromString(wAddr).toScVal(),
      Address.fromString(xlmSacId).toScVal(),
      nativeToScVal(BigInt(params.amountStroops), { type: "i128" }),
    ];
    const { txHash } = await this.submitContractTx(
      vaultId,
      "deposit_muxed",
      args,
      `deposit_muxed (W... #${params.muxedId})`
    );
    const bal = await this.rpcClient.getBucketBalances(vaultId, xlmSacId);
    return {
      txHash,
      explorerUrl: explorerTxUrl(txHash),
      subAccountW: wAddr,
      buckets: toBucketSnapshot(bal),
    };
  }

  private async simulateForRejection(
    attack: RedteamAttack,
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    domain: ParsecErrorDomain,
    explanation: string
  ): Promise<RedteamResult> {
    // Read-only simulation: the registered agent's public key is enough, no secret is needed.
    const account = await this.rpcClient.server.getAccount(this.agentPublicKey());
    const tx = new TransactionBuilder(account, {
      fee: "100000",
      networkPassphrase: this.cfg.networkPassphrase,
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();

    const sim = await this.rpcClient.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      const errStr = String(sim.error);
      const code = parseContractErrorCode(errStr);
      const decoded = code === undefined ? undefined : decodeContractError(code, domain);
      return {
        attack,
        rejected: true,
        errorCode: code === undefined ? "SorobanHostError" : `ContractError #${code}`,
        errorName: decoded ? decoded.qualifiedName : "SorobanHostError",
        diagnostic: errStr.slice(0, MAX_DIAGNOSTIC_CHARS),
        explanation,
      };
    }

    return {
      attack,
      rejected: false,
      errorCode: "NONE",
      errorName: "NONE",
      diagnostic: "Simulation succeeded: the contract did not reject this call.",
      explanation,
    };
  }

  public async runRedteam(attack: RedteamAttack): Promise<RedteamResult> {
    const { treasuryVaults, xlmSacId, priceGuardId, fleetManagerId } =
      this.cfg.deployment.contracts;
    const vaultId = treasuryVaults[0];
    if (!vaultId) {
      throw new Error("No treasury vault deployed");
    }
    const agentScVal = Address.fromString(this.agentPublicKey()).toScVal();
    const tokenScVal = Address.fromString(xlmSacId).toScVal();
    const xlmSymbol = nativeToScVal("XLM", { type: "symbol" });
    // The allowlisted payee, so the cap or the lockdown is what refuses the spend, not the allowlist.
    const payeeScVal = Address.fromString(this.cfg.deployment.merchantPublicKey ?? this.agentPublicKey()).toScVal();

    if (attack === "over_usd_cap") {
      return this.simulateForRejection(
        attack,
        vaultId,
        "agent_spend",
        [
          agentScVal,
          tokenScVal,
          payeeScVal,
          nativeToScVal(100_000_000_000n, { type: "i128" }),
          xlmSymbol,
        ],
        "TreasuryError",
        "The registered agent attempted a 10,000 XLM spend to an allowlisted recipient. The SEP-40 guarded XLM/USD price converts it far above the guardian-signed $1.00 per_tx_usd_cap_e7, so Vault Alpha aborts before any token moves."
      );
    }

    if (attack === "unlisted_recipient") {
      const rogue = Keypair.random().publicKey();
      return this.simulateForRejection(
        attack,
        vaultId,
        "agent_spend",
        [
          agentScVal,
          tokenScVal,
          Address.fromString(rogue).toScVal(),
          nativeToScVal(100_000n, { type: "i128" }),
          xlmSymbol,
        ],
        "TreasuryError",
        `A prompt-injected destination (${rogue}) is not in the guardian-signed AgentPolicy.allowlist, so a 0.01 XLM spend is rejected on-chain.`
      );
    }

    if (attack === "stale_oracle") {
      return this.simulateForRejection(
        attack,
        priceGuardId || vaultId,
        "convert_to_usd_e7",
        [
          xdr.ScVal.scvVec([
            xdr.ScVal.scvSymbol("Other"),
            nativeToScVal("UNKNOWN_STALE_FEED", { type: "symbol" }),
          ]),
          nativeToScVal(10_000_000n, { type: "i128" }),
        ],
        "GuardError",
        "The live Reflector oracle has no fresh price for this feed. parsec-price-guard drops missing, stale, future-dated, or non-positive prices and refuses to quote below min_quorum."
      );
    }

    if (attack === "divergent_oracle") {
      const price = await this.rpcClient.getGuardedPriceE7("XLM");
      return {
        attack,
        rejected: false,
        errorCode: price.sources_used > 1 ? "PRECONDITION_SOURCES_AGREE" : "PRECONDITION_SINGLE_SOURCE",
        errorName: "NONE",
        diagnostic: `Live XLM quote uses ${price.sources_used} oracle source(s) with ${price.spread_bps} bps spread.`,
        explanation:
          price.sources_used > 1
            ? "Reflector and RedStone agree right now, so the guard quotes a price. If they drift apart by more than the configured limit, it returns GuardError::OracleDivergence (#5) and every agent spend stops; the Rust suite covers that path with mock oracles."
            : "This price guard has one live source, so cross-source divergence cannot occur live. GuardError::OracleDivergence (#5) is covered by the Rust test suite with mock oracles.",
      };
    }

    // locked_vault_agent
    const fleet = fleetManagerId ? await this.rpcClient.getFleetStatus().catch(() => null) : null;
    const lockdownActive = Boolean((fleet as { lockdown_active?: boolean } | null)?.lockdown_active);
    if (!lockdownActive) {
      return {
        attack,
        rejected: false,
        errorCode: "PRECONDITION_UNLOCKED",
        errorName: "NONE",
        diagnostic: "parsec-fleet-manager reports lockdown_active = false.",
        explanation:
          "Fleet is currently NORMAL. Trigger the lockdown in Tab 2 first, then re-run this attack to observe LockdownError #100 (FleetEmergencyLockdown) live on-chain.",
      };
    }
    return this.simulateForRejection(
      attack,
      vaultId,
      "agent_spend",
      [agentScVal, tokenScVal, payeeScVal, nativeToScVal(100_000n, { type: "i128" }), xlmSymbol],
      "LockdownError",
      "The fleet ExternalRef now points at parsec_lockdown_wasm. Every classical and agent entry point on every fleet vault aborts unconditionally; only ML-DSA pq_withdraw and pq_detach_from_fleet remain."
    );
  }

  private async readPerTxCapUsd(vaultId: string, agent: string): Promise<number> {
    try {
      const policy = await this.rpcClient.readContractView<{ per_tx_usd_cap_e7?: bigint } | null>(
        vaultId,
        "get_agent_policy",
        [Address.fromString(agent).toScVal()]
      );
      if (policy && policy.per_tx_usd_cap_e7 !== undefined) {
        return Number(policy.per_tx_usd_cap_e7) / 1e7;
      }
    } catch (err) {
      // Fall back to the guardian-signed deployment value.
      console.warn(`[parsec-api] spend policy read failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return DEFAULT_PER_TX_CAP_USD;
  }

  public async simulateSpend(params: {
    amountXlm: number;
    recipient?: string;
  }): Promise<SimulateSpendResult> {
    const { treasuryVaults, xlmSacId } = this.cfg.deployment.contracts;
    const vaultId = treasuryVaults[0];
    if (!vaultId) {
      throw new Error("No treasury vault deployed");
    }
    const agent = this.agentPublicKey();
    const recipient = params.recipient ?? this.cfg.deployment.merchantPublicKey ?? agent;
    const stroops = BigInt(Math.round(params.amountXlm * 1e7));

    const [account, capUsd, livePrice] = await Promise.all([
      this.rpcClient.server.getAccount(agent),
      this.readPerTxCapUsd(vaultId, agent),
      this.getXlmPriceUsd().catch(() => null),
    ]);
    const tx = new TransactionBuilder(account, {
      fee: "100000",
      networkPassphrase: this.cfg.networkPassphrase,
    })
      .addOperation(
        new Contract(vaultId).call(
          "agent_spend",
          Address.fromString(agent).toScVal(),
          Address.fromString(xlmSacId).toScVal(),
          Address.fromString(recipient).toScVal(),
          nativeToScVal(stroops, { type: "i128" }),
          nativeToScVal("XLM", { type: "symbol" })
        )
      )
      .setTimeout(30)
      .build();

    const sim = await this.rpcClient.server.simulateTransaction(tx);
    const offChainUsd =
      livePrice === null
        ? null
        : Number(((Number(stroops) / 1e7) * livePrice.priceUsd).toFixed(6));
    const base = {
      amountXlm: params.amountXlm,
      stroops: stroops.toString(),
      recipient,
      capUsd,
    };

    if (rpc.Api.isSimulationError(sim)) {
      const errStr = String(sim.error);
      const code = parseContractErrorCode(errStr);
      const decoded = code === undefined ? undefined : decodeContractError(code, "TreasuryError");
      return {
        ...base,
        allowed: false,
        usdE7: null,
        estimatedUsd: offChainUsd,
        errorCode: code === undefined ? "SorobanHostError" : `ContractError #${code}`,
        errorName: decoded ? decoded.qualifiedName : "SorobanHostError",
        diagnostic: errStr.slice(0, MAX_DIAGNOSTIC_CHARS),
        cpuInstructions: 0,
      };
    }

    const retval = sim.result?.retval;
    const usdE7 = retval ? BigInt(scValToNative(retval) as bigint | number) : null;
    return {
      ...base,
      allowed: true,
      usdE7: usdE7 === null ? null : usdE7.toString(),
      estimatedUsd: usdE7 === null ? offChainUsd : Number(usdE7) / 1e7,
      errorCode: "NONE",
      errorName: "NONE",
      diagnostic:
        "Simulation succeeded: Vault Alpha accepted agent_spend under the guardian-signed policy. Nothing was submitted.",
      cpuInstructions: extractCpuInstructions(sim),
    };
  }

  public async executeAgentSpend(params: {
    amountXlm: number;
    recipient?: string;
  }): Promise<ExecuteAgentSpendResult> {
    const vaultId = this.cfg.deployment.contracts.treasuryVaults[0];
    if (!vaultId) throw new Error("No treasury vault deployed");

    // A blocked spend is never signed or submitted, so it needs no key.
    let sim = await this.simulateSpend(params);
    // Shared-demo resilience: consecutive visitors drain the 10% AgentHot bucket. When the guard
    // allows the spend but AgentHot is below 1 XLM, or blocks it only for an empty AgentHot (#15),
    // the sponsor refills Vault Alpha with a normal 70/20/10 deposit_muxed first. Every other
    // block (caps, allowlist, lockdown, cooldown) is returned unchanged and nothing is submitted.
    let topUp: AgentHotTopUp | null = null;
    const refillCandidate = sim.allowed || sim.errorCode === INSUFFICIENT_BUCKET_BALANCE;
    if (refillCandidate && this.cfg.feePayerSecret) {
      const hot = await this.readAgentHotStroops(vaultId);
      if (hot !== null && (hot < AGENT_HOT_REFILL_THRESHOLD_STROOPS || !sim.allowed)) {
        topUp = await this.refillAgentHot(vaultId, hot);
        sim = await this.simulateSpend(params);
      }
    }
    if (!sim.allowed) {
      return { ...sim, executed: false, txHash: null, explorerUrl: null, topUp };
    }
    // agent_spend requires the agent's own signature; only the configured key can provide it
    // (an ephemeral Friendbot payer is not the registered agent).
    if (!this.cfg.feePayerSecret) throw new AgentKeyNotConfiguredError();

    const agent = this.agentPublicKey();
    const { txHash, cpuInstructions, returnValue } = await this.submitContractTx(
      vaultId,
      "agent_spend",
      [
        Address.fromString(agent).toScVal(),
        Address.fromString(this.cfg.deployment.contracts.xlmSacId).toScVal(),
        Address.fromString(sim.recipient).toScVal(),
        nativeToScVal(BigInt(sim.stroops), { type: "i128" }),
        nativeToScVal("XLM", { type: "symbol" }),
      ],
      `agent_spend (${params.amountXlm} XLM, SEP-40 bounded, live agent loop)`
    );
    const onChainUsdE7 = returnValue ? BigInt(scValToNative(returnValue) as bigint | number) : null;
    const usdE7 = onChainUsdE7 === null ? sim.usdE7 : onChainUsdE7.toString();
    return {
      ...sim,
      allowed: true,
      executed: true,
      usdE7,
      estimatedUsd: usdE7 === null ? sim.estimatedUsd : Number(usdE7) / 1e7,
      diagnostic: `Submitted: Vault Alpha agent_spend succeeded on-chain under the guardian-signed policy (tx ${txHash}).`,
      cpuInstructions: cpuInstructions || sim.cpuInstructions,
      txHash,
      explorerUrl: explorerTxUrl(txHash),
      topUp,
    };
  }

  /** Live Vault Alpha `AgentHot` XLM balance in stroops, or null when it cannot be read. */
  private async readAgentHotStroops(vaultId: string): Promise<bigint | null> {
    const bal = await this.rpcClient
      .getBucketBalances(vaultId, this.cfg.deployment.contracts.xlmSacId)
      .catch(() => null);
    return bal ? BigInt(bal.agent_hot) : null;
  }

  public async refillSharedVault(vaultId: string): Promise<AgentHotTopUp | null> {
    const hot = await this.readAgentHotStroops(vaultId);
    return hot !== null && hot < AGENT_HOT_REFILL_THRESHOLD_STROOPS ? this.refillAgentHot(vaultId, hot) : null;
  }

  /** Sponsor `deposit_muxed` of 10 XLM into sub-account #4021 of a shared demo vault (refills AgentHot by 1 XLM). */
  private async refillAgentHot(vaultId: string, before: bigint): Promise<AgentHotTopUp> {
    const sponsor = await this.getSponsorKeypair();
    const wAddr = encodeSubAccountAddress(vaultId, 4021);
    const { txHash } = await this.submitContractTx(
      vaultId,
      "deposit_muxed",
      [
        Address.fromString(sponsor.publicKey()).toScVal(),
        Address.fromString(wAddr).toScVal(),
        Address.fromString(this.cfg.deployment.contracts.xlmSacId).toScVal(),
        nativeToScVal(AGENT_HOT_REFILL_DEPOSIT_STROOPS, { type: "i128" }),
      ],
      "deposit_muxed (W... #4021, 10 XLM shared-demo AgentHot refill)"
    );
    const after = await this.readAgentHotStroops(vaultId);
    return {
      txHash,
      explorerUrl: explorerTxUrl(txHash),
      depositStroops: AGENT_HOT_REFILL_DEPOSIT_STROOPS.toString(),
      agentHotBeforeStroops: before.toString(),
      agentHotAfterStroops: after === null ? null : after.toString(),
    };
  }

  public async getRecentContractEvents(params: {
    contractIds: string[];
    limit: number;
  }): Promise<ContractEventsResult> {
    const ids = params.contractIds.filter((id) => id.length > 0).slice(0, 5);
    if (ids.length === 0) {
      throw new Error("No contract IDs configured for event lookup");
    }
    const latest = await this.rpcClient.server.getLatestLedger();
    const startLedger = Math.max(1, latest.sequence - EVENTS_WINDOW_LEDGERS);
    const res = await this.rpcClient.server.getEvents({
      startLedger,
      filters: [{ type: "contract", contractIds: ids }],
      limit: Math.min(Math.max(params.limit, 1), 200),
    });
    const names = this.contractNames();
    const events: ContractEventRecord[] = res.events.map((e) => {
      const contractId = String(e.contractId ?? "");
      return {
        id: e.id,
        contractId,
        contractName: names.get(contractId) ?? "contract",
        ledger: e.ledger,
        ledgerClosedAt: e.ledgerClosedAt,
        txHash: e.txHash,
        topics: e.topic.map((t) => scValToText(t)),
        value: scValToText(e.value),
      };
    });
    // getEvents returns ascending ledger order; the audit log shows the newest first.
    events.sort((a, b) => b.ledger - a.ledger || b.id.localeCompare(a.id));
    return { startLedger, latestLedger: latest.sequence, events };
  }

  private contractNames(): Map<string, string> {
    const { contracts } = this.cfg.deployment;
    const names = new Map<string, string>();
    ["Vault Alpha", "Vault Beta", "Vault Gamma"].forEach((name, i) => {
      const id = contracts.treasuryVaults[i];
      if (id) names.set(id, name);
    });
    if (contracts.fleetManagerId) names.set(contracts.fleetManagerId, "Fleet Manager");
    if (contracts.channelId) names.set(contracts.channelId, "MPP Channel");
    if (contracts.priceGuardId) names.set(contracts.priceGuardId, "Price Guard");
    return names;
  }

  private async lookupTxStatus(
    txHash: string
  ): Promise<{ status: string; ledger: number | null; via: P30AuthVerification["txVerifiedVia"] }> {
    try {
      const tx = await this.rpcClient.server.getTransaction(txHash);
      if (tx.status === "SUCCESS" || tx.status === "FAILED") {
        return { status: tx.status, ledger: tx.ledger ?? null, via: "soroban-rpc" };
      }
    } catch {
      // Fall through to Horizon.
    }
    // Outside the RPC retention window (about 7 days on Testnet), Horizon keeps full history.
    const horizon = (this.cfg.horizonUrl ?? "https://horizon-testnet.stellar.org").replace(/\/$/, "");
    try {
      const res = await fetch(`${horizon}/transactions/${txHash}`, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) {
        const body = (await res.json()) as { successful?: boolean; ledger?: number };
        return {
          status: body.successful ? "SUCCESS" : "FAILED",
          ledger: typeof body.ledger === "number" ? body.ledger : null,
          via: "horizon",
        };
      }
    } catch {
      // Report NOT_FOUND below.
    }
    return { status: "NOT_FOUND", ledger: null, via: "none" };
  }

  public async verifyP30Auth(): Promise<P30AuthVerification> {
    const started = Date.now();
    const { treasuryVaults, xlmSacId } = this.cfg.deployment.contracts;
    const proof = this.cfg.deployment.proofs?.customAccountCheckAuth;
    const vaultId = treasuryVaults[0];
    if (!proof || !vaultId) {
      throw new Error("No customAccountCheckAuth proof or Vault Alpha in deployments/testnet.json");
    }
    const sponsor =
      this.cfg.deployment.sponsorPublicKey ||
      (this.cfg.feePayerSecret ? Keypair.fromSecret(this.cfg.feePayerSecret).publicKey() : "");
    if (!sponsor) {
      throw new Error("sponsorPublicKey is required to build the read-only auth simulation");
    }
    // The enforcing-mode simulation needs a fresh vault custody guardian signature. That key is
    // offline by design (never on the hosted API or in CI); without it the recorded proof is still
    // re-verified on-chain and only the live enforcing simulation is skipped.
    const seedHex = this.cfg.vaultGuardianSeedHex;
    const pqKp = seedHex ? generatePqKeypair("ml-dsa-65", hexToBytes(seedHex)) : null;
    const expectedPkHashHex = this.expectedVaultGuardianPkHashHex();

    const [txInfo, guardian, latest, account] = await Promise.all([
      this.lookupTxStatus(proof.txHash),
      this.rpcClient
        .readContractView<{ param_set?: number; pk_hash?: Uint8Array }>(vaultId, "get_guardian")
        .catch(() => null),
      this.rpcClient.server.getLatestLedger(),
      this.rpcClient.server.getAccount(sponsor),
    ]);
    const guardianPkHashHex = guardian?.pk_hash ? bytesToHex(new Uint8Array(guardian.pk_hash)) : null;
    const guardianParamSet = guardian?.param_set === undefined ? null : Number(guardian.param_set);
    const guardianCommitmentMatches =
      guardianParamSet === 65 && expectedPkHashHex !== null && guardianPkHashHex === expectedPkHashHex;

    // Same auth path as the recorded proof: Vault Alpha authorizes XLM SAC.approve(vault, sponsor, ...).
    const approveArgs = [
      Address.fromString(vaultId).toScVal(),
      Address.fromString(sponsor).toScVal(),
      nativeToScVal(100_000n, { type: "i128" }),
      nativeToScVal(latest.sequence + 1_000, { type: "u32" }),
    ];
    const buildTx = (op: xdr.Operation) =>
      new TransactionBuilder(new Account(sponsor, account.sequenceNumber()), {
        fee: "100000",
        networkPassphrase: this.cfg.networkPassphrase,
      })
        .addOperation(op)
        .setTimeout(60)
        .build();

    // 1. Recording mode (no auth entries): hosts without rs-soroban-env #1783 fail on ExternalRef accounts.
    let recordingModeBugConfirmed = false;
    let recordingModeError: string | null = null;
    const recording = await this.rpcClient.server.simulateTransaction(
      buildTx(Operation.invokeContractFunction({ contract: xlmSacId, function: "approve", args: approveArgs }))
    );
    if (rpc.Api.isSimulationError(recording)) {
      const eventText = (recording.events ?? [])
        .map((e) => {
          try {
            return Buffer.from(e.toXDR()).toString("latin1");
          } catch {
            return "";
          }
        })
        .join(" ");
      recordingModeBugConfirmed = `${recording.error} ${eventText}`.includes(HOST_STORAGE_BORROW_BUG);
      recordingModeError = `${String(recording.error).split("\n")[0]}${
        recordingModeBugConfirmed ? " (host.0.storage.try_borrow_mut failed)" : ""
      }`;
    }

    // 2. Enforcing mode: explicit SorobanAuthorizationEntry signed with ML-DSA-65.
    if (!pqKp) {
      return {
        txHash: proof.txHash,
        ledger: txInfo.ledger,
        txStatus: txInfo.status,
        txVerifiedVia: txInfo.via,
        vaultId,
        guardianParamSet,
        guardianPkHashHex,
        guardianCommitmentMatches,
        enforcingCpuInstructions: proof.cpuInstructions ?? 0,
        liveEnforcingCpuInstructions: 0,
        liveEnforcingSimulation: "SKIPPED",
        liveEnforcingError: VAULT_GUARDIAN_NOT_CONFIGURED,
        recordingModeBugConfirmed,
        recordingModeError,
        // The recorded enforcing tx is re-verified on-chain; only the fresh signature is skipped,
        // which is not a failure. Recording mode may show the known host error or already work.
        liveRpcVerified:
          txInfo.status === "SUCCESS" && guardianCommitmentMatches && (recordingModeBugConfirmed || recordingModeError === null),
        submitted: false,
        xlmSpent: "0",
        latestLedger: latest.sequence,
        elapsedMs: Date.now() - started,
      };
    }
    const signer = pqKp;
    const validUntil = latest.sequence + 100;
    const nonce = xdr.Int64.fromString(String(BigInt.asIntN(64, BigInt(Date.now()) * 1000n)));
    const invokeArgs = new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(xlmSacId).toScAddress(),
      functionName: "approve",
      args: approveArgs,
    });
    const unsignedEntry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: Address.fromString(vaultId).toScAddress(),
          nonce,
          signatureExpirationLedger: validUntil,
          signature: xdr.ScVal.scvVoid(),
        })
      ),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invokeArgs),
        subInvocations: [],
      }),
    });
    const signedEntry = await authorizeEntry(
      unsignedEntry,
      async (preimage) => {
        const digest = new Uint8Array(sha256(Buffer.from(preimage.toXDR())));
        const signed = signPqAction(signer.secretKey, "ml-dsa-65", digest);
        return { signatureScVal: buildPqSignatureScVal(signer.publicKey, signed.signature) };
      },
      validUntil,
      this.cfg.networkPassphrase
    );
    const enforcing = await this.rpcClient.server.simulateTransaction(
      buildTx(
        Operation.invokeHostFunction({
          func: xdr.HostFunction.hostFunctionTypeInvokeContract(invokeArgs),
          auth: [signedEntry],
        })
      )
    );
    const enforcingOk = !rpc.Api.isSimulationError(enforcing);
    const liveEnforcingCpuInstructions = enforcingOk ? extractCpuInstructions(enforcing) : 0;

    return {
      txHash: proof.txHash,
      ledger: txInfo.ledger,
      txStatus: txInfo.status,
      txVerifiedVia: txInfo.via,
      vaultId,
      guardianParamSet,
      guardianPkHashHex,
      guardianCommitmentMatches,
      enforcingCpuInstructions: proof.cpuInstructions ?? 0,
      liveEnforcingCpuInstructions,
      liveEnforcingSimulation: enforcingOk ? "SUCCESS" : "FAILED",
      liveEnforcingError: rpc.Api.isSimulationError(enforcing)
        ? String(enforcing.error).split("\n")[0] ?? "simulation failed"
        : null,
      recordingModeBugConfirmed,
      recordingModeError,
      liveRpcVerified: txInfo.status === "SUCCESS" && guardianCommitmentMatches && enforcingOk,
      submitted: false,
      xlmSpent: "0",
      latestLedger: latest.sequence,
      elapsedMs: Date.now() - started,
    };
  }

  private quote(price: { price_e7: bigint; timestamp_median: bigint; sources_used: number; spread_bps: number }): GuardQuote {
    return {
      priceUsd: Number(price.price_e7) / 1e7,
      priceE7: price.price_e7.toString(),
      timestampMedian: price.timestamp_median.toString(),
      sourcesUsed: Number(price.sources_used),
      spreadBps: Number(price.spread_bps),
    };
  }

  public async getLiveTelemetry(): Promise<LiveTelemetry> {
    const hasGuard = Boolean(this.cfg.deployment.contracts.priceGuardId);
    const [network, latest, xlm, usdc] = await Promise.all([
      this.rpcClient.server.getNetwork().catch(() => null),
      this.rpcClient.server.getLatestLedger().catch(() => null),
      hasGuard ? this.rpcClient.getGuardedPriceE7("XLM").catch(() => null) : Promise.resolve(null),
      hasGuard ? this.rpcClient.getGuardedPriceE7("USDC").catch(() => null) : Promise.resolve(null),
    ]);
    const usdcQuote = usdc ? this.quote(usdc) : null;
    return {
      protocolVersion: network ? Number(network.protocolVersion) : null,
      latestLedger: latest?.sequence ?? null,
      xlm: xlm ? this.quote(xlm) : null,
      usdc: usdcQuote ? { ...usdcQuote, depegHealthy: Math.abs(usdcQuote.priceUsd - 1) <= USDC_DEPEG_TOLERANCE } : null,
    };
  }

  public async getTtlStatus(): Promise<TtlStatus> {
    const targets = buildTtlTargets(this.cfg.deployment);
    const byKey = new Map<string, number | null>();
    let latest = 0;
    for (let i = 0; i < targets.length; i += 100) {
      const chunk = targets.slice(i, i + 100);
      const res = await this.rpcClient.server.getLedgerEntries(...chunk.map((t) => t.key));
      latest = Math.max(latest, res.latestLedger);
      for (const e of res.entries) {
        byKey.set(Buffer.from(e.key.toXDR()).toString("base64"), e.liveUntilLedgerSeq ?? null);
      }
    }
    const liveUntil = targets.map((t) => byKey.get(Buffer.from(t.key.toXDR()).toString("base64")) ?? null);
    return summarizeTtl(targets, liveUntil, latest);
  }

  /**
   * One read-only live guard check: protocol, Reflector XLM + USDC through parsec-price-guard,
   * Vault Alpha policy and buckets, `agent_spend` simulations for 2 XLM (allow) and 20 XLM (#13),
   * and the fleet mode from `get_fleet_status`. Nothing is signed or submitted.
   */
  public async observeGuard(source: LiveGuardObservation["source"]): Promise<LiveGuardObservation> {
    const started = Date.now();
    const startedAt = new Date(started).toISOString();
    const { treasuryVaults, xlmSacId, priceGuardId, fleetManagerId } = this.cfg.deployment.contracts;
    const vaultId = treasuryVaults[0];
    if (!vaultId || !priceGuardId || !fleetManagerId) {
      throw new Error("Vault Alpha, parsec-price-guard and parsec-fleet-manager must be deployed");
    }
    const agent = this.agentPublicKey();
    // Policy and bucket views are optional: a vault image without them (for example an older
    // lockdown WASM) must still yield a complete observation instead of failing the whole check.
    // While the fleet is locked down, both simulations report LockdownError #100, which is the
    // expected lockdown telemetry.
    const [network, latest, xlm, usdc, policy, buckets, fleet, allow, block, vaultGuardian] = await Promise.all([
      this.rpcClient.server.getNetwork(),
      this.rpcClient.server.getLatestLedger(),
      this.rpcClient.getGuardedPriceE7("XLM"),
      this.rpcClient.getGuardedPriceE7("USDC"),
      this.rpcClient
        .readContractView<Record<string, unknown> | null | undefined>(vaultId, "get_agent_policy", [
          Address.fromString(agent).toScVal(),
        ])
        .catch(() => null),
      this.rpcClient.getBucketBalances(vaultId, xlmSacId).catch(() => null),
      this.rpcClient.getFleetStatus(),
      this.simulateSpend({ amountXlm: 2 }),
      this.simulateSpend({ amountXlm: 20 }),
      this.rpcClient
        .readContractView<{ param_set?: number; pk_hash?: Uint8Array }>(vaultId, "get_guardian")
        .catch(() => null),
    ]);
    const usdcQuote = this.quote(usdc);
    const hex = (v: unknown) => (v instanceof Uint8Array || Buffer.isBuffer(v) ? bytesToHex(new Uint8Array(v)) : null);
    const expectedPkHashHex = this.expectedVaultGuardianPkHashHex();
    const expectedFleetPkHashHex = this.expectedFleetGuardianPkHashHex();
    const vaultAlphaPkHashHex = hex(vaultGuardian?.pk_hash);
    const fleetManagerPkHashHex = hex((fleet as { guardian?: { pk_hash?: unknown } }).guardian?.pk_hash);
    const guardian: GuardianCommitmentObservation = {
      expectedPkHashHex,
      expectedFleetPkHashHex,
      vaultAlphaParamSet: vaultGuardian?.param_set === undefined ? null : Number(vaultGuardian.param_set),
      vaultAlphaPkHashHex,
      fleetManagerPkHashHex,
      matches:
        expectedPkHashHex !== null &&
        expectedFleetPkHashHex !== null &&
        vaultAlphaPkHashHex === expectedPkHashHex &&
        fleetManagerPkHashHex === expectedFleetPkHashHex,
    };
    const policySnapshot: GuardPolicySnapshot | null = policy
      ? {
          agent: String(policy.agent ?? agent),
          perTxUsdCapE7: String(policy.per_tx_usd_cap_e7 ?? "0"),
          dailyUsdCapE7: String(policy.daily_usd_cap_e7 ?? "0"),
          minIntervalSecs: String(policy.min_interval_secs ?? "0"),
          expiresAt: String(policy.expires_at ?? "0"),
          allowlistCount: Array.isArray(policy.allowlist) ? policy.allowlist.length : 0,
          revoked: Boolean(policy.revoked),
        }
      : null;
    const sim = (r: SimulateSpendResult) => ({
      amountXlm: r.amountXlm,
      allowed: r.allowed,
      usdE7: r.usdE7,
      errorCode: r.errorCode,
      errorName: r.errorName,
    });
    const lockdownActive = Boolean((fleet as { lockdown_active?: boolean }).lockdown_active);
    const finished = Date.now();
    return {
      source,
      startedAt,
      finishedAt: new Date(finished).toISOString(),
      elapsedMs: finished - started,
      network: this.cfg.deployment.network || "testnet",
      protocolVersion: Number(network.protocolVersion),
      latestLedger: latest.sequence,
      prices: {
        XLM: this.quote(xlm),
        USDC: { ...usdcQuote, depegHealthy: Math.abs(usdcQuote.priceUsd - 1) <= USDC_DEPEG_TOLERANCE },
      },
      vaultAlpha: { contractId: vaultId, policy: policySnapshot, buckets: buckets ? toBucketSnapshot(buckets) : null },
      simulations: { allow2Xlm: sim(allow), block20Xlm: sim(block) },
      fleet: {
        fleetManagerId,
        mode: lockdownActive ? "LOCKDOWN" : "NORMAL",
        lockdownActive,
        activeWasmHash: String((fleet as { active_wasm_hash?: string }).active_wasm_hash ?? ""),
        pqNonce: String((fleet as { pq_nonce?: bigint | number }).pq_nonce ?? 0),
      },
      guardian,
    };
  }

  public async getVaultBuckets(vaultId: string, tokenId = this.cfg.deployment.contracts.xlmSacId): Promise<BucketSnapshot | null> {
    if (!tokenId) return null;
    const bal = await this.rpcClient.getBucketBalances(vaultId, tokenId).catch(() => null);
    return bal ? toBucketSnapshot(bal) : null;
  }

  /** `deposit_muxed` by the sponsor into the first sub-account of a self-service wallet. */
  private walletDepositArgs(contractId: string, sponsor: string, tokenId: string, amount: bigint): xdr.ScVal[] {
    return [
      Address.fromString(sponsor).toScVal(),
      Address.fromString(encodeSubAccountAddress(contractId, SELF_SERVICE_SUB_ACCOUNT)).toScVal(),
      Address.fromString(tokenId).toScVal(),
      nativeToScVal(amount, { type: "i128" }),
    ];
  }

  /** True when the sponsor holds enough USDC for one more wallet. Buys some with test XLM when it does not. */
  private async haveUsdc(): Promise<boolean> {
    try {
      return await this.withFeePayer(async () => {
        const sponsor = await this.getSponsorKeypair();
        const { server } = this.rpcClient;
        // The token contract refuses to answer for an account that has never accepted USDC.
        const held = await this.rpcClient
          .readContractView<bigint>(this.cfg.deployment.contracts.usdcSacId, "balance", [Address.fromString(sponsor.publicKey()).toScVal()])
          .catch(() => null);
        if (held !== null && held >= CUSTOM_VAULT_USDC_STROOPS) return true;
        const { hash } = await withFreshSequence(async () => {
          const tx = new TransactionBuilder(await server.getAccount(sponsor.publicKey()), { fee: "100000", networkPassphrase: this.cfg.networkPassphrase });
          if (held === null) tx.addOperation(Operation.changeTrust({ asset: TESTNET_USDC }));
          tx.addOperation(
            Operation.pathPaymentStrictReceive({
              sendAsset: Asset.native(),
              sendMax: USDC_PURCHASE_MAX_XLM,
              destination: sponsor.publicKey(),
              destAsset: TESTNET_USDC,
              destAmount: USDC_PURCHASE,
            })
          );
          const built = tx.setTimeout(60).build();
          built.sign(sponsor);
          return sendSigned(server, built);
        });
        await this.confirm(hash);
        return true;
      });
    } catch (e) {
      console.warn(`[parsec-api] no test USDC for a new wallet: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /**
   * Opens a wallet: a kill switch (unless the visitor has one), a normal-Wasm parsec-treasury with
   * the visitor's ML-DSA-65 guardian, the live dual-oracle price guard, a 70/20/10 split and a 1-day
   * reserve lock, the visitor's signed orders and the first deposits. `parsec-batch` runs all of it
   * in one transaction. The sponsor only pays: it never holds the visitor's key.
   */
  public async openWallet(p: WalletOpening): Promise<OpenedWallet> {
    const { priceGuardId, xlmSacId, usdcSacId, batchId, stopCardId } = this.cfg.deployment.contracts;
    const { treasury, killSwitch } = this.cfg.deployment.wasmHashes;
    if (!priceGuardId || !xlmSacId || !batchId || !treasury || !killSwitch) throw new Error("This deployment cannot open wallets");
    const sponsor = (await this.getSponsorKeypair()).publicKey();
    const guardian = buildPqKeyCommitmentScValStruct("ml-dsa-65", new Uint8Array(sha256(Buffer.from(p.guardianPublicKey))));
    const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
    const deploy = (wasmHash: string, saltHex: string, args: xdr.ScVal[]) => struct({ args: xdr.ScVal.scvVec(args), salt: bytes(saltHex), wasm_hash: bytes(wasmHash) });
    const call = (method: string, args: xdr.ScVal[]) => batchedCall(p.contractId, method, args);

    const { cardHashHex } = p.killSwitch;
    const card = cardHashHex && stopCardId ? stopCardScVal({ contractId: stopCardId, hashHex: cardHashHex }) : xdr.ScVal.scvVoid();
    const deploys = p.killSwitch.saltHex ? [deploy(killSwitch, p.killSwitch.saltHex, [guardian, card])] : [];
    deploys.push(
      deploy(treasury, p.saltHex, [
        guardian,
        Address.fromString(priceGuardId).toScVal(),
        struct({
          cold_bps: xdr.ScVal.scvU32(DEFAULT_SPLIT.coldBps),
          hot_bps: xdr.ScVal.scvU32(DEFAULT_SPLIT.hotBps),
          reserve_bps: xdr.ScVal.scvU32(DEFAULT_SPLIT.reserveBps),
        }),
        nativeToScVal(BigInt(Math.floor(Date.now() / 1000) + 86_400), { type: "u64" }),
        Address.fromString(p.killSwitch.contractId).toScVal(),
      ])
    );
    const signedArgs = (o: { call: VaultActionCall; signature: Uint8Array }, nonce: bigint) => [
      ...o.call.args,
      nativeToScVal(nonce, { type: "u64" }),
      buildPqSignatureScVal(p.guardianPublicKey, o.signature),
    ];
    const calls = p.orders.map((o, i) => call(o.call.method, signedArgs(o, BigInt(i))));
    if (p.switchOrder) calls.push(batchedCall(p.killSwitch.contractId, p.switchOrder.call.method, signedArgs(p.switchOrder, p.switchOrder.nonce)));
    calls.push(call("deposit_muxed", this.walletDepositArgs(p.contractId, sponsor, xlmSacId, CUSTOM_VAULT_DEPOSIT_STROOPS)));
    if (await this.haveUsdc()) calls.push(call("deposit_muxed", this.walletDepositArgs(p.contractId, sponsor, usdcSacId, CUSTOM_VAULT_USDC_STROOPS)));

    const { txHash } = await this.submitContractTx(
      batchId,
      "run",
      [Address.fromString(sponsor).toScVal(), xdr.ScVal.scvVec(deploys), xdr.ScVal.scvVec(calls)],
      `Self-service wallet ${p.contractId}`
    );
    return {
      contractId: p.contractId,
      killSwitchId: p.killSwitch.contractId,
      explorerUrl: `https://stellar.expert/explorer/testnet/contract/${p.contractId}`,
      txs: [{ label: "Wallet opened", txHash, explorerUrl: explorerTxUrl(txHash) }],
    };
  }

  public async topUpWallet(contractId: string): Promise<{ txHash: string; explorerUrl: string }> {
    const sponsor = (await this.getSponsorKeypair()).publicKey();
    const { txHash } = await this.submitContractTx(
      contractId,
      "deposit_muxed",
      this.walletDepositArgs(contractId, sponsor, this.cfg.deployment.contracts.xlmSacId, CUSTOM_VAULT_DEPOSIT_STROOPS),
      "Self-service deposit_muxed (test XLM, 70/20/10)"
    );
    return { txHash, explorerUrl: explorerTxUrl(txHash) };
  }

  public async collectDeposits(contractId: string): Promise<CollectedDeposit[]> {
    const { xlmSacId, usdcSacId } = this.cfg.deployment.contracts;
    const found: CollectedDeposit[] = [];
    for (const [asset, tokenId] of [["XLM", xlmSacId], ["USDC", usdcSacId]] as const) {
      const [held, counted] = await Promise.all([
        this.rpcClient.readContractView<bigint>(tokenId, "balance", [Address.fromString(contractId).toScVal()]),
        this.rpcClient.getBucketBalances(contractId, tokenId),
      ]);
      // `total_tracked` and not the sum of the buckets: a leak reward is set aside, not a deposit.
      const amount = held - counted.total_tracked;
      if (amount <= 0n) continue;
      const { txHash } = await this.submitContractTx(
        contractId,
        "reconcile_direct_muxed_deposit",
        [
          nativeToScVal(BigInt(SELF_SERVICE_SUB_ACCOUNT), { type: "u64" }),
          Address.fromString(tokenId).toScVal(),
          nativeToScVal(amount, { type: "i128" }),
          xdr.ScVal.scvBytes(randomBytes(32)),
        ],
        `Self-service deposit counted (${asset})`
      );
      found.push({ asset, amountStroops: amount.toString(), txHash, explorerUrl: explorerTxUrl(txHash) });
    }
    return found;
  }

  /** True when `contractId` runs exactly this deployment's code, so a look-alike contract is never trusted. */
  private async runsCode(contractId: string, wasmHash: string | undefined): Promise<boolean> {
    const { entries } = await this.rpcClient.server.getLedgerEntries(new Contract(contractId).getFootprint());
    const instance = entries[0]?.val as unknown as { contractData: { val: { instance: { executable: { wasmHash?: { value: Uint8Array } } } } } } | undefined;
    const code = instance?.contractData.val.instance.executable.wasmHash?.value;
    return code !== undefined && bytesToHex(new Uint8Array(code)) === wasmHash;
  }

  public async readAgentVault(contractId: string, agent: string): Promise<{ allowlist: string[] } | null> {
    if (!(await this.runsCode(contractId, this.cfg.deployment.wasmHashes.treasury))) return null;
    const policy = await this.rpcClient.readContractView<{ allowlist: string[] } | null>(contractId, "get_agent_policy", [Address.fromString(agent).toScVal()]);
    return policy ? { allowlist: policy.allowlist.map(String) } : null;
  }

  public async readVaultGuardian(contractId: string): Promise<{ pkHashHex: string; nonce: string } | null> {
    if (!(await this.runsCode(contractId, this.cfg.deployment.wasmHashes.treasury))) return null;
    const state = await this.rpcClient.readContractView<{ guardian: { pk_hash: Uint8Array }; pq_nonce: bigint }>(contractId, "get_state");
    return { pkHashHex: bytesToHex(new Uint8Array(state.guardian.pk_hash)), nonce: String(state.pq_nonce) };
  }

  public async readSwitch(contractId: string): Promise<KillSwitchState | null> {
    if (!(await this.runsCode(contractId, this.cfg.deployment.wasmHashes.killSwitch))) return null;
    const [state, budget] = await Promise.all([
      this.rpcClient.readContractView<{ guardian: { pk_hash: Uint8Array }; pq_nonce: bigint; frozen: boolean; stopped_by_card: boolean; card_contract: string | null }>(contractId, "get_state"),
      this.rpcClient.readContractView<{ cap_usd_e7: bigint; spent_usd_e7: bigint } | null>(contractId, "get_shared_budget"),
    ]);
    return {
      pkHashHex: bytesToHex(new Uint8Array(state.guardian.pk_hash)),
      nonce: String(state.pq_nonce),
      frozen: state.frozen,
      stoppedByCard: state.stopped_by_card,
      hasCard: state.card_contract !== null && String(state.card_contract) === this.cfg.deployment.contracts.stopCardId,
      sharedCap: budget ? { capUsd: Number(budget.cap_usd_e7) / 1e7, spentUsd: Number(budget.spent_usd_e7) / 1e7 } : null,
    };
  }

  public async readStopCard(owner: string): Promise<StopCardState | null> {
    const { stopCardId } = this.cfg.deployment.contracts;
    if (!stopCardId) return null;
    const card = await this.rpcClient.readContractView<{ hash: Uint8Array; stopped_at: number | null } | null>(stopCardId, "get_card", [Address.fromString(owner).toScVal()]);
    return card ? { hashHex: bytesToHex(new Uint8Array(card.hash)), stoppedAt: card.stopped_at === null || card.stopped_at === undefined ? null : Number(card.stopped_at) } : null;
  }

  public async stopByCard(owner: string, secretHex: string): Promise<{ txHash: string; explorerUrl: string }> {
    const { stopCardId } = this.cfg.deployment.contracts;
    if (!stopCardId) throw new Error("This deployment has no stop card contract");
    const { txHash } = await this.submitContractTx(
      stopCardId,
      "stop",
      [Address.fromString(owner).toScVal(), xdr.ScVal.scvBytes(Buffer.from(secretHex, "hex"))],
      `Stop card used for ${owner}`
    );
    return { txHash, explorerUrl: explorerTxUrl(txHash) };
  }

  /** A stop or a resume in one transaction with `cancel_pending` on the wallets behind the switch. */
  private async withPendingCancelled(p: VaultActionParams, args: xdr.ScVal[], label: string): Promise<SubmittedTx> {
    const plain = () => this.submitContractTx(p.contractId, p.call.method, args, label);
    const { batchId } = this.cfg.deployment.contracts;
    const { treasury } = this.cfg.deployment.wasmHashes;
    // Only this deployment's code: a batch runs with the fee payer's authorization.
    const ours = await Promise.all((p.cancelPendingOn ?? []).map((id) => this.runsCode(id, treasury)));
    const wallets = (p.cancelPendingOn ?? []).filter((_, i) => ours[i]);
    if (!batchId || wallets.length === 0) return plain();
    const order = batchedCall(p.contractId, p.call.method, args);
    const cancels = wallets.map((id) => batchedCall(id, "cancel_pending", []));
    const calls = p.call.method === "pq_resume_all" ? [...cancels, order] : [order, ...cancels];
    const payer = (await this.getSponsorKeypair()).publicKey();
    try {
      return await this.submitContractTx(batchId, "run", [Address.fromString(payer).toScVal(), xdr.ScVal.scvVec([]), xdr.ScVal.scvVec(calls)], label);
    } catch (e) {
      // A wallet that left the switch is not frozen and refuses. The stop itself must not wait for that.
      if (!(e instanceof Error && e.message.startsWith("Simulation failed"))) throw e;
      console.warn(`[parsec-api] ${p.call.method} without cancel_pending: ${e.message}`);
      return plain();
    }
  }

  public async submitVaultAction(p: VaultActionParams): Promise<{ txHash: string; explorerUrl: string; ledger: number; cpuInstructions: number }> {
    const args = [...p.call.args, nativeToScVal(p.nonce, { type: "u64" }), buildPqSignatureScVal(p.publicKey, p.signature)];
    const label = `Self-service ${p.call.method} (visitor ML-DSA-65)`;
    const { txHash, ledger, cpuInstructions } = await this.withPendingCancelled(p, args, label);
    return { txHash, explorerUrl: explorerTxUrl(txHash), ledger, cpuInstructions };
  }

  public async submitVaultOrders(p: VaultOrders): Promise<{ txHash: string; explorerUrl: string }> {
    const { batchId } = this.cfg.deployment.contracts;
    if (!batchId) throw new Error("This deployment has no batch contract");
    const payer = (await this.getSponsorKeypair()).publicKey();
    const calls = p.orders.map((o) =>
      batchedCall(p.contractId, o.call.method, [...o.call.args, nativeToScVal(o.nonce, { type: "u64" }), buildPqSignatureScVal(p.publicKey, o.signature)])
    );
    const { txHash } = await this.submitContractTx(batchId, "run", [Address.fromString(payer).toScVal(), xdr.ScVal.scvVec([]), xdr.ScVal.scvVec(calls)], p.label);
    return { txHash, explorerUrl: explorerTxUrl(txHash) };
  }

  public async readAgentKey(contractId: string, agent: string): Promise<AgentKeyState | null> {
    if (!(await this.runsCode(contractId, this.cfg.deployment.wasmHashes.treasury))) return null;
    const who = [Address.fromString(agent).toScVal()];
    const [policy, reward] = await Promise.all([
      this.rpcClient.readContractView<{ revoked: boolean } | null>(contractId, "get_agent_policy", who),
      this.rpcClient.readContractView<{ token: string; amount: bigint } | null>(contractId, "get_leak_reward", who),
    ]);
    return policy ? { revoked: policy.revoked, reward: reward ? { tokenId: String(reward.token), amountStroops: String(reward.amount) } : null } : null;
  }

  public async reportLeakedKey(p: LeakReport): Promise<{ txHash: string; explorerUrl: string }> {
    const { txHash } = await this.submitContractTx(
      p.contractId,
      "report_leaked_key",
      [
        xdr.ScVal.scvBytes(Buffer.from(StrKey.decodeEd25519PublicKey(p.agent))),
        Address.fromString(p.finder).toScVal(),
        xdr.ScVal.scvBytes(Buffer.from(p.signatureHex, "hex")),
      ],
      `Leaked agent key ${p.agent} handed in`
    );
    return { txHash, explorerUrl: explorerTxUrl(txHash) };
  }

  public async inspectCustomVault(params: { contractId: string; agent: string; recipient: string }): Promise<CustomVaultInspection> {
    const { contractId, agent, recipient } = params;
    const { xlmSacId, usdcSacId } = this.cfg.deployment.contracts;
    const [state, guardian, nonce, lockdown, symbol, policy, buckets, usdcBuckets] = await Promise.all([
      this.rpcClient.readContractView<{ locked_down: boolean; fleet_manager: string | null }>(contractId, "get_state").catch(() => null),
      this.rpcClient.readContractView<{ param_set: number; pk_hash: Uint8Array | Buffer }>(contractId, "get_guardian").catch(() => null),
      this.rpcClient.readContractView<bigint>(contractId, "get_nonce").catch(() => null),
      this.rpcClient.readContractView<boolean>(contractId, "is_lockdown_image").catch(() => null),
      xlmSacId
        ? this.rpcClient.readContractView<string | null>(contractId, "get_token_symbol", [Address.fromString(xlmSacId).toScVal()]).catch(() => null)
        : Promise.resolve(null),
      this.rpcClient
        .readContractView<{
          per_tx_usd_cap_e7: bigint;
          daily_usd_cap_e7: bigint;
          allowlist: string[];
          expires_at: bigint;
          revoked: boolean;
        } | null>(contractId, "get_agent_policy", [Address.fromString(agent).toScVal()])
        .catch(() => null),
      this.getVaultBuckets(contractId),
      this.getVaultBuckets(contractId, usdcSacId),
    ]);
    const switchId = state?.fleet_manager ? String(state.fleet_manager) : null;
    const killSwitch = switchId ? await this.readSwitch(switchId).catch(() => null) : null;
    let overCapSimulation: CustomVaultInspection["overCapSimulation"] = null;
    if (policy && xlmSacId) {
      // Read-only: 20 XLM to an allowlisted recipient, simulated with the policy's agent as source.
      const source = new Account(this.agentPublicKey(), "0");
      const tx = new TransactionBuilder(source, { fee: "100000", networkPassphrase: this.cfg.networkPassphrase })
        .addOperation(
          new Contract(contractId).call(
            "agent_spend",
            Address.fromString(agent).toScVal(),
            Address.fromString(xlmSacId).toScVal(),
            Address.fromString(recipient).toScVal(),
            nativeToScVal(200_000_000n, { type: "i128" }),
            nativeToScVal("XLM", { type: "symbol" })
          )
        )
        .setTimeout(30)
        .build();
      const sim = await this.rpcClient.server.simulateTransaction(tx).catch(() => null);
      if (sim) {
        const err = rpc.Api.isSimulationError(sim) ? String(sim.error) : null;
        const code = err ? parseContractErrorCode(err) : undefined;
        overCapSimulation = {
          amountXlm: 20,
          allowed: err === null,
          errorCode: err === null ? "NONE" : code === undefined ? "SorobanHostError" : `ContractError #${code}`,
          errorName: err === null ? "NONE" : code === undefined ? "SorobanHostError" : decodeContractError(code, "TreasuryError").qualifiedName,
        };
      }
    }
    return {
      contractId,
      guardianPkHashHex: guardian ? bytesToHex(new Uint8Array(guardian.pk_hash)) : null,
      paramSet: guardian ? Number(guardian.param_set) : null,
      pqNonce: nonce === null ? null : String(nonce),
      isLockdownImage: lockdown,
      frozen: state ? Boolean(state.locked_down) : null,
      tokenSymbolXlm: symbol ?? null,
      policy: policy
        ? {
            perTxUsd: Number(policy.per_tx_usd_cap_e7) / 1e7,
            dailyUsd: Number(policy.daily_usd_cap_e7) / 1e7,
            allowlist: policy.allowlist.map(String),
            expiresAt: String(policy.expires_at),
            revoked: Boolean(policy.revoked),
          }
        : null,
      buckets,
      usdcBuckets,
      killSwitch: killSwitch && switchId ? { contractId: switchId, ...killSwitch } : null,
      overCapSimulation,
    };
  }

  public async qdayLockdown(params: {
    publicKeyHex: string;
    signatureHex: string;
    nonce: string;
    restore?: boolean;
  }) {
    const { fleetManagerId, treasuryVaults } = this.cfg.deployment.contracts;
    if (!fleetManagerId) {
      throw new Error("PARSEC_FLEET_MANAGER_ID not configured");
    }
    const pk = hexToBytes(params.publicKeyHex);
    const sig = hexToBytes(params.signatureHex);
    const method = params.restore ? "restore_fleet_normal" : "activate_fleet_lockdown";
    const args = [
      nativeToScVal(BigInt(params.nonce), { type: "u64" }),
      buildPqSignatureScVal(pk, sig),
    ];
    const { txHash, ledger, cpuInstructions } = await this.submitContractTx(
      fleetManagerId,
      method,
      args,
      params.restore
        ? "restore_fleet_normal (ML-DSA-65)"
        : "activate_fleet_lockdown (ML-DSA-65)"
    );
    const fleetSize = (await this.rpcClient.listFleetVaults().catch(() => treasuryVaults)).length;
    return {
      txHash,
      ledger,
      explorerUrl: explorerTxUrl(txHash),
      cpuInstructions,
      ed25519BaselineCpu: ED25519_BASELINE_CPU,
      fleetVaultsLocked: params.restore ? 0 : fleetSize,
      lockdownActive: !params.restore,
    };
  }
}
