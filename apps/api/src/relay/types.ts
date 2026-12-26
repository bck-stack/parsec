import type { Keypair, xdr } from "@stellar/stellar-sdk";
import type { AccountCall, AccountRefusal, GuardQuote, LiveGuardObservation, PriceSource, ShownLimits, SplitBps, VaultActionCall } from "@parsec/sdk";
import type { PropagatingWarningSummary } from "../propagating-warning.js";
import type { TtlStatus } from "../ttl.js";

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
  warning?: string;
  propagatingWarning?: PropagatingWarningSummary;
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
  /** Each source behind the price guard, for XLM and USDC. */
  getPriceSources?(): Promise<NamedPriceSource[]>;
  /** Live-until ledgers of every contract instance, WASM code and live persistent data entry. */
  getTtlStatus?(): Promise<TtlStatus>;
  /** Runs `job` in the queue of the fee payer's own transactions: the network takes one pending transaction per account. */
  withFeePayer?<T>(job: () => Promise<T>): Promise<T>;
  /** Runs `job` with an account that is free to carry a transaction. Visitors do not wait for each other. */
  withSender?<T>(job: (sender: Keypair) => Promise<T>): Promise<T>;
  /** Sees to it that these entries of the ledger live on, some seconds later and from another account. */
  keepAlive?(keys: xdr.LedgerKey[]): void;
  /** Live XLM bucket balances of any Parsec vault (x402 vault, self-service vaults). */
  getVaultBuckets?(vaultId: string, tokenId?: string): Promise<BucketSnapshot | null>;
  /** Deposits 10 XLM into a shared demo vault whose `AgentHot` fell below 1 XLM; null when it still has enough. */
  refillSharedVault?(vaultId: string): Promise<AgentHotTopUp | null>;
  /** Policy of `agent` on a vault that runs this deployment's treasury code; null for anything else. */
  readAgentVault?(contractId: string, agent: string): Promise<{ allowlist: string[]; hidden: boolean } | null>;
  /** Hands `parsec-hidden-limits` a proof about one recipient. The contract checks it; anybody may send one. */
  showLimits?(p: LimitsProof): Promise<{ txHash: string; explorerUrl: string; cpuInstructions: number }>;
  /** Several guardian-signed orders to one vault in one transaction. */
  submitVaultOrders?(params: VaultOrders): Promise<{ txHash: string; explorerUrl: string }>;
  /** Whether a key still works on a vault, and what reporting it as leaked pays; null when the vault does not know it. */
  readAgentKey?(contractId: string, agent: string): Promise<AgentKeyState | null>;
  /** Hands in a leaked agent key: the vault never accepts it again and pays the finder. */
  /** `reward` is what the vault paid to the finder. */
  reportLeakedKey?(params: LeakReport): Promise<{ txHash: string; explorerUrl: string; reward: { tokenId: string; amountStroops: string } | null }>;
  /** Asks Friendbot for test XLM for a new account. */
  fundWithFriendbot?(publicKey: string): Promise<void>;
  /** Guardian commitment, next nonce and optional switch of a vault that runs this deployment's treasury code; null for anything else. */
  readVaultGuardian?(contractId: string): Promise<{ pkHashHex: string; nonce: string; fleetManager?: string | null } | null>;
  /** Submits one guardian-signed order to a self-service vault. The sponsor pays the fee and cannot change the order. */
  submitVaultAction?(params: VaultActionParams): Promise<{ txHash: string; explorerUrl: string; ledger: number; cpuInstructions: number }>;
  /** Guardian commitment, next nonce and position of a kill switch that runs this deployment's code; null for anything else. */
  readSwitch?(contractId: string): Promise<KillSwitchState | null>;
  /** The stop card of any contract or account, on this deployment's card contract; null when it has none. */
  readStopCard?(owner: string): Promise<StopCardState | null>;
  /** Uses a card, and batches `cancel_pending` on any wallets with open approvals. Whoever holds the secret may, and nobody can undo it but the owner. */
  stopByCard?(owner: string, secretHex: string, cancelPendingOn?: string[]): Promise<{ txHash: string; explorerUrl: string }>;
  /** The alarm of a stop card contract: its keys, when it was raised and what it pays. */
  readAlarm?(stopCardId: string): Promise<AlarmState>;
  /** Raises the alarm with an Ed25519 signature over `buildAlarmMessage`. */
  raiseAlarm?(p: { stopCardId: string; finder: string; signatureHex: string }): Promise<{ txHash: string; explorerUrl: string; ledger: number; cpuInstructions: number }>;
  /** What a vault would say to a payment right now. Nothing is sent. */
  tryPayment?(p: TrialPayment): Promise<TrialAnswer | null>;
  /** Opens self-service wallets in one transaction. Every order in it carries the visitor's signature. */
  openWallets?(params: WalletOpening): Promise<OpenedWallets>;
  /** Opens an account from OpenZeppelin's contracts for a visitor who has none to try the limits on. */
  openSmartAccount?(p: SmartAccountOpening): Promise<{ contractId: string; txHash: string; explorerUrl: string }>;
  /** Passes on what the keys of such an account signed, and puts a refused payment on the ledger. */
  callAsSmartAccount?(p: { accountId: string; calls: AccountCall[]; auth: xdr.SorobanAuthorizationEntry[]; probe?: { call: AccountCall; auth: xdr.SorobanAuthorizationEntry[] } }): Promise<AccountCallAnswer>;
  /** Pays 20 more test XLM into a self-service wallet. */
  topUpWallet?(contractId: string): Promise<{ txHash: string; explorerUrl: string }>;
  /** Counts XLM and USDC that reached a wallet by a plain transfer and splits it like any deposit. */
  collectDeposits?(contractId: string): Promise<CollectedDeposit[]>;
  /** Read-only view of a vault: guardian, nonce, policy, buckets and a simulated over-cap spend. */
  inspectCustomVault?(params: { contractId: string; agent: string; recipient: string }): Promise<CustomVaultInspection>;
}



