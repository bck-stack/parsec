import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import type { ApiConfig } from "../src/config.js";
import { SorobanDataBuilder } from "@stellar/stellar-sdk";
import { type FleetPayment, FleetRunner, fleetAgentKeys, registerFleetRunRoutes } from "../src/fleet-run.js";
import { alsoReadCode } from "../src/submit.js";
import type { ParsecRelay } from "../src/relay.js";

const AGENTS = ["A", "B", "C"].map((n) => ({ vaultId: `C${n}`, agent: `G${n}` }));
const sleep = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const paid = (i: number, n: number): FleetPayment => ({ status: "paid", txHash: `${i}-${n}`, ledger: 100 + n });

describe("fleet run", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lets a payment read the freeze image, so a freeze that overtakes it answers #100 and not a footprint error", () => {
    const data = alsoReadCode(new SorobanDataBuilder().setResourceFee(1_000), "ab".repeat(32));
    expect(data.getReadOnly().map((k) => k.toXDR("hex"))).toEqual([`00000007${"ab".repeat(32)}`]);
    expect(BigInt(data.build().resourceFee)).toBe(21_000n);
  });

  it("keeps every agent paying until the vaults refuse, and starts again once they allow it", async () => {
    vi.useFakeTimers();
    let frozen = false;
    let n = 0;
    const pay = async (i: number): Promise<FleetPayment> => {
      await sleep(2);
      return frozen ? { status: "refused", code: 100, name: "FleetEmergencyLockdown", ledger: 200, ...(n++ === 0 ? { txHash: "failed" } : {}) } : paid(i, n);
    };
    const runner = new FleetRunner(AGENTS, pay, { runMs: 160, retryMs: 5 });
    const run = runner.start();
    expect(runner.start()).toBe(run);
    await vi.advanceTimersByTimeAsync(40);
    expect(run.agents.every((a) => a.paid > 0 && a.refusal === null)).toBe(true);

    frozen = true;
    await vi.advanceTimersByTimeAsync(20);
    const atFreeze = run.payments;
    await vi.advanceTimersByTimeAsync(30);
    expect(run.payments).toBe(atFreeze);
    expect(run.agents.map((a) => a.refusal?.code)).toEqual([100, 100, 100]);
    // The one payment that was already on its way keeps its transaction.
    expect(run.agents.filter((a) => a.refusal?.txHash === "failed")).toHaveLength(1);

    // The web app draws the run from these: payments first, then refusals.
    const marks = run.agents[0]!.marks;
    expect(marks.filter((m) => m.paid)).toHaveLength(run.agents[0]!.paid);
    expect(marks.at(-1)).toMatchObject({ ledger: 200, paid: false });
    expect(run.agents.flatMap((a) => a.marks).filter((m) => !m.paid && m.txHash)).toHaveLength(1);

    frozen = false;
    await vi.advanceTimersByTimeAsync(30);
    expect(run.payments).toBeGreaterThan(atFreeze);
    expect(run.agents.every((a) => a.refusal === null)).toBe(true);
    await vi.advanceTimersByTimeAsync(80);
    expect(run.running).toBe(false);
  });

  it("goes on after an error of one agent", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const runner = new FleetRunner(AGENTS, async (i) => {
      await sleep(1);
      if (i === 1) throw new Error("busy");
      return paid(i, 0);
    }, { runMs: 25, retryMs: 5 });
    const run = runner.start();
    await vi.advanceTimersByTimeAsync(60);
    expect(run.agents[0]!.paid).toBeGreaterThan(0);
    expect(run.agents[1]!.paid).toBe(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  const app = (over: Partial<ApiConfig>, pay?: (i: number) => Promise<FleetPayment>) => {
    const a = express();
    registerFleetRunRoutes(a, {
      config: { fleetGuardianSeedHex: "00", feePayerSecret: "", deployment: { merchantPublicKey: "GM", fleetAgents: AGENTS, fleetSize: 25, contracts: {} }, ...over } as unknown as ApiConfig,
      relay: {} as ParsecRelay,
      rateLimit: (_req, _res, next) => next(),
      recordSession: () => undefined,
      lastOrder: () => null,
      pay,
    });
    return a;
  };

  it("shares one run between visitors and shows it", async () => {
    const a = app({}, () => new Promise(() => undefined));
    expect((await request(a).get("/api/fleet/agents")).body).toMatchObject({ enabled: true, run: null, fleetSize: 25, paymentXlm: 0.01 });
    const first = await request(a).post("/api/fleet/agents/run");
    const second = await request(a).post("/api/fleet/agents/run");
    expect(first.body.run.running).toBe(true);
    expect(second.body.run.startedAt).toBe(first.body.run.startedAt);
    expect(first.body.run.agents).toHaveLength(3);
  });

  it("stays off without the fleet guardian or with keys that are not registered", async () => {
    for (const a of [app({ fleetGuardianSeedHex: undefined }, async () => paid(0, 0)), app({})]) {
      expect((await request(a).get("/api/fleet/agents")).body.enabled).toBe(false);
      expect((await request(a).post("/api/fleet/agents/run")).status).toBe(503);
    }
  });
});

describe("fleet agent keys", () => {
  it("are eight different accounts", async () => {
    const { Keypair } = await import("@stellar/stellar-sdk");
    const secret = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5)).secret();
    const keys = fleetAgentKeys(secret).map((k) => k.publicKey());
    expect(new Set(keys).size).toBe(8);
    expect(fleetAgentKeys(secret).map((k) => k.publicKey())).toEqual(keys);
  });
});
