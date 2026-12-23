import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FLEET_CALCULATOR_LIMITS,
  HEARTBEAT_CHECK_NAMES,
  HEARTBEAT_FINGERPRINT_FIELDS,
  LEDGER_CLOSE_SECONDS,
  type LiveGuardObservation,
  PARSEC_API_ENDPOINTS,
  PQ_KEY_COMMITMENT_BYTES,
  canonicalJson,
  clampFleetInput,
  computeFleetExposure,
  evaluateGuardChecks,
  finalizeLiveGuardRun,
  fingerprint,
  heartbeatFingerprint,
  sealStatsPayload,
  sha256Hex,
  statsPayloadHash,
  verifyLiveGuardRun,
  verifyStatsPayload,
} from "../src/index.js";

const ROOT = path.resolve(import.meta.dirname, "../../..");

function observation(overrides: Partial<LiveGuardObservation> = {}): LiveGuardObservation {
  return {
    source: "heartbeat-script",
    startedAt: "2026-12-22T18:00:00.000Z",
    finishedAt: "2026-12-22T18:00:01.000Z",
    elapsedMs: 1000,
    network: "testnet",
    protocolVersion: 30,
    latestLedger: 6388083,
    prices: {
      XLM: { priceUsd: 0.1104503, priceE7: "1104503", timestampMedian: "1797963900", sourcesUsed: 1, spreadBps: 0 },
      USDC: { priceUsd: 0.9997995, priceE7: "9997995", timestampMedian: "1797963900", sourcesUsed: 1, spreadBps: 0, depegHealthy: true },
    },
    vaultAlpha: {
      contractId: "CAFKODK5FZF7OT4XCTRNP5SIZVPOXR2M22EZZ3D4Q26K2EJCVMGCSM2N",
      policy: {
        agent: "GAUTR5PVTFYL5MBPW2Z6Q76SFH7H6LU24XC6P4LCZS4GW7RXQP4T3G6L",
        perTxUsdCapE7: "10000000",
        dailyUsdCapE7: "50000000",
        minIntervalSecs: "0",
        expiresAt: "1829469294",
        allowlistCount: 1,
        revoked: false,
      },
      buckets: { cold_pq: "187280000", tax_reserve: "54080000", agent_hot: "26940000", total_tracked: "268300000" },
    },
    simulations: {
      allow2Xlm: { amountXlm: 2, allowed: true, usdE7: "2209006", errorCode: "NONE", errorName: "NONE" },
      block20Xlm: { amountXlm: 20, allowed: false, usdE7: null, errorCode: "ContractError #13", errorName: "TreasuryError::PerTxCapExceeded" },
    },
    fleet: {
      fleetManagerId: "CARRJAM6EWN5HZTVABFVV2ZSYVTZTVCUI4MVUODX6WMHY3GSL5THA7BK",
      mode: "NORMAL",
      lockdownActive: false,
      activeWasmHash: "8c7756f3da5556d46c6908ce6c17ef352de48f88d14b5d39a803c36cbaecc6f4",
      pqNonce: "4",
    },
    ...overrides,
  };
}

