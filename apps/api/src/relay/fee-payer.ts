import { Contract, Keypair, Networks, type Transaction, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import {
  ParsecRpcClient,
  bytesToHex,
  extractCpuInstructions,
  parseContractErrorCode,
  confirmSigned,
  sendSigned,
  withFreshSequence,
} from "@parsec/sdk";
import type { ApiConfig } from "../config.js";
import { Lifetimes, persistentKeysOf } from "../lifetime.js";
import { deriveServerKeypair } from "../server-keys.js";
import { assertSponsorAgreesOnlyTo } from "../sponsor-guard.js";
import { sorobanDataOf } from "../submit.js";
import type { BucketSnapshot, MeteringPrice } from "./types.js";

export interface SubmittedTx {
  txHash: string;
  ledger: number;
  cpuInstructions: number;
  returnValue: xdr.ScVal | undefined;
}

/** Approximate Soroban CPU cost of a classical Ed25519 auth verification. */
export const ED25519_BASELINE_CPU = 820_000;

export const DEFAULT_SPLIT = { coldBps: 7000, reserveBps: 2000, hotBps: 1000 };

export const MAX_DIAGNOSTIC_CHARS = 1_500;

export function explorerTxUrl(txHash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${txHash}`;
}

export function toBucketSnapshot(bal: {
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

/** What every part of the relay stands on: the RPC client and the one account that pays the fees. */
export abstract class FeePayer {
  protected readonly cfg: ApiConfig;
  protected readonly rpcClient: ParsecRpcClient;
  protected readonly recentTxs: Array<{
    label: string;
    txHash: string;
    explorerUrl: string;
    timestamp: string;
  }>;
  /** Serializes sponsor-signed submissions so concurrent requests never reuse a sequence number. */
  private submitQueue: Promise<unknown> = Promise.resolve();
  private readonly lifetimes: Lifetimes | null;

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
    const secret = cfg.feePayerSecret || cfg.local?.feePayerSecret;
    this.lifetimes =
      secret && cfg.networkPassphrase === Networks.TESTNET
        ? new Lifetimes({ server: this.rpcClient.server, payer: deriveServerKeypair(secret, "lifetimes"), networkPassphrase: cfg.networkPassphrase, fund: (k) => this.fundWithFriendbot(k) })
        : null;
  }

  public keepAlive(keys: xdr.LedgerKey[]): void {
    this.lifetimes?.keep(keys);
  }

  /** Registered agent (the sponsor). Read-only simulations need only its public key. */
  protected agentPublicKey(): string {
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
  protected async getSponsorKeypair(): Promise<Keypair> {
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

  public withFeePayer<T>(job: () => Promise<T>): Promise<T> {
    // Without a configured key the first job funds the in-memory payer, whoever builds its transaction.
    const run = this.submitQueue.then(() => (this.cfg.local ? this.getSponsorKeypair() : undefined)).then(job);
    this.submitQueue = run.catch(() => undefined);
    return run;
  }

  protected submitContractTx(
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
  protected submitOperation(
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
    const { cpuInstructions, envelope, ...sent } = await withFreshSequence(async () => {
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

      return { ...(await sendSigned(this.rpcClient.server, assembled)), cpuInstructions, envelope: assembled };
    });
    const final = await this.confirm(sent.hash, envelope);
    this.keepAlive(persistentKeysOf(sorobanDataOf(envelope)));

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
  protected async confirm(txHash: string, envelope: Transaction): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
    const final = await confirmSigned(this.rpcClient.server, envelope);
    if (final.status !== "SUCCESS") throw new Error(`Transaction ${txHash} ended with status ${final.status}`);
    return final;
  }

  private describeSimError(errStr: string): string {
    const code = parseContractErrorCode(errStr);
    const head = errStr.split("\n")[0] ?? errStr;
    return code === undefined ? head : `ContractError #${code} (${head})`;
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

  /** True when `contractId` runs exactly this deployment's code, so a look-alike contract is never trusted. */
  protected async runsCode(contractId: string, wasmHash: string | undefined): Promise<boolean> {
    const { entries } = await this.rpcClient.server.getLedgerEntries(new Contract(contractId).getFootprint());
    const instance = entries[0]?.val as unknown as { contractData: { val: { instance: { executable: { wasmHash?: { value: Uint8Array } } } } } } | undefined;
    const code = instance?.contractData.val.instance.executable.wasmHash?.value;
    return code !== undefined && bytesToHex(new Uint8Array(code)) === wasmHash;
  }

  public async getVaultBuckets(vaultId: string, tokenId = this.cfg.deployment.contracts.xlmSacId): Promise<BucketSnapshot | null> {
    if (!tokenId) return null;
    const bal = await this.rpcClient.getBucketBalances(vaultId, tokenId).catch(() => null);
    return bal ? toBucketSnapshot(bal) : null;
  }
}
