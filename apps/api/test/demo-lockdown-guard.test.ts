import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { bytesToHex, generatePqKeypair, hexToBytes } from "@parsec/sdk";
import { DEMO_LOCKDOWN_COOLDOWN_MS, createApp } from "../src/app.js";
import { type ApiConfig, loadApiConfig } from "../src/config.js";
import type { ParsecRelay } from "../src/relay.js";

const FLEET = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PASSPHRASE = "Test SDF Network ; September 2015";
// Test-only server fleet guardian seed (stands in for a private PARSEC_FLEET_GUARDIAN_SEED_HEX).
const SERVER_GUARDIAN_SEED_HEX = "6b".repeat(32);
const SERVER_GUARDIAN_PK_HEX = bytesToHex(
  generatePqKeypair("ml-dsa-65", hexToBytes(SERVER_GUARDIAN_SEED_HEX)).publicKey
);
const DEMO = { useDemoGuardian: true };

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
      fleetManagerId: FLEET,
      channelId: FLEET,
      treasuryVaults: ["CTREASURY1", "CTREASURY2", "CTREASURY3"],
      xlmSacId: FLEET,
      usdcSacId: "",
      reflectorOracleId: "",
    },
    wasmHashes: { priceGuard: "", treasury: "", lockdown: "", channel: "", fleetManager: "" },
    sampleMuxedAddress: "",
    activeChannelId: "1",
    recentTxs: [],
  },
};

/** In-memory fleet: `qdayLockdown` flips `lockdownActive` and bumps the guardian nonce. */
function fleetRelay(submitDelayMs = 0) {
  const fleet = { locked: false, nonce: 7 };
  const relay = {
    getState: vi.fn(async () => ({ fleet: { lockdownActive: fleet.locked, pqNonce: String(fleet.nonce) } })),
    qdayLockdown: vi.fn(async (p: { restore?: boolean; nonce: string }) => {
      if (submitDelayMs > 0) await new Promise((r) => setTimeout(r, submitDelayMs));
      fleet.locked = !p.restore;
      fleet.nonce = Number(p.nonce) + 1;
      return {
        txHash: (p.restore ? "ad" : "ef").repeat(32),
        explorerUrl: "",
        cpuInstructions: 2_741_000,
        ed25519BaselineCpu: 820_000,
        fleetVaultsLocked: p.restore ? 0 : 3,
        lockdownActive: !p.restore,
      };
    }),
  } as unknown as ParsecRelay;
  return { relay, fleet };
}

