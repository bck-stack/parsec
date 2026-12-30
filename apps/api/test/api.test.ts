import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { Keypair } from "@stellar/stellar-sdk";
import { createApp } from "../src/app.js";
import type { ApiConfig } from "../src/config.js";
import type { ParsecRelay } from "../src/relay.js";

const SPONSOR = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();

const TEST_CONFIG: ApiConfig = {
  port: 8787,
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
  feePayerSecret: "",
  mppEd25519SeedHex: "11".repeat(32),
  recoveryHtmlPath: "/nonexistent/parsec-recovery.html",
  deployment: {
    network: "testnet",
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: "Test SDF Network ; September 2015",
    contracts: {
      priceGuardId: "CPRICEGUARD",
      fleetManagerId: "CFLEETMANAGER",
      channelId: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      treasuryVaults: ["CTREASURY1"],
      xlmSacId: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      usdcSacId: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      reflectorOracleId: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
    },
    wasmHashes: {
      priceGuard: "aa".repeat(32),
      treasury: "bb".repeat(32),
      lockdown: "cc".repeat(32),
      channel: "dd".repeat(32),
      fleetManager: "ee".repeat(32),
    },
    sampleMuxedAddress: "WAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
    activeChannelId: "1",
    recentTxs: [],
  },
};

function makeMockRelay(): ParsecRelay {
  return {
    getState: vi.fn(async () => ({ protocolVersion: 30, network: "Stellar Testnet" })),
    getChannelCursor: vi.fn(async () => null),
    getXlmPriceUsd: vi.fn(async () => ({
      priceUsd: 0.5,
      priceE7: "5000000",
      timestampMedian: "1800000000",
    })),
    settleVoucher: vi.fn(async (p) => ({
      txHash: "ab".repeat(32),
      explorerUrl: "https://stellar.expert/explorer/testnet/tx/" + "ab".repeat(32),
      reconcileTxHash: "ba".repeat(32),
      reconcileExplorerUrl: "https://stellar.expert/explorer/testnet/tx/" + "ba".repeat(32),
      reconcileError: null,
      settledStroops: p.cumulativeStroops,
      deltaStroops: p.cumulativeStroops,
      subAccountW: "W123",
      waterfallSplit: { coldBps: 7000, reserveBps: 2000, hotBps: 1000 },
      updatedBuckets: { cold_pq: "700", tax_reserve: "200", agent_hot: "100", total_tracked: "1000" },
    })),
    depositMuxed: vi.fn(async () => ({
      txHash: "cd".repeat(32),
      explorerUrl: "https://stellar.expert/explorer/testnet/tx/" + "cd".repeat(32),
      subAccountW: "W4021",
      buckets: { cold_pq: "700", tax_reserve: "200", agent_hot: "100", total_tracked: "1000" },
    })),
    runRedteam: vi.fn(async (attack) => ({
      attack,
      rejected: true,
      errorCode: "ContractError #13",
      errorName: "TreasuryError::PerTxCapExceeded",
      diagnostic: "PerTxCapExceeded",
      explanation: "Blocked",
    })),
    simulateSpend: vi.fn(async ({ amountXlm, recipient }) => {
      const stroops = BigInt(Math.round(amountXlm * 1e7));
      const usd = amountXlm * 0.111;
      const base = {
        amountXlm,
        stroops: stroops.toString(),
        recipient: recipient ?? SPONSOR,
        capUsd: 1.0,
        cpuInstructions: 0,
      };
      if (recipient && recipient !== SPONSOR) {
        return {
          ...base,
          allowed: false,
          usdE7: null,
          estimatedUsd: usd,
          errorCode: "ContractError #10",
          errorName: "TreasuryError::RecipientNotAllowlisted",
          diagnostic: "HostError: Error(Contract, #10)",
        };
      }
      if (usd > 1.0) {
        return {
          ...base,
          allowed: false,
          usdE7: null,
          estimatedUsd: usd,
          errorCode: "ContractError #13",
          errorName: "TreasuryError::PerTxCapExceeded",
          diagnostic: "HostError: Error(Contract, #13)",
        };
      }
      return {
        ...base,
        allowed: true,
        usdE7: String(Math.round(usd * 1e7)),
        estimatedUsd: usd,
        errorCode: "NONE",
        errorName: "NONE",
        diagnostic: "Simulation succeeded",
        cpuInstructions: 512_000,
      };
    }),
    qdayLockdown: vi.fn(async (p) => ({
      txHash: "ef".repeat(32),
      explorerUrl: "https://stellar.expert/explorer/testnet/tx/" + "ef".repeat(32),
      cpuInstructions: 2741000,
      ed25519BaselineCpu: 820000,
      fleetVaultsLocked: p.restore ? 0 : 3,
      lockdownActive: !p.restore,
    })),
    getRecentContractEvents: vi.fn(async () => ({
      startLedger: 100,
      latestLedger: 9100,
      events: [
        {
          id: "0000000000000000001-0000000000",
          contractId: "CTREASURY1",
          contractName: "Vault Alpha",
          ledger: 9000,
          ledgerClosedAt: "2026-12-22T11:41:27Z",
          txHash: "12".repeat(32),
          topics: ["deposit_split_event", "4021", "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"],
          value: '{"amount":"30000","cold":"21000","hot":"3000","reserve":"6000"}',
        },
      ],
    })),
    verifyP30Auth: vi.fn(async () => ({
      txHash: "fb22c9c881762066bad6b88d75fd1eeb4a12ab658233acd73d69d09946d85e24",
      ledger: 6382312,
      txStatus: "SUCCESS",
      txVerifiedVia: "soroban-rpc" as const,
      vaultId: "CTREASURY1",
      guardianParamSet: 65,
      guardianPkHashHex: "d3".repeat(32),
      guardianCommitmentMatches: true,
      enforcingCpuInstructions: 3971434,
      liveEnforcingCpuInstructions: 3971434,
      liveEnforcingSimulation: "SUCCESS" as const,
      liveEnforcingError: null,
      recordingModeBugConfirmed: true,
      recordingModeError: "HostError: Error(Context, InternalError) (host.0.storage.try_borrow_mut failed)",
      liveRpcVerified: true,
      submitted: false as const,
      xlmSpent: "0" as const,
      latestLedger: 6385188,
      elapsedMs: 986,
    })),
  };
}

