import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import {
  bytesToHex,
  ed25519PublicKeyFromSeed,
  formatVoucherAuthorization,
  generateEphemeralEd25519Seed,
  generatePqKeypair,
  hexToBytes,
  prepareVoucherMessage,
  signVoucherBatch,
  verifyPqAction,
  verifyVoucher,
  buildPqActionMessage,
} from "@parsec/sdk";
import { hash as sha256 } from "@stellar/stellar-sdk";
import { createApp } from "../src/app.js";
import type { ApiConfig } from "../src/config.js";
import type { ParsecRelay } from "../src/relay.js";

const CHANNEL = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PASSPHRASE = "Test SDF Network ; September 2015";
// Test-only channel signer seed (stands in for a private PARSEC_MPP_ED25519_SEED_HEX).
const TEST_CHANNEL_SEED_HEX = "7e".repeat(32);
const DEMO_PK_HEX = bytesToHex(ed25519PublicKeyFromSeed(hexToBytes(TEST_CHANNEL_SEED_HEX)));
// Test-only server fleet guardian seed (stands in for a private PARSEC_FLEET_GUARDIAN_SEED_HEX).
const SERVER_GUARDIAN_SEED_HEX = "5a".repeat(32);
const SERVER_GUARDIAN = generatePqKeypair("ml-dsa-65", hexToBytes(SERVER_GUARDIAN_SEED_HEX));
const DEMO_GUARDIAN_PK_HEX = bytesToHex(SERVER_GUARDIAN.publicKey);

