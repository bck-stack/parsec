import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import {
  DEMO_MPP_ED25519_SEED_HEX,
  bytesToHex,
  ed25519PublicKeyFromSeed,
  generatePqKeypair,
  hexToBytes,
  signVoucherBatch,
} from "@parsec/sdk";
import { createApp } from "../src/app.js";
import type { ApiConfig } from "../src/config.js";
import type { ParsecRelay } from "../src/relay.js";

const CHANNEL = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PASSPHRASE = "Test SDF Network ; September 2015";
const DEMO_PK_HEX = bytesToHex(ed25519PublicKeyFromSeed(hexToBytes(DEMO_MPP_ED25519_SEED_HEX)));
const DEMO_GUARDIAN_PK_HEX = bytesToHex(generatePqKeypair("ml-dsa-65", hexToBytes("07".repeat(32))).publicKey);

const CONFIG: ApiConfig = {
  port: 8787,
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: PASSPHRASE,
  feePayerSecret: "",
  mppEd25519SeedHex: "",
  recoveryHtmlPath: "/nonexistent/parsec-recovery.html",
  demoPqSeedHex: "07".repeat(32),
  deployment: {
    network: "testnet",
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: PASSPHRASE,
    contracts: {
      priceGuardId: "CPRICEGUARD",
      fleetManagerId: CHANNEL,
      channelId: CHANNEL,
      treasuryVaults: ["CTREASURY1", "CTREASURY2", "CTREASURY3"],
      xlmSacId: CHANNEL,
      usdcSacId: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      reflectorOracleId: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
    },
    wasmHashes: { priceGuard: "", treasury: "", lockdown: "", channel: "", fleetManager: "" },
    sampleMuxedAddress: "",
    activeChannelId: "1",
    recentTxs: [],
  },
};

function relay(overrides: Partial<ParsecRelay> = {}, commitmentPkHex: string = DEMO_PK_HEX): ParsecRelay {
  let locked = false;
  let nonce = 4;
  return {
    getState: vi.fn(async () => ({ fleet: { lockdownActive: locked, pqNonce: String(nonce) } })),
    getChannelCursor: vi.fn(async () => ({
      lastSeq: 10,
      settledStroops: "100000",
      depositStroops: "50000000",
      commitmentPkHex,
    })),
    getXlmPriceUsd: vi.fn(async () => ({ priceUsd: 0.5, priceE7: "5000000", timestampMedian: "1" })),
    settleVoucher: vi.fn(),
    depositMuxed: vi.fn(),
    runRedteam: vi.fn(),
    simulateSpend: vi.fn(),
    qdayLockdown: vi.fn(async (p: { restore?: boolean; nonce: string }) => {
      locked = !p.restore;
      nonce = Number(p.nonce) + 1;
      return {
        txHash: (p.restore ? "ad" : "ef").repeat(32),
        explorerUrl: "",
        cpuInstructions: 2_741_000,
        ed25519BaselineCpu: 820_000,
        fleetVaultsLocked: p.restore ? 0 : 3,
        lockdownActive: !p.restore,
      };
    }),
    getRecentContractEvents: vi.fn(),
    verifyP30Auth: vi.fn(),
    ...overrides,
  } as unknown as ParsecRelay;
}

function batch(count: number, startSeq = 10, startStroops = "100000") {
  return signVoucherBatch({
    networkPassphrase: PASSPHRASE,
    contractId: CHANNEL,
    channelId: "1",
    rateStroopsPerToken: 10_000n,
    startSeq,
    startStroops,
    count,
    ed25519Seed32: hexToBytes(DEMO_MPP_ED25519_SEED_HEX),
  });
}

function sse(text: string) {
  return text
    .split("\n\n")
    .filter((b) => b.trim())
    .map((b) => {
      const event = b.match(/^event: (.+)$/m)?.[1] ?? "message";
      const data = JSON.parse(b.match(/^data: (.+)$/m)?.[1] ?? "{}") as Record<string, unknown>;
      return { event, data };
    });
}