describe("@parsec/api endpoints", () => {
  it("returns 200 OK on HEAD /", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const res = await request(app).head("/");
    expect(res.status).toBe(200);
  });

  it("returns 200 OK on GET /api/health", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("returns live state on GET /api/state", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const res = await request(app).get("/api/state");
    expect(res.status).toBe(200);
    expect(res.body.protocolVersion).toBe(30);
  });

  it("returns HTTP 402 Payment Required with WWW-Authenticate on POST /api/mpp/inference", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const res = await request(app).post("/api/mpp/inference").send({ prompt: "test" });
    expect(res.status).toBe(402);
    expect(res.headers["www-authenticate"]).toMatch(/^Stellar-MPP /);
    expect(res.headers["www-authenticate"]).toContain('method="stellar"');
    expect(res.body.channelId).toBe("1");
    expect(res.body.rateStroopsPerToken).toBe("10000");
  });

  it("rejects an unverified Authorization header on POST /api/mpp/inference", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const res = await request(app)
      .post("/api/mpp/inference")
      .set("Authorization", 'Payment method="stellar", voucher="abc"')
      .send({ prompt: "test" });
    expect(res.status).toBe(402);
    expect(res.body.ok).toBeUndefined();
    expect(res.body.reason).toBe("format");
  });

  it("streams SSE tokens with monotonic voucher math on GET /api/mpp/stream", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay(), streamIntervalMs: 2 });
    const res = await request(app).get("/api/mpp/stream?prompt=hello&maxTokens=5");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.text).toContain('"seq":1');
    expect(res.text).toContain('"seq":5');
    expect(res.text).toContain('"cumulativeStroops":"50000"');
    expect(res.text).toContain("event: done");
  });

  it("validates settle payload and rejects malformed signature", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const res = await request(app)
      .post("/api/mpp/settle")
      .send({ channelId: "1", cumulativeStroops: "1000", seq: 1, signatureHex: "bad" });
    expect(res.status).toBe(400);
  });

  it("submits valid settle payload to relay", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const res = await request(app)
      .post("/api/mpp/settle")
      .send({ channelId: "1", cumulativeStroops: "50000", seq: 5, signatureHex: "aa".repeat(64) });
    expect(res.status).toBe(200);
    expect(res.body.settledStroops).toBe("50000");
  });

  it("validates deposit-muxed input and calls relay", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const bad = await request(app)
      .post("/api/demo/deposit-muxed")
      .send({ muxedId: "abc", amountStroops: "100" });
    expect(bad.status).toBe(400);

    const ok = await request(app)
      .post("/api/demo/deposit-muxed")
      .send({ muxedId: "4021", amountStroops: "10000000" });
    expect(ok.status).toBe(200);
    expect(ok.body.subAccountW).toBe("W4021");
  });

  it("validates redteam attack enum and returns rejection trace", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const bad = await request(app).post("/api/demo/redteam").send({ attack: "invalid" });
    expect(bad.status).toBe(400);

    const ok = await request(app).post("/api/demo/redteam").send({ attack: "over_usd_cap" });
    expect(ok.status).toBe(200);
    expect(ok.body.rejected).toBe(true);
  });

  it("validates ML-DSA-65 byte lengths on qday-lockdown and qday-restore", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const bad = await request(app)
      .post("/api/demo/qday-lockdown")
      .send({ publicKeyHex: "aa", signatureHex: "bb", nonce: "0" });
    expect(bad.status).toBe(400);

    const payload = {
      publicKeyHex: "aa".repeat(1952),
      signatureHex: "bb".repeat(3309),
      nonce: "0",
    };
    const lockRes = await request(app).post("/api/demo/qday-lockdown").send(payload);
    expect(lockRes.status).toBe(200);
    expect(lockRes.body.fleetVaultsLocked).toBe(3);

    const restRes = await request(app).post("/api/demo/qday-restore").send(payload);
    expect(restRes.status).toBe(200);
    expect(restRes.body.lockdownActive).toBe(false);
  });

  it("enforces rate limiting on demo endpoints", async () => {
    const app = createApp({
      config: TEST_CONFIG,
      relay: makeMockRelay(),
      rateLimitMax: 2,
      rateLimitWindowMs: 60_000,
    });
    await request(app).post("/api/demo/redteam").send({ attack: "over_usd_cap" }).expect(200);
    await request(app).post("/api/demo/redteam").send({ attack: "over_usd_cap" }).expect(200);
    const third = await request(app).post("/api/demo/redteam").send({ attack: "over_usd_cap" });
    expect(third.status).toBe(429);
  });

  it("simulates a custom agent_spend under the $1 cap as allowed", async () => {
    const relay = makeMockRelay();
    const app = createApp({ config: TEST_CONFIG, relay });
    const res = await request(app).post("/api/demo/simulate-spend").send({ amountXlm: 2 });
    expect(res.status).toBe(200);
    expect(res.body.allowed).toBe(true);
    expect(res.body.stroops).toBe("20000000");
    expect(res.body.capUsd).toBe(1);
    expect(res.body.usdE7).toBe("2220000");
    expect(relay.simulateSpend).toHaveBeenCalledWith({ amountXlm: 2 });
  });

  it("returns PerTxCapExceeded (#13) for a spend over the $1 cap", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const res = await request(app).post("/api/demo/simulate-spend").send({ amountXlm: 20 });
    expect(res.status).toBe(200);
    expect(res.body.allowed).toBe(false);
    expect(res.body.errorCode).toBe("ContractError #13");
    expect(res.body.errorName).toBe("TreasuryError::PerTxCapExceeded");
  });

  it("returns RecipientNotAllowlisted (#10) for an unlisted recipient", async () => {
    const relay = makeMockRelay();
    const app = createApp({ config: TEST_CONFIG, relay });
    const rogue = Keypair.random().publicKey();
    const res = await request(app)
      .post("/api/demo/simulate-spend")
      .send({ amountXlm: 0.5, recipient: rogue });
    expect(res.status).toBe(200);
    expect(res.body.allowed).toBe(false);
    expect(res.body.errorName).toBe("TreasuryError::RecipientNotAllowlisted");
    expect(relay.simulateSpend).toHaveBeenCalledWith({ amountXlm: 0.5, recipient: rogue });
  });

  it("rejects invalid simulate-spend input with HTTP 400", async () => {
    const relay = makeMockRelay();
    const app = createApp({ config: TEST_CONFIG, relay });
    for (const body of [
      {},
      { amountXlm: 0 },
      { amountXlm: -1 },
      { amountXlm: 1_000_001 },
      { amountXlm: "2" },
      { amountXlm: 2, recipient: "not-an-address" },
    ]) {
      const res = await request(app).post("/api/demo/simulate-spend").send(body);
      expect(res.status).toBe(400);
    }
    expect(relay.simulateSpend).not.toHaveBeenCalled();
  });

  it("returns 502 when the live spend simulation fails", async () => {
    const relay = makeMockRelay();
    (relay.simulateSpend as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("RPC down"));
    const app = createApp({ config: TEST_CONFIG, relay });
    const res = await request(app).post("/api/demo/simulate-spend").send({ amountXlm: 2 });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain("RPC down");
  });

  it("returns 404 when recovery HTML file is missing", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const res = await request(app).get("/api/recovery-html");
    expect(res.status).toBe(404);
  });

  it("rejects qday-restore with invalid nonce format", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const res = await request(app)
      .post("/api/demo/qday-restore")
      .send({ publicKeyHex: "aa".repeat(1952), signatureHex: "bb".repeat(3309), nonce: "abc" });
    expect(res.status).toBe(400);
  });

  it("rejects settle with zero seq", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const res = await request(app)
      .post("/api/mpp/settle")
      .send({ channelId: "1", cumulativeStroops: "100", seq: 0, signatureHex: "aa".repeat(64) });
    expect(res.status).toBe(400);
  });

  it("returns 502 when relay.getState throws", async () => {
    const relay = makeMockRelay();
    (relay.getState as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("RPC down"));
    const app = createApp({ config: TEST_CONFIG, relay });
    const res = await request(app).get("/api/state");
    expect(res.status).toBe(502);
    expect(res.body.error).toContain("RPC down");
  });

  it("resumes SSE vouchers from the live on-chain channel cursor after a restart", async () => {
    const relay = makeMockRelay();
    (relay.getChannelCursor as ReturnType<typeof vi.fn>).mockResolvedValue({
      lastSeq: 10,
      settledStroops: "100000",
      depositStroops: "50000000",
    });
    const app = createApp({ config: TEST_CONFIG, relay, streamIntervalMs: 2 });
    const res = await request(app).get("/api/mpp/stream?prompt=hi&maxTokens=3");
    expect(res.status).toBe(200);
    expect(res.text).toContain('"cursorSource":"on-chain"');
    expect(res.text).toContain('"seq":11');
    expect(res.text).toContain('"seq":13');
    expect(res.text).not.toContain('"seq":1,');
    expect(res.text).toContain('"cumulativeStroops":"130000"');
    expect(res.text).toContain('"finalSeq":13');
  });

  it("meters stream USD cost with the live Reflector price instead of a constant", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay(), streamIntervalMs: 2 });
    const res = await request(app).get("/api/mpp/stream?prompt=hi&maxTokens=2");
    // 2 tokens * 10,000 stroops = 0.002 XLM * $0.50 = $0.001
    expect(res.text).toContain('"xlmPriceUsd":0.5');
    expect(res.text).toContain('"usdCost":"0.001000"');
  });

  it("reports null USD cost when no live price is available", async () => {
    const relay = makeMockRelay();
    (relay.getXlmPriceUsd as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const app = createApp({ config: TEST_CONFIG, relay, streamIntervalMs: 2 });
    const res = await request(app).get("/api/mpp/stream?prompt=hi&maxTokens=1");
    expect(res.text).toContain('"usdCost":null');
  });

  it("prices the HTTP 402 challenge from the live oracle", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const res = await request(app).post("/api/mpp/inference").send({ prompt: "x" });
    expect(res.status).toBe(402);
    // 40 tokens * 10,000 stroops = 0.04 XLM * $0.50
    expect(res.body.estimatedUsd).toBe(0.02);
    expect(res.body.xlmPriceUsd).toBe(0.5);
  });

  it("returns settle_voucher and reconcile tx hashes from settle", async () => {
    const app = createApp({ config: TEST_CONFIG, relay: makeMockRelay() });
    const res = await request(app)
      .post("/api/mpp/settle")
      .send({ channelId: "1", cumulativeStroops: "50000", seq: 5, signatureHex: "aa".repeat(64) });
    expect(res.status).toBe(200);
    expect(res.body.reconcileTxHash).toBe("ba".repeat(32));
    expect(res.body.updatedBuckets.agent_hot).toBe("100");
  });

  it("serves the built web UI with SPA fallback and keeps /api routes JSON", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "parsec-web-"));
    try {
      fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>x</title><body>Parsec UI</body>");
      fs.writeFileSync(path.join(dir, "app.js"), "console.log('ok');");
      const app = createApp({
        config: { ...TEST_CONFIG, webDistDir: dir },
        relay: makeMockRelay(),
      });
      const root = await request(app).get("/");
      expect(root.status).toBe(200);
      expect(root.text).toContain("Parsec UI");
      const deep = await request(app).get("/mission/fleet");
      expect(deep.status).toBe(200);
      expect(deep.text).toContain("Parsec UI");
      fs.writeFileSync(path.join(dir, "index.html"), '<!doctype html><head><title>Parsec UI</title><meta name="description" content="x" /></head>');
      const linked = createApp({ config: { ...TEST_CONFIG, webDistDir: dir }, relay: makeMockRelay() });
      const found = await request(linked).get("/?view=found").set("Host", "parsec.example");
      expect(found.headers["content-type"]).toMatch(/^text\/html/);
      expect(found.text).toContain("<title>Found the key of an AI agent? Hand it in.</title>");
      expect(found.text).toMatch(/og:image" content="https?:\/\/parsec\.example\/og\.png"/);
      expect((await request(linked).get("/?stop=C&view=%3Cscript%3E")).text).toContain("This card stops an owner's AI agents");
      const asset = await request(app).get("/app.js");
      expect(asset.text).toContain("console.log");
      expect((await request(app).get("/parsec-mcp.tgz")).status).toBe(404);
      expect((await request(app).get("/parsec.tgz")).status).toBe(404);
      fs.writeFileSync(path.join(dir, "parsec-mcp.tgz"), Buffer.from([0x1f, 0x8b]));
      expect((await request(app).get("/parsec-mcp.tgz")).status).toBe(200);
      const missingApi = await request(app).get("/api/does-not-exist");
      expect(missingApi.status).toBe(404);
      expect(missingApi.body.error).toBe("Unknown API route");
      const health = await request(app).get("/api/health");
      expect(health.body.status).toBe("ok");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