const CONFIG: ApiConfig = {
  port: 8787,
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: PASSPHRASE,
  feePayerSecret: "",
  mppEd25519SeedHex: "",
  recoveryHtmlPath: "/nonexistent/parsec-recovery.html",
  fleetGuardianSeedHex: SERVER_GUARDIAN_SEED_HEX,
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
    ed25519Seed32: hexToBytes(TEST_CHANNEL_SEED_HEX),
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
      sessionRegistrationPath: "/api/mpp/session",
      serverCountersign: false,
      xlmPriceUsd: 0.5,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/demoSigner/);
  });

  it("registers an ephemeral session key and verifies session-signed vouchers against it", async () => {
    const app = createApp({ config: CONFIG, relay: relay(), streamIntervalMs: 1 });
    const seed = generateEphemeralEd25519Seed();
    const reg = await request(app)
      .post("/api/mpp/session")
      .send({ sessionPkHex: bytesToHex(ed25519PublicKeyFromSeed(seed)) });
    expect(reg.status).toBe(201);
    expect(reg.body.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    const vouchers = signVoucherBatch({
      networkPassphrase: PASSPHRASE,
      contractId: CHANNEL,
      channelId: "1",
      rateStroopsPerToken: 10_000n,
      startSeq: 10,
      startStroops: "100000",
      count: 3,
      ed25519Seed32: seed,
    });
    const res = await request(app)
      .post("/api/mpp/stream")
      .send({ channelId: "1", startSeq: 10, startStroops: "100000", sessionId: reg.body.sessionId, vouchers });
    const events = sse(res.text);
    expect(events.filter((e) => e.event === "message")).toHaveLength(3);
    expect(events.some((e) => e.event === "rejected")).toBe(false);

    // Channel-key vouchers do not verify against someone else's session key.
    const other = await request(app)
      .post("/api/mpp/session")
      .send({ sessionPkHex: bytesToHex(ed25519PublicKeyFromSeed(generateEphemeralEd25519Seed())) });
    const wrong = await request(app)
      .post("/api/mpp/stream")
      .send({ channelId: "1", startSeq: 13, startStroops: "130000", sessionId: other.body.sessionId, vouchers: batch(1, 13, "130000") });
    expect(sse(wrong.text).find((e) => e.event === "rejected")!.data).toMatchObject({ reason: "signature" });

    const bad = await request(app).post("/api/mpp/session").send({ sessionPkHex: "zz" });
    expect(bad.status).toBe(400);
    const unknown = await request(app)
      .post("/api/mpp/stream")
      .send({ channelId: "1", startSeq: 14, startStroops: "140000", sessionId: "00000000-0000-4000-8000-000000000000", vouchers: batch(1, 14, "140000") });
    expect(unknown.status).toBe(404);
  });

  it("settles a session voucher only as the last verified one, countersigned by the channel key", async () => {
    const settleVoucher = vi.fn(async (p: { signatureHex: string }) => ({ txHash: "ab".repeat(32), subAccountW: "M", deltaStroops: "20000", settledStroops: "120000", sig: p.signatureHex }));
    const config = { ...CONFIG, mppEd25519SeedHex: TEST_CHANNEL_SEED_HEX };
    const app = createApp({ config, relay: relay({ settleVoucher } as unknown as Partial<ParsecRelay>), streamIntervalMs: 1 });
    const seed = generateEphemeralEd25519Seed();
    const reg = await request(app).post("/api/mpp/session").send({ sessionPkHex: bytesToHex(ed25519PublicKeyFromSeed(seed)) });
    expect(reg.body.serverCountersign).toBe(true);
    const vouchers = signVoucherBatch({
      networkPassphrase: PASSPHRASE,
      contractId: CHANNEL,
      channelId: "1",
      rateStroopsPerToken: 10_000n,
      startSeq: 10,
      startStroops: "100000",
      count: 2,
      ed25519Seed32: seed,
    });
    await request(app)
      .post("/api/mpp/stream")
      .send({ channelId: "1", startSeq: 10, startStroops: "100000", sessionId: reg.body.sessionId, vouchers })
      .expect(200);
    const first = vouchers[0]!;
    const notLast = await request(app)
      .post("/api/mpp/settle")
      .send({ channelId: "1", cumulativeStroops: first.cumulativeStroops, seq: first.seq, signatureHex: first.signatureHex, sessionId: reg.body.sessionId });
    expect(notLast.status).toBe(409);
    const last = vouchers[1]!;
    const ok = await request(app)
      .post("/api/mpp/settle")
      .send({ channelId: "1", cumulativeStroops: last.cumulativeStroops, seq: last.seq, signatureHex: last.signatureHex, sessionId: reg.body.sessionId });
    expect(ok.status).toBe(200);
    expect(ok.body.countersignedBy).toMatch(/server channel key/);
    const submitted = vi.mocked(settleVoucher).mock.calls[0]![0] as { signatureHex: string };
    expect(submitted.signatureHex).not.toBe(last.signatureHex);
    const msg = prepareVoucherMessage({ networkPassphrase: PASSPHRASE, contractId: CHANNEL, channelId: 1n, cumulativeAmount: 120000n, seq: 12 });
    expect(verifyVoucher(hexToBytes(DEMO_PK_HEX), msg, hexToBytes(submitted.signatureHex))).toBe(true);

    // Without the server channel key a session voucher cannot be settled.
    const noKey = createApp({ config: CONFIG, relay: relay(), streamIntervalMs: 1 });
    const reg2 = await request(noKey).post("/api/mpp/session").send({ sessionPkHex: bytesToHex(ed25519PublicKeyFromSeed(seed)) });
    await request(noKey)
      .post("/api/mpp/stream")
      .send({ channelId: "1", startSeq: 10, startStroops: "100000", sessionId: reg2.body.sessionId, vouchers })
      .expect(200);
    const refused = await request(noKey)
      .post("/api/mpp/settle")
      .send({ channelId: "1", cumulativeStroops: last.cumulativeStroops, seq: last.seq, signatureHex: last.signatureHex, sessionId: reg2.body.sessionId });
    expect(refused.status).toBe(503);
    expect(refused.body.error).toContain("no key of this server matches");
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

  it("does not let made-up vouchers move the cursor of the next visitor", async () => {
    const app = createApp({ config: CONFIG, relay: relay(), streamIntervalMs: 1 });
    const send = (vouchers: ReturnType<typeof batch>) => request(app).post("/api/mpp/stream").send({ channelId: "1", startSeq: 10, startStroops: "100000", vouchers });
    const madeUp = batch(100).map((v) => ({ ...v, signatureHex: "00".repeat(64) }));
    expect(sse((await send(madeUp)).text).find((e) => e.event === "rejected")!.data).toMatchObject({ index: 0, reason: "signature" });
    expect((await request(app).get("/api/mpp/session")).body.startSeq).toBe(10);
    // Two real ones and a bad one: only the two are taken.
    const three = batch(3);
    three[2] = { ...three[2]!, signatureHex: "00".repeat(64) };
    await send(three);
    expect((await request(app).get("/api/mpp/session")).body).toMatchObject({ startSeq: 12, startStroops: "120000" });
  });

  it("gives a range to one of two visitors who ask at the same time", async () => {
    const app = createApp({ config: CONFIG, relay: relay(), streamIntervalMs: 1 });
    const body = { channelId: "1", startSeq: 10, startStroops: "100000", vouchers: batch(3) };
    const answers = await Promise.all([1, 2, 3].map(() => request(app).post("/api/mpp/stream").send(body)));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409, 409]);
  });

  it("collects the vouchers of a visitor who left before they use up the deposit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const settleVoucher = vi.fn(async () => ({ txHash: "ab".repeat(32) }));
      const config = { ...CONFIG, mppEd25519SeedHex: TEST_CHANNEL_SEED_HEX };
      const app = createApp({ config, relay: relay({ settleVoucher } as unknown as Partial<ParsecRelay>), streamIntervalMs: 0 });
      const seed = generateEphemeralEd25519Seed();
      const key = bytesToHex(ed25519PublicKeyFromSeed(seed));
      const stream = async (startSeq: number, startStroops: string, count: number) => {
        const { body } = await request(app).post("/api/mpp/session").send({ sessionPkHex: key });
        const vouchers = signVoucherBatch({ networkPassphrase: PASSPHRASE, contractId: CHANNEL, channelId: "1", rateStroopsPerToken: 10_000n, startSeq, startStroops, count, ed25519Seed32: seed });
        return request(app).post("/api/mpp/stream").send({ channelId: "1", startSeq, startStroops, sessionId: body.sessionId, vouchers });
      };
      await stream(10, "100000", 2);
      expect(settleVoucher).not.toHaveBeenCalled();
      vi.setSystemTime(Date.now() + 61_000);
      // A client may start higher than the cursor; the open amount is then above 1 XLM.
      await stream(12, "11000000", 1);
      await vi.waitFor(() => expect(settleVoucher).toHaveBeenCalledOnce());
      expect(vi.mocked(settleVoucher).mock.calls[0]).toMatchObject([{ seq: 12, cumulativeStroops: "120000" }]);
      // The deposit is 5 XLM and one refill adds 5 more. Nothing above that is ever streamed.
      expect((await stream(13, "100000000", 1)).status).toBe(409);
      // Half an hour without a voucher: what nobody settled is given up.
      vi.setSystemTime(Date.now() + 31 * 60_000);
      expect((await request(app).get("/api/mpp/session")).body.startSeq).toBe(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects vouchers that are not signed by the channel's on-chain key", async () => {
    const otherKey = bytesToHex(ed25519PublicKeyFromSeed(new Uint8Array(32).fill(0x44)));
    const app = createApp({ config: CONFIG, relay: relay({}, otherKey), streamIntervalMs: 1 });
    const session = await request(app).get("/api/mpp/session");
    expect(session.body.commitmentPkHex).toBe(otherKey);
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

describe("HTTP 402 voucher gate (POST /api/mpp/inference)", () => {
  const voucherAuth = (v: { seq: number; cumulativeStroops: string; signatureHex: string }, channelId = "1") =>
    formatVoucherAuthorization({ channelId, cumulativeStroops: v.cumulativeStroops, seq: v.seq, sigHex: v.signatureHex });

  it("answers 402 with a Stellar-MPP challenge when the voucher is missing", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const res = await request(app).post("/api/mpp/inference").send({ prompt: "hi" });
    expect(res.status).toBe(402);
    expect(res.headers["www-authenticate"]).toMatch(/^Stellar-MPP /);
    expect(res.body).toMatchObject({ reason: "missing", mode: "Metered Token Stream (HTTP 402 Pay-Per-Token)" });
  });

  it("no longer accepts any header that merely contains the word stellar", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    for (const header of ["stellar", 'Payment method="stellar", voucher="abc"', "Stellar-Voucher {}"]) {
      const res = await request(app).post("/api/mpp/inference").set("Authorization", header).send({});
      expect(res.status).toBe(402);
      expect(res.body.reason).toBe("format");
      expect(res.body.ok).toBeUndefined();
    }
  });

  it("rejects a forged Ed25519 signature with 401", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const [genuine] = batch(1);
    const forged = signVoucherBatch({
      networkPassphrase: PASSPHRASE,
      contractId: CHANNEL,
      channelId: "1",
      rateStroopsPerToken: 10_000n,
      startSeq: 10,
      startStroops: "100000",
      count: 1,
      ed25519Seed32: new Uint8Array(32).fill(0x44),
    })[0]!;
    const res = await request(app).post("/api/mpp/inference").set("Authorization", voucherAuth(forged)).send({});
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toMatch(/^Stellar-MPP /);
    expect(res.body.reason).toBe("signature");
    // A genuine signature over a different amount is also a forgery.
    const tampered = { ...genuine!, cumulativeStroops: "999999" };
    expect((await request(app).post("/api/mpp/inference").set("Authorization", voucherAuth(tampered)).send({})).status).toBe(401);
  });

  it("returns 200 with exactly the tokens a valid voucher pays for, then refuses its replay", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const vouchers = batch(3);
    const last = vouchers[2]!; // seq 13, 130000 stroops: 3 tokens after the on-chain cursor
    const res = await request(app).post("/api/mpp/inference").set("Authorization", voucherAuth(last)).send({ prompt: "hi" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      mode: "Metered Token Stream (HTTP 402 Pay-Per-Token)",
      tokensPaid: 3,
      paidStroops: "30000",
      voucher: { seq: 13, cumulativeStroops: "130000", verified: true },
      commitmentPkHex: DEMO_PK_HEX,
    });
    expect(res.body.tokens).toHaveLength(3);
    const replay = await request(app).post("/api/mpp/inference").set("Authorization", voucherAuth(last)).send({});
    expect(replay.status).toBe(402);
    expect(replay.body).toMatchObject({ reason: "stale", startSeq: 13, startStroops: "130000" });
  });

  it("sells text a hosted model wrote, charges only for the words it sent and labels the fallback", async () => {
    const says = (content: string) => ({ complete: vi.fn(async () => ({ model: "test/model", content, toolCalls: [] })) });
    const vouchers = batch(8);
    const stream = (hostedModel: ReturnType<typeof says>, sent = vouchers) =>
      request(createApp({ config: CONFIG, relay: relay(), streamIntervalMs: 1, hostedModel }))
        .post("/api/mpp/stream")
        .send({ prompt: "hi", channelId: "1", startSeq: 10, startStroops: "100000", vouchers: sent })
        .then((r) => sse(r.text));
    const short = await stream(says("Limits live on the chain."));
    expect(short.filter((e) => e.event === "message")).toHaveLength(5);
    expect(short.at(-1)).toMatchObject({ event: "done", data: { model: "test/model", source: "hosted language model", cumulativeStroops: "150000", totalTokens: 5 } });
    const unpaid = says("Limits live on the chain.");
    await stream(unpaid, [{ ...vouchers[0]!, signatureHex: "00".repeat(64) }]);
    expect(unpaid.complete).not.toHaveBeenCalled();

    const buy = (hostedModel: ReturnType<typeof says>) =>
      request(createApp({ config: CONFIG, relay: relay(), hostedModel })).post("/api/mpp/inference").set("Authorization", voucherAuth(vouchers[7]!)).send({ prompt: "hi" });
    expect((await buy(says("a b c d e f g h i j"))).body).toMatchObject({ model: "test/model", text: "a b c d e f g h", tokensPaid: 8 });
    const tooShort = (await buy(says("Limits live on the chain."))).body;
    expect(tooShort).toMatchObject({ model: null, source: "fixed text (the hosted model was unavailable)" });
    expect(tooShort.tokens).toHaveLength(8);
  });

  it("accepts the X-MPP-Voucher header and rejects the wrong channel or an over-deposit amount", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const [v] = batch(1);
    const wrong = await request(app).post("/api/mpp/inference").set("Authorization", voucherAuth(v!, "2")).send({});
    expect(wrong.body.reason).toBe("channel");
    const ok = await request(app)
      .post("/api/mpp/inference")
      .set("X-MPP-Voucher", voucherAuth(v!).replace(/^Stellar-Voucher /, ""))
      .send({});
    expect(ok.status).toBe(200);
    expect(ok.body.tokensPaid).toBe(1);
    const big = signVoucherBatch({
      networkPassphrase: PASSPHRASE,
      contractId: CHANNEL,
      channelId: "1",
      rateStroopsPerToken: 60_000_000n,
      startSeq: 11,
      startStroops: "110000",
      count: 1,
      ed25519Seed32: hexToBytes(TEST_CHANNEL_SEED_HEX),
    })[0]!;
    const over = await request(app).post("/api/mpp/inference").set("Authorization", voucherAuth(big)).send({});
    expect(over.status).toBe(402);
    expect(over.body.reason).toBe("deposit");
  });
});

