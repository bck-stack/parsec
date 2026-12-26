import { randomBytes } from "node:crypto";
import { Account, Address, Asset, Contract, Operation, StrKey, TransactionBuilder, hash as sha256, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  buildPqKeyCommitmentScValStruct,
  buildPqSignatureScVal,
  bytesToHex,
  decodeContractError,
  encodeSubAccountAddress,
  hexToBytes,
  parseContractErrorCode,
  raiseAlarmArgs,
  sendSigned,
  showLimitsArgs,
  withFreshSequence,
  stopCardScVal,
  type VaultActionCall,
} from "@parsec/sdk";
import { type SubmittedTx, DEFAULT_SPLIT, explorerTxUrl } from "./fee-payer.js";
import { Observer } from "./observer.js";
import type { AlarmState, TrialPayment, TrialAnswer, VaultActionParams, VaultOrders, AgentKeyState, LeakReport, KillSwitchState, StopCardState, WalletOpening, OpenedWallets, LimitsProof, CollectedDeposit, CustomVaultInspection } from "./types.js";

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

/** `HiddenLimits` of a policy as the SDK decodes it: `["No"]`, or `["Yes", contract, root]`. */
type HiddenOnLedger = [string, string?, Uint8Array?];
const hiddenRoot = (hidden: HiddenOnLedger | undefined): string | null => (hidden?.[0] === "Yes" && hidden[2] ? bytesToHex(new Uint8Array(hidden[2])) : null);

/** Sub-account number of the first deposit into a self-service vault. */
const SELF_SERVICE_SUB_ACCOUNT = 1;

/**
 * What a report of a leaked key earns now, worked out like `leak::earned` in the vault: spending
 * before the report costs the same share of the reward, and in the last day of the key it runs out.
 */
export function earnedReward(p: { amount: bigint; spentE7: bigint; dailyCapE7: bigint; expiresAt: bigint; now: bigint }): bigint {
  const unspent = p.dailyCapE7 > p.spentE7 ? p.dailyCapE7 - p.spentE7 : 0n;
  if (p.spentE7 > 0n && unspent === 0n) return 0n;
  const left = p.expiresAt > p.now ? p.expiresAt - p.now : 0n;
  const share = (amount: bigint, part: bigint, whole: bigint) => (part >= whole ? amount : (amount * part) / whole);
  return share(share(p.amount, unspent, p.dailyCapE7), left, 86_400n);
}

/** Wallets of visitors: opening them, their orders, their switch and their stop card. */
export abstract class Wallets extends Observer {
  /** `deposit_muxed` by the sponsor into the first sub-account of a self-service wallet. */
  private walletDepositArgs(contractId: string, sponsor: string, tokenId: string, amount: bigint): xdr.ScVal[] {
    return [
      Address.fromString(sponsor).toScVal(),
      Address.fromString(encodeSubAccountAddress(contractId, SELF_SERVICE_SUB_ACCOUNT)).toScVal(),
      Address.fromString(tokenId).toScVal(),
      nativeToScVal(amount, { type: "i128" }),
    ];
  }

