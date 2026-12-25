import { Address, Contract, Keypair, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  type ChannelCursor,
  type ParsecErrorDomain,
  buildPqSignatureScVal,
  decodeContractError,
  encodeSubAccountAddress,
  extractCpuInstructions,
  hexToBytes,
  parseContractErrorCode,
} from "@parsec/sdk";
import { ED25519_BASELINE_CPU, DEFAULT_SPLIT, MAX_DIAGNOSTIC_CHARS, explorerTxUrl, toBucketSnapshot, FeePayer } from "./fee-payer.js";
import type { RedteamAttack, SettleVoucherResult, RedteamResult, ChannelCursorResult, SimulateSpendResult, ExecuteAgentSpendResult, AgentHotTopUp, ChannelTopUp, ChannelTopUpBlock } from "./types.js";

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

/** The shared demo: Vault Alpha, the metered channel and the fleet switch that every visitor may use. */
export abstract class SharedDemo extends FeePayer {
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
            ? `${price.sources_used} independent sources agree right now, so the guard quotes a price. If they drift apart by more than the configured limit, it returns GuardError::OracleDivergence (#5) and every agent spend stops; the Rust suite covers that path with mock oracles.`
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

  public async qdayLockdown(params: {
    publicKeyHex: string;
    signatureHex: string;
    nonce: string;
    restore?: boolean;
  }) {
    const { fleetManagerId } = this.cfg.deployment.contracts;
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
    const status = (await this.rpcClient.getFleetStatus().catch(() => null)) as { fleet_size?: number } | null;
    const fleetSize = status?.fleet_size ?? this.cfg.deployment.fleetSize ?? 0;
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
