import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { Keypair, Networks, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { ChannelCursor } from "@parsec/sdk";
import { createApp } from "../src/app.js";
import type { ApiConfig } from "../src/config.js";
import {
  CHANNEL_REFILL_THRESHOLD_STROOPS,
  CHANNEL_TOP_UP_STROOPS,
  ChannelTopUpError,
  LiveStellarRelay,
  type ParsecRelay,
  planChannelTopUp,
} from "../src/relay.js";

const VAULT = "CB2GTMZQ5LA27LY7OURXXUDNL4RBGGFWWHF5WKU3JDJZ4ROH47AVZLUW";
const CHANNEL = "CCTMGFZ47JZY6I5I5BRXHLJXBVAENNHR335DTA6CJ2JWMIVRP76OBUUN";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const SPONSOR = Keypair.random();
const XLM = 10_000_000n;
/** $10 cap on the total channel deposit, like the live demo channel #1. */
const CAP_E7 = 100_000_000n;
/** $0.11 per XLM. */
const PRICE_E7 = 1_100_000n;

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
      contracts: {
        priceGuardId: "CPRICEGUARD",
        fleetManagerId: "",
        channelId: CHANNEL,
        treasuryVaults: [VAULT],
        xlmSacId: XLM_SAC,
        usdcSacId: "",
        reflectorOracleId: "",
      },
      wasmHashes: { priceGuard: "", treasury: "", lockdown: "", channel: "", fleetManager: "" },
      sampleMuxedAddress: "",
      activeChannelId: "1",
      recentTxs: [],
    },
    ...overrides,
  };
}

function cursor(overrides: Partial<ChannelCursor> = {}): ChannelCursor {
  return {
    channelId: "1",
    lastSeq: 10,
    settledAmount: 5n * XLM,
    deposit: 5n * XLM,
    recipientAddress: VAULT,
    recipientMuxedId: "4021",
    status: 0,
    commitmentPkHex: null,
    funder: SPONSOR.publicKey(),
    maxUsdCapE7: CAP_E7,
    ...overrides,
  };
}

type Stubbed = {
  submitContractTx: ReturnType<typeof vi.fn>;
  rpcClient: {
    getChannel: ReturnType<typeof vi.fn>;
    getGuardedPriceE7: ReturnType<typeof vi.fn>;
    getBucketBalances: ReturnType<typeof vi.fn>;
  };
};

/** Relay whose RPC reads are scripted and whose submissions are recorded, never sent. */
function stubbedRelay(ch: ChannelCursor | null, cfg: ApiConfig = config(), failTopUp?: Error) {
  const relay = new LiveStellarRelay(cfg);
  const r = relay as unknown as Stubbed;
  r.rpcClient.getChannel = vi.fn(async () => ch);
  r.rpcClient.getGuardedPriceE7 = vi.fn(async () => ({ price_e7: PRICE_E7 }));
  r.rpcClient.getBucketBalances = vi.fn(async () => null);
  r.submitContractTx = vi.fn(async (_contract: string, method: string) => {
    if (method === "top_up" && failTopUp) throw failTopUp;
    return { txHash: (method === "top_up" ? "70" : method === "settle_voucher" ? "5e" : "4c").repeat(32), cpuInstructions: 1, returnValue: undefined };
  });
  return { relay, r };
}