  /** True when the sponsor holds enough USDC for that many wallets. Buys some with test XLM when it does not. */
  private async haveUsdc(wallets: number): Promise<boolean> {
    try {
      return await this.withFeePayer(async () => {
        const sponsor = await this.getSponsorKeypair();
        const { server } = this.rpcClient;
        // The token contract refuses to answer for an account that has never accepted USDC.
        const held = await this.rpcClient
          .readContractView<bigint>(this.cfg.deployment.contracts.usdcSacId, "balance", [Address.fromString(sponsor.publicKey()).toScVal()])
          .catch(() => null);
        if (held !== null && held >= CUSTOM_VAULT_USDC_STROOPS * BigInt(wallets)) return true;
        const { hash, built } = await withFreshSequence(async () => {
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
          return { ...(await sendSigned(server, built)), built };
        });
        await this.confirm(hash, built);
        return true;
      });
    } catch (e) {
      console.warn(`[parsec-api] no test USDC for new wallets: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /**
   * Opens up to three wallets of one owner: a kill switch (unless the owner has one), then for each
   * wallet a normal-Wasm parsec-treasury with the owner's ML-DSA-65 guardian, the live price guard, its
   * split and a 1-day reserve lock, the owner's signed orders and the first deposits. `parsec-batch`
   * runs all of it in one transaction. The sponsor only pays: it never holds the owner's key.
   */
  public async openWallets(p: WalletOpening): Promise<OpenedWallets> {
    const { priceGuardId, xlmSacId, usdcSacId, batchId, stopCardId } = this.cfg.deployment.contracts;
    const { treasury, killSwitch } = this.cfg.deployment.wasmHashes;
    if (!priceGuardId || !xlmSacId || !batchId || !treasury || !killSwitch) throw new Error("This deployment cannot open wallets");
    const sponsor = (await this.getSponsorKeypair()).publicKey();
    const guardian = buildPqKeyCommitmentScValStruct("ml-dsa-65", new Uint8Array(sha256(Buffer.from(p.guardianPublicKey))));
    const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
    const deploy = (wasmHash: string, saltHex: string, args: xdr.ScVal[]) => struct({ args: xdr.ScVal.scvVec(args), salt: bytes(saltHex), wasm_hash: bytes(wasmHash) });
    const signedArgs = (o: { call: VaultActionCall; signature: Uint8Array }, nonce: bigint) => [
      ...o.call.args,
      nativeToScVal(nonce, { type: "u64" }),
      buildPqSignatureScVal(p.guardianPublicKey, o.signature),
    ];

    const { cardHashHex } = p.killSwitch;
    const card = cardHashHex && stopCardId ? stopCardScVal({ contractId: stopCardId, hashHex: cardHashHex }) : xdr.ScVal.scvVoid();
    const deploys = p.killSwitch.saltHex ? [deploy(killSwitch, p.killSwitch.saltHex, [guardian, card])] : [];
    const calls: xdr.ScVal[] = [];
    const reserveUntil = BigInt(Math.floor(Date.now() / 1000) + 86_400);
    const withUsdc = await this.haveUsdc(p.wallets.length);
    for (const w of p.wallets) {
      const { coldBps, hotBps, reserveBps } = w.split ?? DEFAULT_SPLIT;
      deploys.push(
        deploy(treasury, w.saltHex, [
          guardian,
          Address.fromString(priceGuardId).toScVal(),
          struct({ cold_bps: xdr.ScVal.scvU32(coldBps), hot_bps: xdr.ScVal.scvU32(hotBps), reserve_bps: xdr.ScVal.scvU32(reserveBps) }),
          nativeToScVal(reserveUntil, { type: "u64" }),
          Address.fromString(p.killSwitch.contractId).toScVal(),
        ])
      );
      calls.push(...w.orders.map((o, i) => batchedCall(w.contractId, o.call.method, signedArgs(o, BigInt(i)))));
      calls.push(batchedCall(w.contractId, "deposit_muxed", this.walletDepositArgs(w.contractId, sponsor, xlmSacId, CUSTOM_VAULT_DEPOSIT_STROOPS)));
      if (withUsdc) calls.push(batchedCall(w.contractId, "deposit_muxed", this.walletDepositArgs(w.contractId, sponsor, usdcSacId, CUSTOM_VAULT_USDC_STROOPS)));
    }
    if (p.switchOrder) calls.push(batchedCall(p.killSwitch.contractId, p.switchOrder.call.method, signedArgs(p.switchOrder, p.switchOrder.nonce)));

    const { txHash } = await this.submitForVisitor(
      batchId,
      "run",
      [Address.fromString(sponsor).toScVal(), xdr.ScVal.scvVec(deploys), xdr.ScVal.scvVec(calls)],
      `Self-service wallets ${p.wallets.map((w) => w.contractId).join(", ")}`
    );
    return { killSwitchId: p.killSwitch.contractId, txHash, explorerUrl: explorerTxUrl(txHash) };
  }

  public async topUpWallet(contractId: string): Promise<{ txHash: string; explorerUrl: string }> {
    const sponsor = (await this.getSponsorKeypair()).publicKey();
    const { txHash } = await this.submitForVisitor(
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
      const { txHash } = await this.submitForVisitor(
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

  public async readAgentVault(contractId: string, agent: string): Promise<{ allowlist: string[]; hidden: boolean } | null> {
    if (!(await this.runsCode(contractId, this.cfg.deployment.wasmHashes.treasury))) return null;
    const policy = await this.rpcClient.readContractView<{ allowlist: string[]; hidden: HiddenOnLedger } | null>(contractId, "get_agent_policy", [Address.fromString(agent).toScVal()]);
    return policy ? { allowlist: policy.allowlist.map(String), hidden: hiddenRoot(policy.hidden) !== null } : null;
  }

  public async showLimits(p: LimitsProof): Promise<{ txHash: string; explorerUrl: string; cpuInstructions: number }> {
    const { hiddenLimitsId } = this.cfg.deployment.contracts;
    if (!hiddenLimitsId) throw new Error("This deployment has no contract for hidden limits");
    const { txHash, cpuInstructions } = await this.submitForVisitor(hiddenLimitsId, "show", showLimitsArgs(p.rootHex, p.to, p.shown, p.proof), "Hidden limits shown for one recipient");
    return { txHash, explorerUrl: explorerTxUrl(txHash), cpuInstructions };
  }

  public async readVaultGuardian(contractId: string): Promise<{ pkHashHex: string; nonce: string; fleetManager: string | null } | null> {
    if (!(await this.runsCode(contractId, this.cfg.deployment.wasmHashes.treasury))) return null;
    const state = await this.rpcClient.readContractView<{ guardian: { pk_hash: Uint8Array }; pq_nonce: bigint; fleet_manager?: string | null }>(contractId, "get_state");
    return {
      pkHashHex: bytesToHex(new Uint8Array(state.guardian.pk_hash)),
      nonce: String(state.pq_nonce),
      fleetManager: state.fleet_manager ? String(state.fleet_manager) : null,
    };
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
    const [card, alarmAt] = await Promise.all([
      this.rpcClient.readContractView<{ hash: Uint8Array; stopped_at: number | null; made_at: number } | null>(stopCardId, "get_card", [Address.fromString(owner).toScVal()]),
      this.rpcClient.readContractView<number | null>(stopCardId, "alarm_raised_at"),
    ]);
    if (!card) return null;
    // An alarm stops every card that was there before it.
    const byAlarm = alarmAt && alarmAt >= card.made_at ? alarmAt : null;
    return { hashHex: bytesToHex(new Uint8Array(card.hash)), stoppedAt: card.stopped_at ?? byAlarm };
  }

  public async stopByCard(owner: string, secretHex: string, cancelPendingOn?: string[]): Promise<{ txHash: string; explorerUrl: string }> {
    const { stopCardId, batchId } = this.cfg.deployment.contracts;
    const { treasury } = this.cfg.deployment.wasmHashes;
    if (!stopCardId) throw new Error("This deployment has no stop card contract");
    const stopArgs = [Address.fromString(owner).toScVal(), xdr.ScVal.scvBytes(Buffer.from(secretHex, "hex"))];
    const label = `Stop card used for ${owner}`;
    const plain = () => this.submitForVisitor(stopCardId, "stop", stopArgs, label);
    const candidates = cancelPendingOn ?? [];
    if (batchId && candidates.length > 0) {
      const ours = await Promise.all(candidates.map((id) => this.runsCode(id, treasury)));
      const wallets = candidates.filter((_, i) => ours[i]);
      if (wallets.length > 0) {
        const calls = [batchedCall(stopCardId, "stop", stopArgs), ...wallets.map((id) => batchedCall(id, "cancel_pending", []))];
        const payer = (await this.getSponsorKeypair()).publicKey();
        try {
          const { txHash } = await this.submitForVisitor(
            batchId,
            "run",
            [Address.fromString(payer).toScVal(), xdr.ScVal.scvVec([]), xdr.ScVal.scvVec(calls)],
            label
          );
          return { txHash, explorerUrl: explorerTxUrl(txHash) };
        } catch (e) {
          if (!(e instanceof Error && e.message.startsWith("Simulation failed"))) throw e;
          console.warn(`[parsec-api] stopByCard without cancel_pending: ${e.message}`);
        }
      }
    }
    const { txHash } = await plain();
    return { txHash, explorerUrl: explorerTxUrl(txHash) };
  }

  /** A stop or a resume in one transaction with `cancel_pending` on the wallets behind the switch. */
  private async withPendingCancelled(p: VaultActionParams, args: xdr.ScVal[], label: string): Promise<SubmittedTx> {
    const plain = () => this.submitForVisitor(p.contractId, p.call.method, args, label);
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
      return await this.submitForVisitor(batchId, "run", [Address.fromString(payer).toScVal(), xdr.ScVal.scvVec([]), xdr.ScVal.scvVec(calls)], label);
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
    const { txHash } = await this.submitForVisitor(batchId, "run", [Address.fromString(payer).toScVal(), xdr.ScVal.scvVec([]), xdr.ScVal.scvVec(calls)], p.label);
    return { txHash, explorerUrl: explorerTxUrl(txHash) };
  }

  public async readAgentKey(contractId: string, agent: string): Promise<AgentKeyState | null> {
    if (!(await this.runsCode(contractId, this.cfg.deployment.wasmHashes.treasury))) return null;
    const who = [Address.fromString(agent).toScVal()];
    const [policy, reward, spentE7] = await Promise.all([
      this.rpcClient.readContractView<{ revoked: boolean; daily_usd_cap_e7: bigint; expires_at: bigint } | null>(contractId, "get_agent_policy", who),
      this.rpcClient.readContractView<{ token: string; amount: bigint } | null>(contractId, "get_leak_reward", who),
      this.rpcClient.readContractView<bigint>(contractId, "get_agent_daily_spend", who),
    ]);
    if (!policy) return null;
    if (!reward) return { revoked: policy.revoked, reward: null };
    const amount = BigInt(reward.amount);
    const earned = earnedReward({ amount, spentE7: BigInt(spentE7), dailyCapE7: BigInt(policy.daily_usd_cap_e7), expiresAt: BigInt(policy.expires_at), now: BigInt(Math.floor(Date.now() / 1000)) });
    return { revoked: policy.revoked, reward: { tokenId: String(reward.token), amountStroops: String(amount), earnedStroops: String(earned) } };
  }

  public async reportLeakedKey(p: LeakReport): Promise<{ txHash: string; explorerUrl: string; reward: { tokenId: string; amountStroops: string } | null }> {
    const { txHash, returnValue } = await this.submitForVisitor(
      p.contractId,
      "report_leaked_key",
      [
        xdr.ScVal.scvBytes(Buffer.from(StrKey.decodeEd25519PublicKey(p.agent))),
        Address.fromString(p.finder).toScVal(),
        xdr.ScVal.scvBytes(Buffer.from(p.signatureHex, "hex")),
      ],
      `Leaked agent key ${p.agent} handed in`
    );
    const paid = returnValue ? (scValToNative(returnValue) as { token: string; amount: bigint } | null) : null;
    return { txHash, explorerUrl: explorerTxUrl(txHash), reward: paid ? { tokenId: String(paid.token), amountStroops: String(paid.amount) } : null };
  }

  /** Simulated with any account as the source, so nothing is sent and no key is needed. */
  public async tryPayment(p: TrialPayment): Promise<TrialAnswer | null> {
    const tx = new TransactionBuilder(new Account(this.agentPublicKey(), "0"), { fee: "100000", networkPassphrase: this.cfg.networkPassphrase })
      .addOperation(
        new Contract(p.vaultId).call(
          "agent_spend",
          Address.fromString(p.agent).toScVal(),
          Address.fromString(this.cfg.deployment.contracts.xlmSacId).toScVal(),
          Address.fromString(p.payee).toScVal(),
          nativeToScVal(p.amountStroops, { type: "i128" }),
          nativeToScVal("XLM", { type: "symbol" })
        )
      )
      .setTimeout(30)
      .build();
    const sim = await this.rpcClient.server.simulateTransaction(tx).catch(() => null);
    if (!sim) return null;
    if (!rpc.Api.isSimulationError(sim)) return { allowed: true, errorCode: "NONE", errorName: "NONE" };
    const code = parseContractErrorCode(String(sim.error));
    return code === undefined
      ? { allowed: false, errorCode: "SorobanHostError", errorName: "SorobanHostError" }
      : { allowed: false, errorCode: `ContractError #${code}`, errorName: decodeContractError(code, "TreasuryError").qualifiedName };
  }

  public async readAlarm(stopCardId: string): Promise<AlarmState> {
    const { xlmSacId, usdcSacId } = this.cfg.deployment.contracts;
    const me = Address.fromString(stopCardId).toScVal();
    const held = async (code: string, token: string) => ({ code, amount: Number(await this.rpcClient.readContractView<bigint>(token, "balance", [me]).catch(() => 0n)) / 1e7 });
    const [terms, raisedAt, latest, ...reward] = await Promise.all([
      this.rpcClient.readContractView<{ ed25519: Uint8Array; p256: Uint8Array; drill_ledgers: number | null }>(stopCardId, "get_alarm_terms"),
      this.rpcClient.readContractView<number | null>(stopCardId, "alarm_raised_at"),
      this.rpcClient.server.getLatestLedger(),
      held("XLM", xlmSacId),
      held("USDC", usdcSacId),
    ]);
    return {
      ed25519Hex: bytesToHex(new Uint8Array(terms.ed25519)),
      p256Hex: bytesToHex(new Uint8Array(terms.p256)),
      drillLedgers: terms.drill_ledgers ?? null,
      raisedAt: raisedAt ?? null,
      latestLedger: latest.sequence,
      reward: reward.filter((r) => r.amount > 0),
    };
  }

  public async raiseAlarm(p: { stopCardId: string; finder: string; signatureHex: string }): Promise<{ txHash: string; explorerUrl: string; ledger: number; cpuInstructions: number }> {
    const args = raiseAlarmArgs({ method: "Ed25519", signature: hexToBytes(p.signatureHex), finder: p.finder, rewards: [] });
    const { txHash, ledger, cpuInstructions } = await this.submitForVisitor(p.stopCardId, "raise_alarm", args, "Signature alarm of the drill");
    return { txHash, explorerUrl: explorerTxUrl(txHash), ledger, cpuInstructions };
  }

  public async inspectCustomVault(params: { contractId: string; agent: string; recipient: string }): Promise<CustomVaultInspection> {
    const { contractId, agent, recipient } = params;
    const { xlmSacId, usdcSacId } = this.cfg.deployment.contracts;
    const [state, guardian, nonce, lockdown, symbol, policy, spent, buckets, usdcBuckets] = await Promise.all([
      this.rpcClient.readContractView<{ locked_down: boolean; fleet_manager: string | null; default_split: { cold_bps: number; reserve_bps: number; hot_bps: number } }>(contractId, "get_state").catch(() => null),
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
          hidden: HiddenOnLedger;
          expires_at: bigint;
          revoked: boolean;
        } | null>(contractId, "get_agent_policy", [Address.fromString(agent).toScVal()])
        .catch(() => null),
      this.rpcClient.readContractView<bigint>(contractId, "get_agent_daily_spend", [Address.fromString(agent).toScVal()]).catch(() => 0n),
      this.getVaultBuckets(contractId),
      this.getVaultBuckets(contractId, usdcSacId),
    ]);
    const switchId = state?.fleet_manager ? String(state.fleet_manager) : null;
    const killSwitch = switchId ? await this.readSwitch(switchId).catch(() => null) : null;
    let overCapSimulation: CustomVaultInspection["overCapSimulation"] = null;
    if (policy && xlmSacId) {
      const answer = await this.tryPayment({ vaultId: contractId, agent, payee: recipient, amountStroops: 200_000_000n });
      overCapSimulation = answer && { amountXlm: 20, ...answer };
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
            hiddenRootHex: hiddenRoot(policy.hidden),
            spentUsd: Number(spent) / 1e7,
            expiresAt: String(policy.expires_at),
            revoked: Boolean(policy.revoked),
          }
        : null,
      split: state?.default_split ? { coldBps: state.default_split.cold_bps, reserveBps: state.default_split.reserve_bps, hotBps: state.default_split.hot_bps } : null,
      buckets,
      usdcBuckets,
      killSwitch: killSwitch && switchId ? { contractId: switchId, ...killSwitch } : null,
      overCapSimulation,
    };
  }
}