describe("client-signed MPP stream (POST /api/mpp/stream)", () => {
  it("publishes the session cursor and the on-chain verifier key", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const res = await request(app).get("/api/mpp/session");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      voucherSigner: "client",
      channelContract: CHANNEL,
      channelId: "1",
      startSeq: 10,
      startStroops: "100000",
      rateStroopsPerToken: "10000",
      commitmentPkHex: DEMO_PK_HEX,
      demoSignerMatchesChannel: true,
      xlmPriceUsd: 0.5,
    });
  });

  it("releases one token per verified client voucher and returns the last one for settlement", async () => {
    const app = createApp({ config: CONFIG, relay: relay(), streamIntervalMs: 1 });
    const vouchers = batch(5);
    const res = await request(app)
      .post("/api/mpp/stream")
      .send({ prompt: "hi", channelId: "1", startSeq: 10, startStroops: "100000", vouchers });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    const events = sse(res.text);
    expect(events[0]).toMatchObject({ event: "session", data: { voucherSigner: "client", verifier: "server" } });
    const ticks = events.filter((e) => e.event === "message");
    expect(ticks.map((t) => t.data.seq)).toEqual([11, 12, 13, 14, 15]);
    expect(ticks.every((t) => t.data.verified === true)).toBe(true);
    const done = events.find((e) => e.event === "done")!.data;
    expect(done).toMatchObject({ voucherSigner: "client", verifiedVouchers: 5, finalSeq: 15, cumulativeStroops: "150000" });
    expect(done.voucherSigHex).toBe(vouchers[4]!.signatureHex);
    expect(events.some((e) => e.event === "rejected")).toBe(false);
  });

  it("refuses to replay an accepted voucher batch", async () => {
    const app = createApp({ config: CONFIG, relay: relay(), streamIntervalMs: 1 });
    const body = { channelId: "1", startSeq: 10, startStroops: "100000", vouchers: batch(3) };
    expect((await request(app).post("/api/mpp/stream").send(body)).status).toBe(200);
    const replay = await request(app).post("/api/mpp/stream").send(body);
    expect(replay.status).toBe(409);
    expect(replay.body).toMatchObject({ startSeq: 13, startStroops: "130000" });
  });

  it("stops at the first voucher that fails verification and never releases its token", async () => {
    const app = createApp({ config: CONFIG, relay: relay(), streamIntervalMs: 1 });
    const vouchers = batch(4);
    vouchers[2] = { ...vouchers[2]!, signatureHex: "00".repeat(64) };
    const res = await request(app)
      .post("/api/mpp/stream")
      .send({ channelId: "1", startSeq: 10, startStroops: "100000", vouchers });
    const events = sse(res.text);
    expect(events.filter((e) => e.event === "message")).toHaveLength(2);
    expect(events.find((e) => e.event === "rejected")!.data).toMatchObject({ index: 2, seq: 13, reason: "signature" });
    expect(events.find((e) => e.event === "done")!.data).toMatchObject({ finalSeq: 12, cumulativeStroops: "120000" });
  });

  it("rejects vouchers that are not signed by the channel's on-chain key", async () => {
    const otherKey = bytesToHex(ed25519PublicKeyFromSeed(new Uint8Array(32).fill(0x44)));
    const app = createApp({ config: CONFIG, relay: relay({}, otherKey), streamIntervalMs: 1 });
    const session = await request(app).get("/api/mpp/session");
    expect(session.body.demoSignerMatchesChannel).toBe(false);
    const res = await request(app)
      .post("/api/mpp/stream")
      .send({ channelId: "1", startSeq: 10, startStroops: "100000", vouchers: batch(2) });
    const events = sse(res.text);
    expect(events.filter((e) => e.event === "message")).toHaveLength(0);
    expect(events.find((e) => e.event === "rejected")!.data).toMatchObject({ index: 0, reason: "signature" });
  });

  it("validates the payload and the active channel", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const bad = await request(app).post("/api/mpp/stream").send({ channelId: "1", startSeq: 10, startStroops: "1", vouchers: [] });
    expect(bad.status).toBe(400);
    const wrong = await request(app)
      .post("/api/mpp/stream")
      .send({ channelId: "2", startSeq: 10, startStroops: "100000", vouchers: batch(1) });
    expect(wrong.status).toBe(400);
  });
});

describe("Q-Day demo auto-restore safeguard", () => {
  const lockBody = (publicKeyHex: string) => ({ publicKeyHex, signatureHex: "bb".repeat(3309), nonce: "4" });

  it("restores a demo-seed lockdown automatically with a guardian-signed restore", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r, autoRestoreLockdownMs: 25 });
    const lock = await request(app).post("/api/demo/qday-lockdown").send(lockBody(DEMO_GUARDIAN_PK_HEX));
    expect(lock.status).toBe(200);
    expect(typeof lock.body.autoRestoreAt).toBe("string");
    const pending = await request(app).get("/api/demo/qday-auto-restore");
    expect(pending.body).toMatchObject({ enabled: true, delayMs: 25, scheduled: true });

    await vi.waitFor(() => expect(r.qdayLockdown).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    const restoreCall = vi.mocked(r.qdayLockdown).mock.calls[1]![0];
    expect(restoreCall).toMatchObject({ restore: true, nonce: "5", publicKeyHex: DEMO_GUARDIAN_PK_HEX });
    expect(restoreCall.signatureHex).toHaveLength(3309 * 2);
    await vi.waitFor(async () => {
      const done = await request(app).get("/api/demo/qday-auto-restore");
      expect(done.body).toMatchObject({ scheduled: false, lastRun: { txHash: "ad".repeat(32), error: null } });
    });
  });

  it("cancels the timer when the fleet is restored manually", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r, autoRestoreLockdownMs: 40 });
    await request(app).post("/api/demo/qday-lockdown").send(lockBody(DEMO_GUARDIAN_PK_HEX)).expect(200);
    await request(app).post("/api/demo/qday-restore").send({ ...lockBody(DEMO_GUARDIAN_PK_HEX), nonce: "5" }).expect(200);
    expect((await request(app).get("/api/demo/qday-auto-restore")).body.scheduled).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(r.qdayLockdown).toHaveBeenCalledTimes(2);
  });

  it("never schedules for a non-demo guardian key or when disabled", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r, autoRestoreLockdownMs: 25 });
    const lock = await request(app).post("/api/demo/qday-lockdown").send(lockBody("aa".repeat(1952)));
    expect(lock.body.autoRestoreAt).toBeNull();
    const disabled = createApp({ config: CONFIG, relay: relay() });
    const lock2 = await request(disabled).post("/api/demo/qday-lockdown").send(lockBody(DEMO_GUARDIAN_PK_HEX));
    expect(lock2.body.autoRestoreAt).toBeNull();
    expect((await request(disabled).get("/api/demo/qday-auto-restore")).body.enabled).toBe(false);
  });
});