describe("server-held demo guardian (useDemoGuardian)", () => {
  it("signs fleet_lock / fleet_rest with the server key so the browser never holds it", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r });
    const lock = await request(app).post("/api/qday/lockdown").send({ useDemoGuardian: true });
    expect(lock.status).toBe(200);
    expect(lock.body).toMatchObject({ signedBy: "server-guardian", fleetVaultsLocked: 3 });
    const call = vi.mocked(r.qdayLockdown).mock.calls[0]![0];
    expect(call).toMatchObject({ restore: false, nonce: "4", publicKeyHex: DEMO_GUARDIAN_PK_HEX });
    const msg = buildPqActionMessage({
      networkPassphrase: PASSPHRASE,
      contractId: CHANNEL,
      actionTag: "fleet_lock",
      nonce: 4n,
      payloadHash: new Uint8Array(sha256(Buffer.from("FLEET_LOCKDOWN", "utf8"))),
    });
    expect(verifyPqAction(hexToBytes(call.signatureHex), SERVER_GUARDIAN.publicKey, "ml-dsa-65", msg)).toBe(true);

    const restore = await request(app).post("/api/qday/restore").send({ useDemoGuardian: true });
    expect(restore.status).toBe(200);
    expect(vi.mocked(r.qdayLockdown).mock.calls[1]![0]).toMatchObject({ restore: true, nonce: "5" });
  });

  it("reports 503 for useDemoGuardian when PARSEC_FLEET_GUARDIAN_SEED_HEX is not configured", async () => {
    const app = createApp({ config: { ...CONFIG, fleetGuardianSeedHex: undefined }, relay: relay() });
    const res = await request(app).post("/api/qday/lockdown").send({ useDemoGuardian: true });
    expect(res.status).toBe(503);
    expect(res.body.error).toContain("PARSEC_FLEET_GUARDIAN_SEED_HEX");
    const status = await request(app).get("/api/qday/guardian");
    expect(status.body).toMatchObject({ serverGuardianConfigured: false, pkHashHex: null });
  });

  it("publishes only the commitment and the narrow scope, never the key", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const res = await request(app).get("/api/qday/guardian");
    expect(res.body).toMatchObject({
      serverGuardianConfigured: true,
      paramSet: 65,
      pkHashHex: SERVER_GUARDIAN.pkHashHex,
      scope: ["activate_fleet_lockdown", "restore_fleet_normal"],
      neverSigns: ["pq_rotate_guardian", "pq_withdraw", "propose_fleet_upgrade", "propose_lockdown_code", "pq_set_alarm"],
    });
    expect(JSON.stringify(res.body)).not.toContain(SERVER_GUARDIAN_SEED_HEX);
  });

  it("reports key separation: server-held fleet guardian, offline vault guardian", async () => {
    const vaultPk = "c7".repeat(32);
    const app = createApp({
      config: {
        ...CONFIG,
        vaultGuardianSeedHex: undefined,
        deployment: {
          ...CONFIG.deployment,
          fleetGuardianPkHashHex: SERVER_GUARDIAN.pkHashHex,
          vaultGuardianPkHashHex: vaultPk,
          guardianPkHashHex: vaultPk,
        },
      },
      relay: relay(),
    });
    const res = await request(app).get("/api/qday/guardian");
    expect(res.body).toMatchObject({
      keySeparation: true,
      fleetGuardianPkHashHex: SERVER_GUARDIAN.pkHashHex,
      vaultGuardianPkHashHex: vaultPk,
      vaultGuardianOnServer: false,
    });
  });

  it("reports no key separation for a legacy single-key deployment", async () => {
    const app = createApp({
      config: {
        ...CONFIG,
        deployment: { ...CONFIG.deployment, guardianPkHashHex: SERVER_GUARDIAN.pkHashHex },
      },
      relay: relay(),
    });
    const res = await request(app).get("/api/qday/guardian");
    expect(res.body).toMatchObject({
      keySeparation: false,
      fleetGuardianPkHashHex: SERVER_GUARDIAN.pkHashHex,
      vaultGuardianPkHashHex: SERVER_GUARDIAN.pkHashHex,
    });
  });
});

