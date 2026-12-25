import { Account, Address, Contract, Keypair, type Transaction, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { bytesToHex } from "./pq-payloads.js";
import { withRpcRetry } from "./rpc-retry.js";
import { extractCpuInstructions } from "./stellar.js";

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
