import { Account, Address, Keypair, Operation, TransactionBuilder, authorizeEntry, hash as sha256, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  buildPqSignatureScVal,
  bytesToHex,
  encodeSubAccountAddress,
  extractCpuInstructions,
  generatePqKeypair,
  hexToBytes,
  signPqAction,
  type GuardPolicySnapshot,
  type GuardQuote,
  type GuardianCommitmentObservation,
  type LiveGuardObservation,
} from "@parsec/sdk";
import { type TtlStatus, buildTtlTargets, summarizeTtl } from "../ttl.js";
import { ED25519_BASELINE_CPU, toBucketSnapshot } from "./fee-payer.js";
import { SharedDemo } from "./shared-demo.js";
import type { SimulateSpendResult, ContractEventRecord, ContractEventsResult, P30AuthVerification, LiveTelemetry, NamedPriceSource, GuardedPriceResult } from "./types.js";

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

/** Maximum deviation from $1.00 for USDC to be reported as depeg-healthy. */
const USDC_DEPEG_TOLERANCE = 0.02;

/** Soroban RPC scans at most about 10,000 ledgers per `getEvents` request; stay inside that. */
const EVENTS_WINDOW_LEDGERS = 9_000;

const HOST_STORAGE_BORROW_BUG = "try_borrow_mut";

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

/** Everything the relay reads and proves without sending anything. */
export abstract class Observer extends SharedDemo {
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
      // fleet is summarized by `fleet_size` so 101 vaults cost the same RPC reads as 3.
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
      fleetAgents: (this.cfg.deployment.fleetAgents ?? []).slice(0, 1),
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

  public async getPriceSources(): Promise<NamedPriceSource[]> {
    const { reflectorOracleId, redstoneAdapterId, chainlinkAdapterId } = this.cfg.deployment.contracts;
    const names: Record<string, string> = { [reflectorOracleId]: "Reflector" };
    if (redstoneAdapterId) names[redstoneAdapterId] = "RedStone";
    if (chainlinkAdapterId) names[chainlinkAdapterId] = "Chainlink";
    const assets = ["XLM", "USDC"];
    const read = await Promise.all(assets.map((asset) => this.rpcClient.readPriceSources(asset)));
    return read.flatMap((sources, i) => sources.map((s) => ({ ...s, asset: assets[i]!, name: names[s.contractId] ?? "Other source" })));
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
}