describe("Q-Day demo auto-restore safeguard", () => {
  const lockBody = (publicKeyHex: string) => ({ publicKeyHex, signatureHex: "bb".repeat(3309), nonce: "4" });

  // Deterministic timers: only setTimeout / clearTimeout are faked, so supertest's sockets and
  // the HTTP server keep using the real event loop while the auto-restore delay is virtual.
  afterEach(() => {
    vi.useRealTimers();
  });

  it("restores a server-guardian lockdown automatically with a guardian-signed restore", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r, autoRestoreLockdownMs: 25 });
    const lock = await request(app).post("/api/demo/qday-lockdown").send(lockBody(DEMO_GUARDIAN_PK_HEX));
    expect(lock.status).toBe(200);
    expect(typeof lock.body.autoRestoreAt).toBe("string");
    const pending = await request(app).get("/api/demo/qday-auto-restore");
    expect(pending.body).toMatchObject({ enabled: true, delayMs: 25, scheduled: true });

    // Nothing happens before the delay elapses...
    await vi.advanceTimersByTimeAsync(24);
    expect(r.qdayLockdown).toHaveBeenCalledTimes(1);
    // ...and exactly one guardian-signed restore once it does.
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(r.qdayLockdown).toHaveBeenCalledTimes(2));
    const restoreCall = vi.mocked(r.qdayLockdown).mock.calls[1]![0];
    expect(restoreCall).toMatchObject({ restore: true, nonce: "5", publicKeyHex: DEMO_GUARDIAN_PK_HEX });
    expect(restoreCall.signatureHex).toHaveLength(3309 * 2);
    await vi.waitFor(async () => {
      const done = await request(app).get("/api/demo/qday-auto-restore");
      expect(done.body).toMatchObject({ scheduled: false, lastRun: { txHash: "ad".repeat(32), error: null } });
    });
  });

  it("cancels the timer when the fleet is restored manually", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r, autoRestoreLockdownMs: 40 });
    await request(app).post("/api/demo/qday-lockdown").send(lockBody(DEMO_GUARDIAN_PK_HEX)).expect(200);
    await request(app).post("/api/demo/qday-restore").send({ ...lockBody(DEMO_GUARDIAN_PK_HEX), nonce: "5" }).expect(200);
    expect((await request(app).get("/api/demo/qday-auto-restore")).body.scheduled).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.qdayLockdown).toHaveBeenCalledTimes(2);
  });

  it("starts the fleet again when an earlier process stopped before it could", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const r = relay();
    // The first process locks the fleet and is gone before its timer runs out.
    await request(createApp({ config: CONFIG, relay: r })).post("/api/demo/qday-lockdown").send(lockBody(DEMO_GUARDIAN_PK_HEX)).expect(200);
    const next = createApp({ config: CONFIG, relay: r, autoRestoreLockdownMs: 25, resumeAutoRestore: true });
    await vi.waitFor(async () => expect((await request(next).get("/api/demo/qday-auto-restore")).body.scheduled).toBe(true));
    await vi.advanceTimersByTimeAsync(25);
    await vi.waitFor(() => expect(r.qdayLockdown).toHaveBeenCalledTimes(2));
    expect(vi.mocked(r.qdayLockdown).mock.calls[1]![0]).toMatchObject({ restore: true, nonce: "5" });
  });

  it("tries again when a restore fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r, autoRestoreLockdownMs: 25 });
    await request(app).post("/api/demo/qday-lockdown").send(lockBody(DEMO_GUARDIAN_PK_HEX)).expect(200);
    vi.mocked(r.qdayLockdown).mockRejectedValueOnce(new Error("the node did not answer"));
    // `waitFor` moves the virtual clock on, past the second try.
    await vi.waitFor(async () => {
      const { body } = await request(app).get("/api/demo/qday-auto-restore");
      expect(body).toMatchObject({ scheduled: false, lastRun: { error: null } });
    });
    expect(r.qdayLockdown).toHaveBeenCalledTimes(3);
    expect(quiet).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("the node did not answer"));
    quiet.mockRestore();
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