export interface SmartAccountOpening {
  saltHex: string;
  /** Ed25519 keys made in the visitor's browser. */
  ownerKeyHex: string;
  agentKeyHex: string;
  /** The owner's signature under the agent's rule. */
  auth: xdr.SorobanAuthorizationEntry[];
}

export type AccountCallAnswer =
  | { status: "done"; txHash: string; explorerUrl: string; ledger: number }
  /** `txHash` is a failed transaction; null when no payment of this account has passed yet to take its footprint from. */
  | { status: "refused"; refusal: AccountRefusal | null; error: string; txHash: string | null; explorerUrl: string | null };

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
  /** Set aside in the vault for whoever hands the key in, and what a report would earn of it now. */
  reward: { tokenId: string; amountStroops: string; earnedStroops: string } | null;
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

export interface AlarmState {
  ed25519Hex: string;
  p256Hex: string;
  /** null in earnest: such an alarm stays. */
  drillLedgers: number | null;
  /** Ledger of the alarm that is on. */
  raisedAt: number | null;
  latestLedger: number;
  reward: Array<{ code: string; amount: number }>;
}

export interface TrialPayment {
  vaultId: string;
  agent: string;
  payee: string;
  amountStroops: bigint;
}

export interface TrialAnswer {
  allowed: boolean;
  errorCode: string;
  errorName: string;
}

/** One wallet of an opening. */
export interface NewWallet {
  /** ID the salt produces; the visitor's signatures are made for it. */
  contractId: string;
  saltHex: string;
  /** How every deposit is divided. 70/20/10 when it is missing. */
  split?: SplitBps;
  /** `buildOpeningOrders`, each with its signature. */
  orders: Array<{ call: VaultActionCall; signature: Uint8Array }>;
}

export interface WalletOpening {
  guardianPublicKey: Uint8Array;
  /** The switch the wallets follow. With a salt it is deployed in the same transaction. */
  killSwitch: { contractId: string; saltHex?: string; /** SHA-256 of the secret on a new switch's stop card. */ cardHashHex?: string };
  /** One signed order to an existing switch, such as putting the new wallets under the shared cap. */
  switchOrder?: { call: VaultActionCall; nonce: bigint; signature: Uint8Array };
  /** At most 3: more do not fit into one transaction. */
  wallets: NewWallet[];
}

/** What an agent shows of its hidden limits. */
export interface LimitsProof {
  rootHex: string;
  to: string;
  shown: ShownLimits;
  proof: { a: string; b: string; c: string };
}

export interface OpenedWallets {
  killSwitchId: string;
  txHash: string;
  explorerUrl: string;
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
  /** With `hiddenRootHex` the limits are 0 and the list is empty, as they are on the ledger. */
  policy: { perTxUsd: number; dailyUsd: number; allowlist: string[]; hiddenRootHex: string | null; spentUsd: number; expiresAt: string; revoked: boolean } | null;
  /** How the contract divides a deposit. Chosen when it was opened, and not covered by the owner's signatures. */
  split: SplitBps | null;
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

/** One price source, and what it says about each asset. */
export interface NamedPriceSource extends PriceSource {
  name: string;
  asset: string;
}

export interface GuardedPriceResult {
  assetSymbol: string;
  priceUsd: number;
  priceE7: string;
  timestampMedian: string;
  sourcesUsed: number;
  spreadBps: number;
}