const callerBody = (nonce: string) => ({
  publicKeyHex: SERVER_GUARDIAN_PK_HEX,
  signatureHex: "bb".repeat(3309),
  nonce,
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterEach(() => {
  vi.useRealTimers();
  delete process.env.PARSEC_DEMO_LOCKDOWN_COOLDOWN_MS;
});

describe("shared demo lockdown anti-griefing", () => {
  it("answers 409 FleetAlreadyLocked to a second demo lockdown without extending restoreAt", async () => {
    const { relay } = fleetRelay();
    const app = createApp({ config: CONFIG, relay, autoRestoreLockdownMs: 60_000, demoLockdownCooldownMs: 0 });
    const first = await request(app).post("/api/qday/lockdown").send(DEMO);
    expect(first.status).toBe(200);
    const restoreAt = first.body.autoRestoreAt as string;
    expect(typeof restoreAt).toBe("string");

    await sleep(25);
    const second = await request(app).post("/api/qday/lockdown").send(DEMO);
    expect(second.status).toBe(409);
    expect(second.body).toEqual({ error: "Fleet is already in lockdown", code: "FleetAlreadyLocked", restoreAt });
    // Nothing was signed or submitted, and the pending timer is untouched.
    expect(relay.qdayLockdown).toHaveBeenCalledTimes(1);
    const status = await request(app).get("/api/demo/qday-auto-restore");
    expect(status.body).toMatchObject({ scheduled: true, restoreAt });

    // The legacy path is guarded the same way.
    const legacy = await request(app).post("/api/demo/qday-lockdown").send(DEMO);
    expect(legacy.status).toBe(409);
    expect(legacy.body.restoreAt).toBe(restoreAt);
  });

  it("never pushes restoreAt out when a server-key lockdown repeats while a timer is pending", async () => {
    const { relay } = fleetRelay();
    const app = createApp({ config: CONFIG, relay, autoRestoreLockdownMs: 60_000, demoLockdownCooldownMs: 0 });
    const first = await request(app).post("/api/qday/lockdown").send(callerBody("7")).expect(200);
    await sleep(25);
    const again = await request(app).post("/api/qday/lockdown").send(callerBody("8")).expect(200);
    expect(again.body.autoRestoreAt).toBe(first.body.autoRestoreAt);
    expect((await request(app).get("/api/demo/qday-auto-restore")).body.restoreAt).toBe(first.body.autoRestoreAt);
  });

  it("lets only one of two concurrent demo lockdowns through", async () => {
    const { relay } = fleetRelay(40);
    const app = createApp({ config: CONFIG, relay, autoRestoreLockdownMs: 60_000, demoLockdownCooldownMs: 0 });
    const [a, b] = await Promise.all([
      request(app).post("/api/qday/lockdown").send(DEMO),
      request(app).post("/api/qday/lockdown").send(DEMO),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(relay.qdayLockdown).toHaveBeenCalledTimes(1);
  });

  it("answers 429 LockdownCooldownActive to an immediate demo re-lock after a restore", async () => {
    const { relay } = fleetRelay();
    const app = createApp({ config: CONFIG, relay, autoRestoreLockdownMs: 60_000, demoLockdownCooldownMs: 60_000 });
    await request(app).post("/api/qday/lockdown").send(DEMO).expect(200);
    const restore = await request(app).post("/api/qday/restore").send(DEMO).expect(200);
    expect(restore.body.demoLockdownCooldownSecs).toBe(60);

    const relock = await request(app).post("/api/qday/lockdown").send(DEMO);
    expect(relock.status).toBe(429);
    expect(relock.body.code).toBe("LockdownCooldownActive");
    expect(relock.body.retryAfterSecs).toBeGreaterThan(0);
    expect(relock.body.retryAfterSecs).toBeLessThanOrEqual(60);
    expect(relock.headers["retry-after"]).toBe(String(relock.body.retryAfterSecs));
    expect(relock.body.error).toMatch(/restored recently/);
    expect(relay.qdayLockdown).toHaveBeenCalledTimes(2);
  });

  it("keeps caller-signed lockdowns (self-hosted operators) outside the demo cooldown", async () => {
    const { relay } = fleetRelay();
    const app = createApp({ config: CONFIG, relay, demoLockdownCooldownMs: 60_000 });
    await request(app).post("/api/qday/lockdown").send(DEMO).expect(200);
    await request(app).post("/api/qday/restore").send(DEMO).expect(200);
    expect((await request(app).post("/api/qday/lockdown").send(DEMO)).status).toBe(429);
    const operator = await request(app).post("/api/qday/lockdown").send(callerBody("9"));
    expect(operator.status).toBe(200);
    expect(operator.body.signedBy).toBe("caller");
  });

  it("auto-restore clears the lock and starts the cooldown cleanly", async () => {
    const { relay, fleet } = fleetRelay();
    const app = createApp({ config: CONFIG, relay, autoRestoreLockdownMs: 25, demoLockdownCooldownMs: 60_000 });
    await request(app).post("/api/qday/lockdown").send(DEMO).expect(200);
    await vi.waitFor(() => expect(relay.qdayLockdown).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    expect(vi.mocked(relay.qdayLockdown).mock.calls[1]![0]).toMatchObject({ restore: true, nonce: "8" });
    await vi.waitFor(async () => {
      const status = await request(app).get("/api/demo/qday-auto-restore");
      expect(status.body).toMatchObject({
        scheduled: false,
        restoreAt: null,
        cooldownActive: true,
        demoLockdownCooldownMs: 60_000,
        lastRun: { txHash: "ad".repeat(32), error: null },
      });
      expect(typeof status.body.cooldownUntil).toBe("string");
    });
    expect(fleet.locked).toBe(false);
    const relock = await request(app).post("/api/qday/lockdown").send(DEMO);
    expect(relock.status).toBe(429);
    expect(relock.body.code).toBe("LockdownCooldownActive");
  });

  it("allows the next demo lockdown once the cooldown has elapsed, and right away when it is 0", async () => {
    const { relay } = fleetRelay();
    // Only the clock is simulated, so the result does not depend on how busy the machine is.
    vi.useFakeTimers({ toFake: ["Date"] });
    const app = createApp({ config: CONFIG, relay, demoLockdownCooldownMs: 60_000 });
    await request(app).post("/api/qday/lockdown").send(DEMO).expect(200);
    await request(app).post("/api/qday/restore").send(DEMO).expect(200);
    expect((await request(app).post("/api/qday/lockdown").send(DEMO)).status).toBe(429);
    vi.setSystemTime(Date.now() + 59_000);
    expect((await request(app).post("/api/qday/lockdown").send(DEMO)).status).toBe(429);
    vi.setSystemTime(Date.now() + 1_000);
    expect((await request(app).post("/api/qday/lockdown").send(DEMO)).status).toBe(200);

    const zero = fleetRelay();
    const noCooldown = createApp({ config: { ...CONFIG, demoLockdownCooldownMs: 0 }, relay: zero.relay });
    await request(noCooldown).post("/api/qday/lockdown").send(DEMO).expect(200);
    await request(noCooldown).post("/api/qday/restore").send(DEMO).expect(200);
    await request(noCooldown).post("/api/qday/lockdown").send(DEMO).expect(200);
  });

  it("defaults to a 30 second cooldown and reads PARSEC_DEMO_LOCKDOWN_COOLDOWN_MS", async () => {
    expect(DEMO_LOCKDOWN_COOLDOWN_MS).toBe(30_000);
    const { relay } = fleetRelay();
    const guardian = await request(createApp({ config: CONFIG, relay })).get("/api/qday/guardian");
    expect(guardian.body.demoLockdownCooldownMs).toBe(30_000);

    process.env.PARSEC_DEMO_LOCKDOWN_COOLDOWN_MS = "0";
    expect(loadApiConfig().demoLockdownCooldownMs).toBe(0);
    process.env.PARSEC_DEMO_LOCKDOWN_COOLDOWN_MS = "45000";
    expect(loadApiConfig().demoLockdownCooldownMs).toBe(45_000);
    process.env.PARSEC_DEMO_LOCKDOWN_COOLDOWN_MS = "soon";
    expect(loadApiConfig().demoLockdownCooldownMs).toBeUndefined();
  });
});