const voucher = (cumulative: bigint, channelId = "1") => ({
  channelId,
  cumulativeStroops: cumulative.toString(),
  seq: 11,
  signatureHex: "cd".repeat(64),
});
const methods = (r: Stubbed) => r.submitContractTx.mock.calls.map((c) => c[1] as string);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("planChannelTopUp", () => {
  const base = {
    channelId: "1",
    depositStroops: 5n * XLM,
    settledStroops: 0n,
    requestedCumulativeStroops: 400_000n,
    status: 0,
    funder: SPONSOR.publicKey(),
    sponsor: SPONSOR.publicKey(),
    maxUsdCapE7: CAP_E7,
    priceE7: PRICE_E7,
  };

  it("does nothing while at least 1 XLM remains and the deposit covers the voucher", () => {
    expect(planChannelTopUp({ ...base, settledStroops: 4n * XLM })).toEqual({ action: "none", remainingStroops: XLM });
  });

  it("tops up 5 XLM when the remaining deposit drops below 1 XLM", () => {
    const plan = planChannelTopUp({ ...base, settledStroops: 5n * XLM - 1n, requestedCumulativeStroops: 5n * XLM });
    expect(plan).toEqual({ action: "top_up", amountStroops: CHANNEL_TOP_UP_STROOPS, remainingStroops: 1n });
    expect(CHANNEL_REFILL_THRESHOLD_STROOPS).toBe(XLM);
  });

  it("tops up when the deposit cannot cover the requested voucher", () => {
    const plan = planChannelTopUp({ ...base, settledStroops: 5n * XLM, requestedCumulativeStroops: 5n * XLM + 400_000n });
    expect(plan).toMatchObject({ action: "top_up", amountStroops: CHANNEL_TOP_UP_STROOPS });
  });

  it("shrinks the top-up to stay 1% under the USD cap on the total deposit", () => {
    // $10 / $0.11 = 90.9 XLM max total; 99% of that minus an 88 XLM deposit leaves about 2 XLM.
    const plan = planChannelTopUp({ ...base, depositStroops: 88n * XLM, settledStroops: 88n * XLM, requestedCumulativeStroops: 88n * XLM + 1n });
    expect(plan.action).toBe("top_up");
    const amount = plan.action === "top_up" ? plan.amountStroops : 0n;
    expect(amount).toBeGreaterThan(0n);
    expect(amount).toBeLessThan(CHANNEL_TOP_UP_STROOPS);
    expect(((88n * XLM + amount) * PRICE_E7) / XLM).toBeLessThanOrEqual(CAP_E7);
  });

  it("reports UsdCapReached when no top-up fits under the cap", () => {
    const plan = planChannelTopUp({ ...base, depositStroops: 90n * XLM, settledStroops: 90n * XLM, requestedCumulativeStroops: 90n * XLM + 1n });
    expect(plan).toMatchObject({ action: "blocked", code: "UsdCapReached" });
    expect(plan.action === "blocked" && plan.reason).toMatch(/open_channel/);
  });

  it("refuses a closed or frozen channel, a non-funder sponsor and an oversized voucher", () => {
    const drained = { ...base, settledStroops: 5n * XLM };
    expect(planChannelTopUp({ ...drained, status: 1 })).toMatchObject({ action: "blocked", code: "ChannelNotOpen" });
    expect(planChannelTopUp({ ...drained, status: 2 })).toMatchObject({ action: "blocked", code: "ChannelNotOpen" });
    expect(planChannelTopUp({ ...drained, sponsor: null })).toMatchObject({ action: "blocked", code: "SponsorNotFunder" });
    expect(planChannelTopUp({ ...drained, funder: Keypair.random().publicKey() })).toMatchObject({ code: "SponsorNotFunder" });
    expect(
      planChannelTopUp({ ...drained, requestedCumulativeStroops: 5n * XLM + CHANNEL_TOP_UP_STROOPS + 1n })
    ).toMatchObject({ action: "blocked", code: "VoucherExceedsRefill" });
  });
});

