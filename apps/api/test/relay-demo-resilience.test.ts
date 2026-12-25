import { afterEach, describe, expect, it, vi } from "vitest";
import { Account, Address, Keypair, Networks, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { ApiConfig } from "../src/config.js";
import {
  AGENT_HOT_REFILL_DEPOSIT_STROOPS,
  AgentKeyNotConfiguredError,
  LiveStellarRelay,
  VAULT_GUARDIAN_NOT_CONFIGURED,
  type AgentHotTopUp,
  type SimulateSpendResult,
} from "../src/relay.js";

const VAULT = "CB2GTMZQ5LA27LY7OURXXUDNL4RBGGFWWHF5WKU3JDJZ4ROH47AVZLUW";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PK_HASH = "ab".repeat(32);
const SPONSOR = Keypair.random();

function config(overrides: Partial<ApiConfig> = {}): ApiConfig {
  return {
    port: 8787,
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: Networks.TESTNET,
    feePayerSecret: SPONSOR.secret(),
    mppEd25519SeedHex: "",
    recoveryHtmlPath: "/nonexistent/parsec-recovery.html",
    deployment: {
      network: "testnet",
      rpcUrl: "https://soroban-testnet.stellar.org",
      networkPassphrase: Networks.TESTNET,
      sponsorPublicKey: SPONSOR.publicKey(),
      vaultGuardianPkHashHex: PK_HASH,
      contracts: {
        priceGuardId: "",
        fleetManagerId: "",
        channelId: "",
        treasuryVaults: [VAULT],
        xlmSacId: XLM_SAC,
        usdcSacId: "",
        reflectorOracleId: "",
      },
      wasmHashes: { priceGuard: "", treasury: "", lockdown: "", channel: "", fleetManager: "" },
      sampleMuxedAddress: "",
      activeChannelId: "1",
      proofs: {
        customAccountCheckAuth: {
          label: "CustomAccount __check_auth",
          txHash: "cd".repeat(32),
          explorerUrl: "https://stellar.expert/explorer/testnet/tx/" + "cd".repeat(32),
          cpuInstructions: 4_000_000,
        },
      },
      recentTxs: [],
    },
    ...overrides,
  };
}

function sim(overrides: Partial<SimulateSpendResult> = {}): SimulateSpendResult {
  return {
    allowed: true,
    amountXlm: 0.5,
    stroops: "5000000",
    recipient: SPONSOR.publicKey(),
    usdE7: "1000000",
    estimatedUsd: 0.1,
    capUsd: 1,
    errorCode: "NONE",
    errorName: "NONE",
    diagnostic: "ok",
    cpuInstructions: 1,
    ...overrides,
  };
}

type Internals = {
  simulateSpend: ReturnType<typeof vi.fn>;
  readAgentHotStroops: ReturnType<typeof vi.fn>;
  refillAgentHot: ReturnType<typeof vi.fn>;
  submitContractTx: ReturnType<typeof vi.fn>;
  getSponsorKeypair: () => Promise<Keypair>;
};

const TOP_UP: AgentHotTopUp = {
  txHash: "ef".repeat(32),
  explorerUrl: "https://stellar.expert/explorer/testnet/tx/" + "ef".repeat(32),
  depositStroops: AGENT_HOT_REFILL_DEPOSIT_STROOPS.toString(),
  agentHotBeforeStroops: "5000000",
  agentHotAfterStroops: "15000000",
};

/** Relay whose RPC-facing helpers are stubbed: the sim verdicts and AgentHot readings are scripted. */
function stubbedRelay(opts: { sims: SimulateSpendResult[]; hot: bigint | null; cfg?: ApiConfig }) {
  const relay = new LiveStellarRelay(opts.cfg ?? config());
  const r = relay as unknown as Internals;
  const queue = [...opts.sims];
  r.simulateSpend = vi.fn(async () => queue.shift() ?? opts.sims[opts.sims.length - 1]!);
  r.readAgentHotStroops = vi.fn(async () => opts.hot);
  r.refillAgentHot = vi.fn(async () => TOP_UP);
  r.submitContractTx = vi.fn(async () => ({ txHash: "aa".repeat(32), cpuInstructions: 7, returnValue: undefined }));
  return { relay, r };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("shared demo resilience: AgentHot auto top-up before a live agent spend", () => {
  it("refills Vault Alpha with a 10 XLM deposit_muxed when AgentHot is below 1 XLM, then spends", async () => {
    const { relay, r } = stubbedRelay({ sims: [sim(), sim()], hot: 5_000_000n });
    const out = await relay.executeAgentSpend({ amountXlm: 0.5 });
    expect(r.refillAgentHot).toHaveBeenCalledTimes(1);
    expect(r.refillAgentHot).toHaveBeenCalledWith(VAULT, 5_000_000n);
    expect(r.simulateSpend).toHaveBeenCalledTimes(2);
    expect(out.executed).toBe(true);
    expect(out.topUp).toEqual(TOP_UP);
    expect(r.submitContractTx).toHaveBeenCalledTimes(1);
    expect(r.submitContractTx.mock.calls[0]![1]).toBe("agent_spend");
  });

  it("does not refill when AgentHot already holds at least 1 XLM", async () => {
    const { relay, r } = stubbedRelay({ sims: [sim()], hot: 10_000_000n });
    const out = await relay.executeAgentSpend({ amountXlm: 0.5 });
    expect(r.refillAgentHot).not.toHaveBeenCalled();
    expect(out.executed).toBe(true);
    expect(out.topUp).toBeNull();
  });

  it("refills on InsufficientBucketBalance (#15) and returns the block if the refill is still not enough", async () => {
    const blocked = sim({ allowed: false, errorCode: "ContractError #15", errorName: "TreasuryError::InsufficientBucketBalance" });
    const { relay, r } = stubbedRelay({ sims: [blocked, blocked], hot: 20_000_000n });
    const out = await relay.executeAgentSpend({ amountXlm: 3 });
    expect(r.refillAgentHot).toHaveBeenCalledTimes(1);
    expect(out.executed).toBe(false);
    expect(out.errorCode).toBe("ContractError #15");
    expect(out.topUp).toEqual(TOP_UP);
    expect(r.submitContractTx).not.toHaveBeenCalled();
  });

  it("never refills or submits for any other block (per-tx cap #13 stays read-only)", async () => {
    const blocked = sim({ allowed: false, errorCode: "ContractError #13", errorName: "TreasuryError::PerTxCapExceeded" });
    const { relay, r } = stubbedRelay({ sims: [blocked], hot: 0n });
    const out = await relay.executeAgentSpend({ amountXlm: 20 });
    expect(r.readAgentHotStroops).not.toHaveBeenCalled();
    expect(r.refillAgentHot).not.toHaveBeenCalled();
    expect(r.submitContractTx).not.toHaveBeenCalled();
    expect(out).toMatchObject({ executed: false, errorCode: "ContractError #13", topUp: null });
  });

  it("never refills without the sponsor key, and still refuses to sign the spend", async () => {
    const { relay, r } = stubbedRelay({ sims: [sim()], hot: 0n, cfg: config({ feePayerSecret: "" }) });
    await expect(relay.executeAgentSpend({ amountXlm: 0.5 })).rejects.toBeInstanceOf(AgentKeyNotConfiguredError);
    expect(r.refillAgentHot).not.toHaveBeenCalled();
  });

  it("refillAgentHot submits sponsor -> Vault Alpha W... #4021 deposit_muxed of 10 XLM", async () => {
    const relay = new LiveStellarRelay(config());
    const r = relay as unknown as Omit<Internals, "refillAgentHot"> & {
      refillAgentHot(vaultId: string, before: bigint): Promise<AgentHotTopUp>;
    };
    r.submitContractTx = vi.fn(async () => ({ txHash: "bb".repeat(32), cpuInstructions: 1, returnValue: undefined }));
    r.readAgentHotStroops = vi.fn(async () => 15_000_000n);
    const out = await r.refillAgentHot(VAULT, 5_000_000n);
    const [contractId, method, args] = r.submitContractTx.mock.calls[0]!;
    expect(contractId).toBe(VAULT);
    expect(method).toBe("deposit_muxed");
    expect((args as unknown[]).length).toBe(4);
    expect(out).toMatchObject({
      depositStroops: "100000000",
      agentHotBeforeStroops: "5000000",
      agentHotAfterStroops: "15000000",
    });
  });
});

describe("verifyP30Auth without the offline vault custody guardian", () => {
  function p30Relay(recordingError: string | null) {
    const relay = new LiveStellarRelay(config());
    const r = relay as unknown as {
      lookupTxStatus: ReturnType<typeof vi.fn>;
      rpcClient: {
        readContractView: ReturnType<typeof vi.fn>;
        server: {
          getLatestLedger: ReturnType<typeof vi.fn>;
          getAccount: ReturnType<typeof vi.fn>;
          simulateTransaction: ReturnType<typeof vi.fn>;
        };
      };
    };
    r.lookupTxStatus = vi.fn(async () => ({ status: "SUCCESS", ledger: 123, via: "soroban-rpc" }));
    r.rpcClient.readContractView = vi.fn(async () => ({ param_set: 65, pk_hash: Buffer.from(PK_HASH, "hex") }));
    r.rpcClient.server.getLatestLedger = vi.fn(async () => ({ sequence: 1000 }));
    r.rpcClient.server.getAccount = vi.fn(async () => new Account(SPONSOR.publicKey(), "1"));
    r.rpcClient.server.simulateTransaction = vi.fn(async () =>
      recordingError === null
        ? { transactionData: {}, events: [], latestLedger: 1000 }
        : { error: recordingError, events: [], latestLedger: 1000 }
    );
    return relay;
  }

  it("reports SKIPPED (not FAILED) and stays verified when the recorded tx, guardian and P30 bug check out", async () => {
    const out = await p30Relay("HostError: Error(Context, InternalError) host.0.storage.try_borrow_mut failed").verifyP30Auth();
    expect(out.liveEnforcingSimulation).toBe("SKIPPED");
    expect(out.liveEnforcingError).toBe(VAULT_GUARDIAN_NOT_CONFIGURED);
    expect(out.guardianCommitmentMatches).toBe(true);
    expect(out.recordingModeBugConfirmed).toBe(true);
    expect(out.liveRpcVerified).toBe(true);
    expect(out).toMatchObject({ submitted: false, xlmSpent: "0", liveEnforcingCpuInstructions: 0 });
  });

  it("stays verified when the RPC runs the upstream host fix and recording mode works", async () => {
    const out = await p30Relay(null).verifyP30Auth();
    expect(out.recordingModeBugConfirmed).toBe(false);
    expect(out.recordingModeError).toBeNull();
    expect(out.liveRpcVerified).toBe(true);
  });

  it("is not verified when recording mode fails with an unrelated error", async () => {
    const out = await p30Relay("HostError: Error(Contract, #7)").verifyP30Auth();
    expect(out.liveEnforcingSimulation).toBe("SKIPPED");
    expect(out.recordingModeBugConfirmed).toBe(false);
    expect(out.liveRpcVerified).toBe(false);
  });
});

describe("a key that is handed in", () => {
  const report = { contractId: VAULT, agent: Keypair.random().publicKey(), finder: SPONSOR.publicKey(), signatureHex: "ab".repeat(64) };
  const answer = async (returnValue: xdr.ScVal) => {
    const { relay, r } = stubbedRelay({ sims: [], hot: null });
    (r as unknown as { submitForVisitor: unknown }).submitForVisitor = vi.fn(async () => ({ txHash: "aa".repeat(32), cpuInstructions: 7, returnValue }));
    return (await relay.reportLeakedKey(report)).reward;
  };

  it("earns what the contract says it paid", async () => {
    const field = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });
    const paid = xdr.ScVal.scvMap([field("amount", nativeToScVal(8_826_570n, { type: "i128" })), field("token", Address.fromString(XLM_SAC).toScVal())]);
    expect(await answer(paid)).toEqual({ tokenId: XLM_SAC, amountStroops: "8826570" });
  });

  it("earns nothing when no reward was set aside", async () => {
    expect(await answer(xdr.ScVal.scvVoid())).toBeNull();
  });
});

describe("runRedteam payee", () => {
  it("sends the over-cap attack to the allowlisted merchant, so the dollar cap is what refuses it", async () => {
    const merchant = Keypair.random().publicKey();
    const cfg = config();
    const relay = new LiveStellarRelay({ ...cfg, deployment: { ...cfg.deployment, merchantPublicKey: merchant } });
    const r = relay as unknown as { simulateForRejection: ReturnType<typeof vi.fn> };
    r.simulateForRejection = vi.fn(async () => ({ rejected: true }));
    await relay.runRedteam("over_usd_cap");
    const args = r.simulateForRejection.mock.calls[0]![3] as Parameters<typeof scValToNative>[0][];
    expect(scValToNative(args[0]!)).toBe(SPONSOR.publicKey());
    expect(scValToNative(args[2]!)).toBe(merchant);
  });
});
