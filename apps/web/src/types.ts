export interface BucketSnapshot {
  cold_pq: string;
  tax_reserve: string;
  agent_hot: string;
  total_tracked: string;
}

export interface VaultSummary {
  name: string;
  contractId: string;
  subAccount4021W: string;
  subAccount4021TotalStroops: string;
  isLockdownImage: boolean | null;
  buckets: BucketSnapshot | null;
}

export interface ProofTx {
  label: string;
  txHash: string;
  explorerUrl: string;
  timestamp?: string;
  cpuInstructions?: number;
  payloadHashHex?: string;
  /** Proof #15: the payments before the order, and one entry per wallet. */
  paymentsBefore?: number;
  agents?: unknown[];
  withdrawParams?: {
    recipient: string;
    tokenId: string;
    bucket: "ColdPq" | "TaxReserve" | "AgentHot";
    amountStroops: string;
  };
}

export interface ParsecState {
  protocolVersion: number;
  network: string;
  latestLedger: number | null;
  activeChannelId: string;
  sampleMuxedAddress?: string;
  deployedAt?: string | null;
  /** Account that pays the fees of the demo, and the agent of the first three fleet vaults. */
  sponsorPublicKey?: string | null;
  mldsaLockdownCpuInstructions?: number;
  ed25519BaselineCpu?: number;
  proofs?: Record<string, ProofTx>;
  /** Independent Testnet merchant: payee of the live agent spends and of the x402 agent-service. */
  merchantPublicKey?: string | null;
  /** One fleet vault with an agent of its own, as an example. */
  fleetAgents?: Array<{ vaultId: string; agent: string }>;
  /** CAP-85 vaults under the fleet manager (101 on the live deployment). */
  fleetSize?: number | null;
  /** Live lockdown CPU measured at 3 and at all vaults (O(1) proof). */
  fleetLockdownCpu?: { vaults4: number; full: number } | null;
  /** How many price sources have to agree, and which there are; recorded at deploy. */
  oracleQuorum?: { minQuorum: number; sources: string[] } | null;
  contracts: {
    priceGuardId: string;
    fleetManagerId: string;
    channelId: string;
    treasuryVaults: string[];
    fleetVaults?: string[];
    x402VaultId?: string;
    redstoneAdapterId?: string;
    xlmSacId: string;
    usdcSacId: string;
    usdPolicyId?: string;
    stopCardId?: string;
    reflectorOracleId: string;
  };
  wasmHashes?: {
    priceGuard: string;
    treasury: string;
    lockdown: string;
    channel: string;
    fleetManager: string;
  };
  channel: {
    channelId: string;
    lastSeq: number;
    settledStroops: string;
    depositStroops: string;
    recipientAddress: string | null;
    recipientMuxedId: string | null;
    status: number;
  } | null;
  priceGuard: {
    asset: string;
    priceUsd: number;
    priceE7: string;
    sourcesUsed: number;
    spreadBps: number;
    timestampMedian?: string;
  } | null;
  /** Live Reflector USDC/USD via parsec-price-guard; `depegHealthy` means within $0.02 of $1.00. */
  usdcPriceGuard?: {
    asset: "USDC";
    priceUsd: number;
    priceE7: string;
    sourcesUsed: number;
    spreadBps: number;
    timestampMedian: string;
    depegHealthy: boolean;
  } | null;
  fleet: {
    lockdownActive: boolean;
    activeWasmHash: string;
    normalWasmHash: string;
    lockdownWasmHash: string;
    tag?: string;
    pqNonce: string;
    fleetSize: number;
  } | null;
  vaults: VaultSummary[];
  recentTxs: Array<{ label: string; txHash: string; explorerUrl: string; timestamp: string }>;
}

export interface SettleResult {
  txHash: string;
  explorerUrl: string;
  reconcileTxHash: string | null;
  reconcileExplorerUrl: string | null;
  reconcileError: string | null;
  settledStroops: string;
  deltaStroops: string;
  subAccountW: string;
  updatedBuckets: BucketSnapshot | null;
}

export interface RedteamResult {
  attack: string;
  rejected: boolean;
  errorCode: string;
  errorName?: string;
  diagnostic: string;
  explanation: string;
}

export interface SimulateSpendResult {
  allowed: boolean;
  amountXlm: number;
  stroops: string;
  recipient: string;
  usdE7: string | null;
  estimatedUsd: number | null;
  capUsd: number;
  errorCode: string;
  errorName: string;
  diagnostic: string;
  cpuInstructions: number;
}

/** `POST /api/demo/verify-p30-auth`: read-only live re-verification of the `__check_auth` proof. */
export interface P30AuthVerification {
  txHash: string;
  ledger: number | null;
  txStatus: string;
  txVerifiedVia: "soroban-rpc" | "horizon" | "none";
  vaultId: string;
  guardianParamSet: number | null;
  guardianPkHashHex: string | null;
  guardianCommitmentMatches: boolean;
  enforcingCpuInstructions: number;
  liveEnforcingCpuInstructions: number;
  liveEnforcingSimulation: "SUCCESS" | "FAILED" | "SKIPPED";
  liveEnforcingError: string | null;
  recordingModeBugConfirmed: boolean;
  recordingModeError: string | null;
  liveRpcVerified: boolean;
  submitted: false;
  xlmSpent: string;
  latestLedger: number | null;
  elapsedMs: number;
}

/** One source behind the price guard, and what it says now. */
export interface PriceSourceView {
  name: string;
  asset: string;
  contractId: string;
  priceUsd: number | null;
  /** Unix seconds. */
  updatedAt: number | null;
  maxAgeSecs: number;
}

export interface GuardQuoteView {
  priceUsd: number;
  priceE7: string;
  timestampMedian: string;
  sourcesUsed: number;
  spreadBps: number;
  depegHealthy?: boolean;
}

export interface RunLogEntry {
  id: string;
  source: "heartbeat-script" | "api-session";
  finishedAt: string;
  latestLedger: number;
  xlmUsd: number;
  usdcUsd: number;
  passed: number;
  total: number;
  verified: boolean;
  fingerprint: string;
  fingerprintValid: boolean;
}

/** `GET /api/stats` (and frozen `/api/snapshot` payloads). */
export interface StatsPayload {
  schema: string;
  generatedAt: string;
  network: string;
  protocolVersion: number | null;
  latestLedger: number | null;
  contracts: { deployed: number; ids: Record<string, unknown> };
  proofs: { count: number; source: string };
  heartbeat: {
    file: string;
    fileError: string | null;
    recordedRuns: number;
    recordedVerified: number;
    recordedValidFingerprints: number;
    sessionRuns: number;
    sessionVerified: number;
    totalRuns: number;
    totalVerified: number;
    firstRunAt: string | null;
    lastRunAt: string | null;
    ledgerRange: [number, number] | null;
    runLog: RunLogEntry[];
  };
  prices: { XLM: GuardQuoteView | null; USDC: GuardQuoteView | null; sources?: PriceSourceView[]; fingerprint: string | null };
  mpp: {
    channelId: string | null;
    lastSeq: number | null;
    settledStroops: string | null;
    depositStroops: string | null;
    sessionSettlements: number;
  };
  blocked: { sessionSpendBlocks: number; sessionRedteamBlocks: number; heartbeatCapBlocks: number; total: number };
  webhooks: { signedEvents: number };
  ttl: {
    status: string;
    total?: number;
    healthy?: number;
    minRemainingLedgers?: number | null;
    minRemainingDays?: number | null;
  };
  liveErrors: string[];
  sha256: string;
  [key: string]: unknown;
}