describe("settleVoucher: automatic demo channel top-up", () => {
  it("tops up a drained channel #1 with a sponsor top_up before settle_voucher", async () => {
    const { relay, r } = stubbedRelay(cursor());
    const out = await relay.settleVoucher(voucher(5n * XLM + 400_000n));
    expect(methods(r)).toEqual(["top_up", "settle_voucher", "reconcile_direct_muxed_deposit"]);
    const [contract, , args] = r.submitContractTx.mock.calls[0]! as [string, string, xdr.ScVal[]];
    expect(contract).toBe(CHANNEL);
    expect(args.map((a) => scValToNative(a))).toEqual([1n, SPONSOR.publicKey(), CHANNEL_TOP_UP_STROOPS]);
    expect(out.channelTopUp).toEqual({
      channelId: "1",
      txHash: "70".repeat(32),
      explorerUrl: `https://stellar.expert/explorer/testnet/tx/${"70".repeat(32)}`,
      amountStroops: "50000000",
      depositBeforeStroops: "50000000",
      depositAfterStroops: "100000000",
      remainingBeforeStroops: "0",
    });
    expect(out.channelTopUpWarning).toBeNull();
    expect(out.deltaStroops).toBe("400000");
  });

  it("tops up when less than 1 XLM remains even though the voucher still fits", async () => {
    const { relay, r } = stubbedRelay(cursor({ settledAmount: 4n * XLM + 5_000_000n }));
    const out = await relay.settleVoucher(voucher(4n * XLM + 5_400_000n));
    expect(methods(r)[0]).toBe("top_up");
    expect(out.channelTopUp?.remainingBeforeStroops).toBe("5000000");
  });

  it("does not top up a healthy channel or a non-demo channel", async () => {
    const healthy = stubbedRelay(cursor({ settledAmount: 100_000n }));
    const out = await healthy.relay.settleVoucher(voucher(500_000n));
    expect(methods(healthy.r)).toEqual(["settle_voucher", "reconcile_direct_muxed_deposit"]);
    expect(out.channelTopUp).toBeNull();

    const other = stubbedRelay(cursor({ channelId: "2" }));
    await other.relay.settleVoucher(voucher(5n * XLM + 400_000n, "2"));
    expect(methods(other.r)).not.toContain("top_up");
  });

  it("throws an actionable ChannelTopUpError (nothing submitted) for a closed channel that cannot cover the voucher", async () => {
    const { relay, r } = stubbedRelay(cursor({ status: 2 }));
    const err = await relay.settleVoucher(voucher(5n * XLM + 400_000n)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChannelTopUpError);
    expect(err).toMatchObject({ code: "ChannelNotOpen" });
    expect((err as Error).message).toMatch(/PARSEC_ACTIVE_CHANNEL_ID/);
    expect(r.submitContractTx).not.toHaveBeenCalled();
  });

  it("settles with a warning when a needed top-up fails but the voucher still fits", async () => {
    const { relay, r } = stubbedRelay(cursor({ settledAmount: 4n * XLM + 5_000_000n }), config(), new Error("Simulation failed for top_up: ContractError #10"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const out = await relay.settleVoucher(voucher(4n * XLM + 5_400_000n));
    expect(methods(r)).toEqual(["top_up", "settle_voucher", "reconcile_direct_muxed_deposit"]);
    expect(out.channelTopUp).toBeNull();
    expect(out.channelTopUpWarning).toMatch(/UsdCapExceeded/);
    expect(warn).toHaveBeenCalled();
  });

  it("never tops up without the funded sponsor key and reports why when the voucher does not fit", async () => {
    const { relay, r } = stubbedRelay(cursor(), config({ feePayerSecret: "" }));
    await expect(relay.settleVoucher(voucher(5n * XLM + 400_000n))).rejects.toMatchObject({ code: "SponsorNotFunder" });
    expect(r.submitContractTx).not.toHaveBeenCalled();
  });
});

describe("POST /api/mpp/settle with the channel refill guard", () => {
  it("maps a ChannelTopUpError to HTTP 409 with its code", async () => {
    const relay = {
      settleVoucher: vi.fn(async () => {
        throw new ChannelTopUpError("UsdCapReached", "Demo channel #1 total deposit is at its USD cap");
      }),
      getState: vi.fn(async () => ({})),
    } as unknown as ParsecRelay;
    const app = createApp({ config: config(), relay });
    const res = await request(app).post("/api/mpp/settle").send(voucher(1n));
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "Demo channel #1 total deposit is at its USD cap", code: "UsdCapReached" });
  });
});
