import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { Keypair } from "@stellar/stellar-sdk";
import {
  bytesToHex,
  generatePqKeypair,
  signPqAction,
} from "@parsec/sdk";
import { createApp } from "../src/app.js";
import type { ApiConfig } from "../src/config.js";
import type { ParsecRelay } from "../src/relay.js";
import {
  type ParsecX402Facilitator,
  buildX402Requirements,
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from "../src/x402.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const MERCHANT = Keypair.random().publicKey();
const X402_VAULT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const FEE_PAYER = Keypair.random();

const CONFIG: ApiConfig = {
  port: 8787,
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: PASSPHRASE,
  feePayerSecret: FEE_PAYER.secret(),
  mppEd25519SeedHex: "",
  recoveryHtmlPath: "/nonexistent/parsec-recovery.html",
  deployment: {
    network: "testnet",
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: PASSPHRASE,
    sponsorPublicKey: FEE_PAYER.publicKey(),
    merchantPublicKey: MERCHANT,
    contracts: {
      priceGuardId: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
      fleetManagerId: XLM_SAC,
      channelId: XLM_SAC,
      treasuryVaults: ["CTREASURY1"],
      x402VaultId: X402_VAULT,
      xlmSacId: XLM_SAC,
      usdcSacId: X402_VAULT,
      reflectorOracleId: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
    },
    wasmHashes: { priceGuard: "", treasury: "ab".repeat(32), lockdown: "", channel: "", fleetManager: "" },
    sampleMuxedAddress: "",
    activeChannelId: "1",
    recentTxs: [],
  },
};

const BUCKETS = { cold_pq: "7000000", tax_reserve: "2000000", agent_hot: "1000000", total_tracked: "10000000" };

function relay(overrides: Partial<ParsecRelay> = {}): ParsecRelay {
  return {
    getState: vi.fn(async () => ({})),
    getChannelCursor: vi.fn(async () => null),
    getXlmPriceUsd: vi.fn(async () => null),
    getVaultBuckets: vi.fn(async () => BUCKETS),
    ...overrides,
  } as unknown as ParsecRelay;
}

function facilitator(over: Partial<ParsecX402Facilitator> = {}): ParsecX402Facilitator {
  return {
    verify: vi.fn(async () => ({ isValid: true, payer: X402_VAULT })),
    settle: vi.fn(async () => ({ success: true, transaction: "cd".repeat(32), network: "stellar:testnet", payer: X402_VAULT })),
    getExtra: () => ({ areFeesSponsored: true }),
    explainSimulationFailure: vi.fn(async () => null),
    ...over,
  } as ParsecX402Facilitator;
}

async function signedHeader(units = 1, overrides: Record<string, unknown> = {}) {
  const requirements = await buildX402Requirements({ xlmSacId: XLM_SAC, payTo: MERCHANT, units, vaultHint: X402_VAULT });
  return encodePaymentSignatureHeader({
    x402Version: 2,
    accepted: { ...requirements, ...overrides },
    payload: { transaction: "AAAA" },
  });
}

describe("x402 v2 agent-service (POST /api/x402/agent-service)", () => {
  it("answers 402 with a PAYMENT-REQUIRED header for 0.05 XLM to the independent merchant", async () => {
    const app = createApp({ config: CONFIG, relay: relay(), x402Facilitator: facilitator() });
    const res = await request(app).post("/api/x402/agent-service").send({});
    expect(res.status).toBe(402);
    const required = decodePaymentRequiredHeader(res.headers["payment-required"]!);
    expect(required.x402Version).toBe(2);
    expect(required.accepts[0]).toMatchObject({
      scheme: "exact",
      network: "stellar:testnet",
      asset: XLM_SAC,
      amount: "500000",
      payTo: MERCHANT,
      extra: { areFeesSponsored: true, parsecVault: X402_VAULT },
    });
    expect(res.body.accepts[0].payTo).toBe(MERCHANT);
    const big = await request(app).post("/api/x402/agent-service").send({ units: 400 });
    expect(decodePaymentRequiredHeader(big.headers["payment-required"]!).accepts[0]!.amount).toBe("200000000");
  });

  it("verifies and settles a matching payment and returns PAYMENT-RESPONSE", async () => {
    const fac = facilitator();
    const app = createApp({ config: CONFIG, relay: relay(), x402Facilitator: fac });
    const res = await request(app)
      .post("/api/x402/agent-service")
      .set("PAYMENT-SIGNATURE", await signedHeader())
      .send({ prompt: "hi" });
    expect(res.status).toBe(200);
    expect(res.body.payment).toMatchObject({ payTo: MERCHANT, amountStroops: "500000", txHash: "cd".repeat(32) });
    expect(res.body.buckets.after).toEqual(BUCKETS);
    expect(decodePaymentResponseHeader(res.headers["payment-response"]!)).toMatchObject({ success: true });
    expect(fac.verify).toHaveBeenCalledTimes(1);
    expect(fac.settle).toHaveBeenCalledTimes(1);
  });

  it("refuses a payload that does not match the requirements before touching the facilitator", async () => {
    const fac = facilitator();
    const app = createApp({ config: CONFIG, relay: relay(), x402Facilitator: fac });
    const attacker = Keypair.random().publicKey();
    const res = await request(app)
      .post("/api/x402/agent-service")
      .set("PAYMENT-SIGNATURE", await signedHeader(1, { payTo: attacker }))
      .send({});
    expect(res.status).toBe(402);
    expect(res.body.error).toMatch(/does not match/);
    expect(fac.verify).not.toHaveBeenCalled();
    const garbage = await request(app).post("/api/x402/agent-service").set("PAYMENT-SIGNATURE", "%%%").send({});
    expect(garbage.status).toBe(402);
  });

  it("reports the on-chain block when the vault's __check_auth rejects the payment", async () => {
    const fac = facilitator({
      verify: vi.fn(async () => ({ isValid: false, invalidReason: "invalid_exact_stellar_payload_simulation_failed", payer: X402_VAULT })),
      explainSimulationFailure: vi.fn(async () => ({ code: 13, name: "PerTxCapExceeded", qualifiedName: "TreasuryError::PerTxCapExceeded", firstLine: "HostError" })),
    });
    const app = createApp({ config: CONFIG, relay: relay(), x402Facilitator: fac });
    const res = await request(app)
      .post("/api/x402/agent-service")
      .set("PAYMENT-SIGNATURE", await signedHeader(400))
      .send({ units: 400 });
    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({ blockedOnChain: true, contractError: { code: 13 } });
    expect(fac.settle).not.toHaveBeenCalled();
  });

  it("returns 503 for settlement without a facilitator and when no merchant is configured", async () => {
    const app = createApp({ config: CONFIG, relay: relay(), x402Facilitator: null });
    const res = await request(app).post("/api/x402/agent-service").set("PAYMENT-SIGNATURE", await signedHeader()).send({});
    expect(res.status).toBe(503);
    const noMerchant = createApp({
      config: { ...CONFIG, deployment: { ...CONFIG.deployment, merchantPublicKey: undefined } },
      relay: relay(),
      x402Facilitator: null,
    });
    expect((await request(noMerchant).post("/api/x402/agent-service").send({})).status).toBe(503);
  });
});