describe("MPP inference concurrency and rate limits", () => {
  it("accepts a voucher at most once when two POST /api/mpp/inference calls race", async () => {
    let seen = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slowRelay = relay({
      getChannelCursor: vi.fn(async () => {
        seen += 1;
        if (seen === 2) release();
        await gate;
        return { lastSeq: 10, settledStroops: "100000", depositStroops: "50000000", commitmentPkHex: DEMO_PK_HEX };
      }),
    });
    const app = createApp({ config: CONFIG, relay: slowRelay });
    const [v] = batch(1, 10, "100000");
    const auth = formatVoucherAuthorization({ channelId: "1", cumulativeStroops: v!.cumulativeStroops, seq: v!.seq, sigHex: v!.signatureHex });

    const [a, b] = await Promise.all([
      request(app).post("/api/mpp/inference").set("Authorization", auth).send({ prompt: "one" }),
      request(app).post("/api/mpp/inference").set("Authorization", auth).send({ prompt: "two" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 402]);
  });

  it("rate limits POST /api/mpp/inference and GET /api/mpp/stream", async () => {
    const app = createApp({ config: CONFIG, relay: relay(), rateLimitMax: 2, rateLimitWindowMs: 60_000, streamIntervalMs: 1 });
    await request(app).post("/api/mpp/inference").send({}).expect(402);
    await request(app).post("/api/mpp/inference").send({}).expect(402);
    await request(app).post("/api/mpp/inference").send({}).expect(429);

    const app2 = createApp({ config: CONFIG, relay: relay(), rateLimitMax: 1, rateLimitWindowMs: 60_000, streamIntervalMs: 1 });
    await request(app2).get("/api/mpp/stream?maxTokens=1").expect(200);
    await request(app2).get("/api/mpp/stream?maxTokens=1").expect(429);
  });
});