describe("FleetCalculator math (computeFleetExposure)", () => {
  const base = { agents: 5, treasuryUsd: 25_000, perTxCapUsd: 50, alg: "ml-dsa-65" as const };

  it("uses the documented defaults and bounds", () => {
    expect(FLEET_CALCULATOR_LIMITS.agents).toMatchObject({ min: 1, max: 50, default: 5 });
    expect(FLEET_CALCULATOR_LIMITS.treasuryUsd).toMatchObject({ min: 1_000, max: 500_000, default: 25_000 });
    expect(FLEET_CALCULATOR_LIMITS.perTxCapUsd).toMatchObject({ min: 1, max: 500, default: 50 });
    expect(FLEET_CALCULATOR_LIMITS.alg.default).toBe("ml-dsa-65");
  });

  it("caps a $25,000 treasury at $50 per call: 99.8% exposure reduction", () => {
    const r = computeFleetExposure(base);
    expect(r.loss.withoutParsecUsd).toBe(25_000);
    expect(r.loss.withParsecUsd).toBe(50);
    expect(r.loss.reductionPct).toBe(99.8);
    expect(r.loss.allAgentsOneCallUsd).toBe(250);
    expect(r.loss.capInXlm).toBeNull();
  });

  it("floors the reduction percentage so it is never overstated", () => {
    // 1 - 500/1000 = 50.0%; 1 - 7/1000 = 99.3%; 1 - 1/500000 = 99.9998% -> 99.9
    expect(computeFleetExposure({ ...base, treasuryUsd: 1_000, perTxCapUsd: 500 }).loss.reductionPct).toBe(50);
    expect(computeFleetExposure({ ...base, treasuryUsd: 1_000, perTxCapUsd: 7 }).loss.reductionPct).toBe(99.3);
    expect(computeFleetExposure({ ...base, treasuryUsd: 500_000, perTxCapUsd: 1 }).loss.reductionPct).toBe(99.9);
    expect(computeFleetExposure({ ...base, treasuryUsd: 3_000, perTxCapUsd: 1 }).loss.reductionPct).toBe(99.9);
  });

  it("limits the all-agents worst case to the treasury", () => {
    const r = computeFleetExposure({ ...base, agents: 50, treasuryUsd: 1_000, perTxCapUsd: 500 });
    expect(r.loss.allAgentsOneCallUsd).toBe(1_000);
  });

  it("expresses the cap in XLM at the live Reflector price", () => {
    const r = computeFleetExposure({ ...base, xlmPriceUsd: 0.125 });
    expect(r.loss.capInXlm).toBe(400);
    expect(computeFleetExposure({ ...base, xlmPriceUsd: 0 }).loss.capInXlm).toBeNull();
    expect(computeFleetExposure({ ...base, xlmPriceUsd: Number.NaN }).loss.capInXlm).toBeNull();
  });

  it("freezes N vaults in 1 ledger instead of N transactions", () => {
    for (const agents of [1, 5, 50]) {
      const f = computeFleetExposure({ ...base, agents }).freeze;
      expect(f.withoutParsecTxs).toBe(agents);
      expect(f.withoutParsecLedgers).toBe(agents);
      expect(f.withoutParsecSeconds).toBe(agents * LEDGER_CLOSE_SECONDS);
      expect(f.withParsecTxs).toBe(1);
      expect(f.withParsecLedgers).toBe(1);
      expect(f.withParsecSeconds).toBe(5);
      expect(f.txsSaved).toBe(agents - 1);
    }
  });

  it.each([
    ["ml-dsa-44", 1312, 97.3],
    ["ml-dsa-65", 1952, 98.2],
    ["ml-dsa-87", 2592, 98.6],
  ] as const)("stores a 36 B commitment instead of the %s public key (%i B, %f%% saved)", (alg, pkBytes, pct) => {
    const s = computeFleetExposure({ ...base, agents: 10, alg }).storage;
    expect(PQ_KEY_COMMITMENT_BYTES).toBe(36);
    expect(s.pkBytes).toBe(pkBytes);
    expect(s.commitmentBytes).toBe(36);
    expect(s.rawBytesTotal).toBe(10 * pkBytes);
    expect(s.commitmentBytesTotal).toBe(360);
    expect(s.savedBytesTotal).toBe(10 * (pkBytes - 36));
    expect(s.savedPct).toBe(pct);
  });

  it("rejects out-of-range and malformed input", () => {
    expect(() => computeFleetExposure({ ...base, agents: 0 })).toThrow(RangeError);
    expect(() => computeFleetExposure({ ...base, agents: 51 })).toThrow(RangeError);
    expect(() => computeFleetExposure({ ...base, agents: 2.5 })).toThrow(/whole number/);
    expect(() => computeFleetExposure({ ...base, treasuryUsd: 999 })).toThrow(RangeError);
    expect(() => computeFleetExposure({ ...base, treasuryUsd: 500_001 })).toThrow(RangeError);
    expect(() => computeFleetExposure({ ...base, perTxCapUsd: 0.5 })).toThrow(RangeError);
    expect(() => computeFleetExposure({ ...base, perTxCapUsd: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => computeFleetExposure({ ...base, alg: "ml-dsa-99" as never })).toThrow(/Unknown ML-DSA/);
  });

  it("clamps slider and text values", () => {
    expect(clampFleetInput("agents", 0)).toBe(1);
    expect(clampFleetInput("agents", 7.6)).toBe(8);
    expect(clampFleetInput("agents", 999)).toBe(50);
    expect(clampFleetInput("treasuryUsd", 10)).toBe(1_000);
    expect(clampFleetInput("treasuryUsd", 1e9)).toBe(500_000);
    expect(clampFleetInput("perTxCapUsd", Number.NaN)).toBe(50);
    expect(clampFleetInput("perTxCapUsd", 12.5)).toBe(12.5);
  });
});

describe("canonical JSON and SHA-256 fingerprints", () => {
  it("sorts keys at every depth, drops undefined members and has no whitespace", () => {
    const a = canonicalJson({ b: 1, a: { d: [3, { z: true, y: null }], c: "x" }, u: undefined });
    expect(a).toBe('{"a":{"c":"x","d":[3,{"y":null,"z":true}]},"b":1}');
  });

  it("is independent of key insertion order", () => {
    const x = { network: "testnet", latestLedger: 1, prices: { USDC: 1, XLM: 0.11 } };
    const y = { prices: { XLM: 0.11, USDC: 1 }, latestLedger: 1, network: "testnet" };
    expect(canonicalJson(x)).toBe(canonicalJson(y));
    expect(fingerprint(x)).toBe(fingerprint(y));
  });

  it("encodes bigint, bytes, dates and undefined array items deterministically", () => {
    expect(canonicalJson({ v: 18446744073709551615n })).toBe('{"v":"18446744073709551615"}');
    expect(canonicalJson(new Uint8Array([0, 15, 255]))).toBe('"000fff"');
    expect(canonicalJson(new Date("2026-12-22T00:00:00Z"))).toBe('"2026-12-22T00:00:00.000Z"');
    expect(canonicalJson([1, undefined])).toBe("[1,null]");
    expect(canonicalJson("caf\u00e9 \u2713")).toBe(JSON.stringify("caf\u00e9 \u2713"));
  });

  it("rejects values that have no canonical form", () => {
    expect(() => canonicalJson(Number.NaN)).toThrow(/non-finite/);
    expect(() => canonicalJson({ x: Number.POSITIVE_INFINITY })).toThrow(/non-finite/);
    expect(() => canonicalJson({ f: () => 1 })).toThrow(/function/);
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(() => canonicalJson(loop)).toThrow(/circular/);
  });

  it("matches an independent node:crypto SHA-256 over the UTF-8 canonical bytes", () => {
    const value = { b: [1, 2, { c: "d" }], a: 0.1104503, n: null, s: "W\u00e9" };
    const independent = crypto.createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
    expect(fingerprint(value)).toBe(independent);
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex(new Uint8Array([0x61, 0x62, 0x63]))).toBe(sha256Hex("abc"));
  });

  it("seals and verifies stats payloads, detecting a 1-field tamper", () => {
    const sealed = sealStatsPayload({ schema: "parsec-stats/v1", latestLedger: 6388083, proofs: { count: 11 } });
    expect(sealed.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(sealed.sha256).toBe(fingerprint({ schema: "parsec-stats/v1", latestLedger: 6388083, proofs: { count: 11 } }));
    expect(statsPayloadHash(sealed)).toBe(sealed.sha256);
    expect(verifyStatsPayload(sealed).valid).toBe(true);
    expect(verifyStatsPayload({ ...sealed, latestLedger: 6388084 }).valid).toBe(false);
    expect(verifyStatsPayload({ ...sealed, sha256: "" }).valid).toBe(false);
    // Resealing is idempotent: the old sha256 member is excluded from the hash.
    expect(sealStatsPayload(sealed).sha256).toBe(sealed.sha256);
  });
});

describe("live guard heartbeat runs", () => {
  it("passes all 7 checks for a healthy observation and fingerprints only the live state", () => {
    const run = finalizeLiveGuardRun(observation(), 1);
    expect(run.checks.map((c) => c.name)).toEqual([...HEARTBEAT_CHECK_NAMES]);
    expect(run.passed).toBe(7);
    expect(run.verified).toBe(true);
    expect(run.submitted).toBe(false);
    expect(run.xlmSpent).toBe("0");
    expect(HEARTBEAT_FINGERPRINT_FIELDS).toEqual(["network", "protocolVersion", "latestLedger", "prices", "vaultAlpha", "simulations", "fleet", "guardian"]);
    // Timing fields are not covered, so the same live state gives the same fingerprint.
    const later = finalizeLiveGuardRun(observation({ startedAt: "2026-12-23T00:00:00.000Z", elapsedMs: 5, source: "api-session" }), 9);
    expect(later.fingerprint).toBe(run.fingerprint);
    expect(verifyLiveGuardRun(run).valid).toBe(true);
  });

  it("changes the fingerprint when any covered field changes", () => {
    const base = heartbeatFingerprint(observation());
    expect(heartbeatFingerprint(observation({ latestLedger: 6388084 }))).not.toBe(base);
    const prices = observation().prices;
    expect(heartbeatFingerprint(observation({ prices: { ...prices, XLM: { ...prices.XLM, priceE7: "1104504" } } }))).not.toBe(base);
  });

  it("flags lockdown, a missing #13 block, a USDC depeg and a wrong protocol", () => {
    const o = observation();
    const failing = evaluateGuardChecks({
      ...o,
      protocolVersion: 29,
      prices: { ...o.prices, USDC: { ...o.prices.USDC, priceUsd: 0.95, depegHealthy: false } },
      simulations: { ...o.simulations, block20Xlm: { ...o.simulations.block20Xlm, allowed: true, errorCode: "NONE" } },
      fleet: { ...o.fleet, mode: "LOCKDOWN", lockdownActive: true },
    });
    expect(failing.filter((c) => !c.pass).map((c) => c.name)).toEqual([
      HEARTBEAT_CHECK_NAMES[0],
      HEARTBEAT_CHECK_NAMES[2],
      HEARTBEAT_CHECK_NAMES[5],
      HEARTBEAT_CHECK_NAMES[6],
    ]);
    expect(evaluateGuardChecks({ ...o, vaultAlpha: { ...o.vaultAlpha, policy: null } })[3]!.pass).toBe(false);
  });

  it("reports separated fleet and vault guardian commitments in the guardian check", () => {
    const vault = "c7".repeat(32);
    const fleet = "f1".repeat(32);
    const guardian = {
      expectedPkHashHex: vault,
      expectedFleetPkHashHex: fleet,
      vaultAlphaParamSet: 65,
      vaultAlphaPkHashHex: vault,
      fleetManagerPkHashHex: fleet,
      matches: true,
    };
    const ok = evaluateGuardChecks(observation({ guardian })).at(-1)!;
    expect(ok.pass).toBe(true);
    expect(ok.detail).toBe(`vault guardian ${vault.slice(0, 12)}..., separate fleet guardian ${fleet.slice(0, 12)}... (ML-DSA-65)`);
    const changed = evaluateGuardChecks(observation({ guardian: { ...guardian, fleetManagerPkHashHex: vault, matches: false } })).at(-1)!;
    expect(changed.pass).toBe(false);
    expect(changed.detail).toContain(`fleet ${fleet.slice(0, 12)}..., live vault`);
  });

  it("detects a tampered run", () => {
    const run = finalizeLiveGuardRun(observation(), 1);
    expect(verifyLiveGuardRun({ ...run, latestLedger: run.latestLedger + 1 }).valid).toBe(false);
    expect(verifyLiveGuardRun({ ...run, fingerprint: run.fingerprint.toUpperCase() }).valid).toBe(false);
  });

  it("re-verifies every committed run in deployments/live-runs.json (>= 15, all verified)", () => {
    const file = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/live-runs.json"), "utf8"));
    expect(file.schema).toBe("parsec-live-runs/v1");
    expect(file.fingerprint.fields).toEqual([...HEARTBEAT_FINGERPRINT_FIELDS]);
    expect(file.runs.length).toBeGreaterThanOrEqual(15);
    expect(file.runCount).toBe(file.runs.length);
    for (const run of file.runs) {
      expect(verifyLiveGuardRun(run).valid).toBe(true);
      expect(run.verified).toBe(true);
      expect(run.protocolVersion).toBe(30);
      expect(run.xlmSpent).toBe("0");
    }
    const ledgers = file.runs.map((r: { latestLedger: number }) => r.latestLedger);
    expect([...ledgers].sort((a, b) => a - b)).toEqual(ledgers);
  });

  it("advertises the stats, snapshot and Telegram endpoints", () => {
    const keys = PARSEC_API_ENDPOINTS.map((e) => `${e.method} ${e.path}`);
    expect(keys).toEqual(
      expect.arrayContaining([
        "GET /api/stats",
        "POST /api/stats/check",
        "GET /api/snapshot",
        "GET /api/snapshot/:sha256",
        "POST /api/telegram/webhook",
        "GET /api/telegram/status",
      ])
    );
  });
});
