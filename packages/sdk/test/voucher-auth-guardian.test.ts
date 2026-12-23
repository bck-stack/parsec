import { describe, expect, it } from "vitest";
import {
  CHANNEL_ERRORS,
  GUARDIAN_CHECK_NAME,
  HEARTBEAT_CHECK_NAMES,
  TREASURY_ERRORS,
  bytesToHex,
  ed25519PublicKeyFromSeed,
  generateEphemeralEd25519Seed,
  evaluateGuardChecks,
  formatVoucherAuthorization,
  heartbeatFingerprint,
  hexToBytes,
  parseVoucherAuthorization,
  signVoucherBatch,
  verifyVoucherSignature,
  type LiveGuardObservation,
} from "../src/index.js";

/** Test-only Ed25519 voucher seed (never used on Testnet). */
const TEST_MPP_SEED_HEX = "7e".repeat(32);

const CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PASSPHRASE = "Test SDF Network ; September 2015";
const PK_HEX = bytesToHex(ed25519PublicKeyFromSeed(hexToBytes(TEST_MPP_SEED_HEX)));

function signed(seq: number, cumulative: bigint, seedHex = TEST_MPP_SEED_HEX) {
  const [v] = signVoucherBatch({
    networkPassphrase: PASSPHRASE,
    contractId: CONTRACT,
    channelId: 1,
    rateStroopsPerToken: cumulative,
    startSeq: seq - 1,
    startStroops: 0n,
    count: 1,
    ed25519Seed32: hexToBytes(seedHex),
  });
  return v!;
}

describe("Stellar-Voucher authorization", () => {
  it("round-trips the header and verifies a genuine voucher", () => {
    const v = signed(3, 30_000n);
    const header = formatVoucherAuthorization({ channelId: "1", cumulativeStroops: v.cumulativeStroops, seq: v.seq, sigHex: v.signatureHex });
    const parsed = parseVoucherAuthorization(header);
    expect(parsed).toEqual({ channelId: "1", cumulativeStroops: "30000", seq: 3, sigHex: v.signatureHex });
    expect(
      verifyVoucherSignature({ networkPassphrase: PASSPHRASE, contractId: CONTRACT, ed25519PubkeyHex: PK_HEX, ...parsed! })
    ).toBe(true);
  });

  it("accepts a raw JSON payload and rejects other schemes and malformed payloads", () => {
    const v = signed(1, 10_000n);
    const json = JSON.stringify({ channelId: 1, cumulativeStroops: "10000", seq: 1, sigHex: v.signatureHex });
    expect(parseVoucherAuthorization(`Stellar-Voucher ${json}`)?.seq).toBe(1);
    expect(parseVoucherAuthorization("Bearer stellar")).toBeNull();
    expect(parseVoucherAuthorization("stellar")).toBeNull();
    expect(parseVoucherAuthorization("Stellar-Voucher not-base64-json")).toBeNull();
    expect(parseVoucherAuthorization(`Stellar-Voucher ${JSON.stringify({ channelId: "1", cumulativeStroops: "1", seq: 1, sigHex: "ab" })}`)).toBeNull();
    expect(parseVoucherAuthorization(undefined)).toBeNull();
  });

  it("rejects forged signatures, tampered amounts and the wrong key", () => {
    const v = signed(2, 20_000n);
    const base = { networkPassphrase: PASSPHRASE, contractId: CONTRACT, channelId: "1", seq: 2, cumulativeStroops: "20000" };
    expect(verifyVoucherSignature({ ...base, ed25519PubkeyHex: PK_HEX, sigHex: v.signatureHex })).toBe(true);
    expect(verifyVoucherSignature({ ...base, ed25519PubkeyHex: PK_HEX, sigHex: "00".repeat(64) })).toBe(false);
    expect(verifyVoucherSignature({ ...base, cumulativeStroops: "20001", ed25519PubkeyHex: PK_HEX, sigHex: v.signatureHex })).toBe(false);
    const forged = signed(2, 20_000n, "ee".repeat(32));
    expect(verifyVoucherSignature({ ...base, ed25519PubkeyHex: PK_HEX, sigHex: forged.signatureHex })).toBe(false);
    expect(verifyVoucherSignature({ ...base, ed25519PubkeyHex: "zz", sigHex: v.signatureHex })).toBe(false);
  });
});

describe("contract error tables", () => {
  it("names the channel and treasury errors", () => {
    expect(CHANNEL_ERRORS[12]).toBe("CloseWindowNotElapsed");
    expect(TREASURY_ERRORS[22]).toBe("ReconcilerNotSet");
  });
});

describe("guardian commitment heartbeat check", () => {
  const obs = (guardian?: LiveGuardObservation["guardian"]): LiveGuardObservation => ({
    source: "heartbeat-script",
    startedAt: "2026-12-22T18:00:00.000Z",
    finishedAt: "2026-12-22T18:00:01.000Z",
    elapsedMs: 1000,
    network: "testnet",
    protocolVersion: 30,
    latestLedger: 1,
    prices: {
      XLM: { priceUsd: 0.11, priceE7: "1100000", timestampMedian: "1", sourcesUsed: 1, spreadBps: 0 },
      USDC: { priceUsd: 1, priceE7: "10000000", timestampMedian: "1", sourcesUsed: 1, spreadBps: 0, depegHealthy: true },
    },
    vaultAlpha: { contractId: "C", policy: null, buckets: null },
    simulations: {
      allow2Xlm: { amountXlm: 2, allowed: true, usdE7: "1", errorCode: "NONE", errorName: "NONE" },
      block20Xlm: { amountXlm: 20, allowed: false, usdE7: null, errorCode: "ContractError #13", errorName: "x" },
    },
    fleet: { fleetManagerId: "C", mode: "NORMAL", lockdownActive: false, activeWasmHash: "", pqNonce: "0" },
    ...(guardian ? { guardian } : {}),
  });
  const pinned = "ab".repeat(32);

  it("keeps 7 checks and the same fingerprint for runs recorded without the guardian field", () => {
    const legacy = obs();
    expect(evaluateGuardChecks(legacy).map((c) => c.name)).toEqual([...HEARTBEAT_CHECK_NAMES]);
    expect(heartbeatFingerprint(legacy)).toBe(heartbeatFingerprint({ ...legacy, guardian: undefined }));
  });

  it("passes when the live guardian matches and flags any change", () => {
    const ok = evaluateGuardChecks(
      obs({ expectedPkHashHex: pinned, vaultAlphaParamSet: 65, vaultAlphaPkHashHex: pinned, fleetManagerPkHashHex: pinned, matches: true })
    );
    expect(ok).toHaveLength(8);
    expect(ok[7]).toMatchObject({ name: GUARDIAN_CHECK_NAME, pass: true });
    const changed = evaluateGuardChecks(
      obs({ expectedPkHashHex: pinned, vaultAlphaParamSet: 65, vaultAlphaPkHashHex: "cd".repeat(32), fleetManagerPkHashHex: pinned, matches: false })
    );
    expect(changed[7]!.pass).toBe(false);
    expect(changed[7]!.detail).toContain("GUARDIAN CHANGED");
  });
});


describe("ephemeral MPP session voucher keys", () => {
  it("generates a fresh 32-byte seed every time and signs verifiable vouchers with it", () => {
    const a = generateEphemeralEd25519Seed();
    const b = generateEphemeralEd25519Seed();
    expect(a).toHaveLength(32);
    expect(bytesToHex(a)).not.toBe(bytesToHex(b));
    const [v] = signVoucherBatch({
      networkPassphrase: PASSPHRASE,
      contractId: CONTRACT,
      channelId: 1,
      rateStroopsPerToken: 10_000n,
      startSeq: 0,
      startStroops: 0n,
      count: 1,
      ed25519Seed32: a,
    });
    expect(
      verifyVoucherSignature({
        networkPassphrase: PASSPHRASE,
        contractId: CONTRACT,
        ed25519PubkeyHex: bytesToHex(ed25519PublicKeyFromSeed(a)),
        channelId: 1,
        cumulativeStroops: v!.cumulativeStroops,
        seq: v!.seq,
        sigHex: v!.signatureHex,
      })
    ).toBe(true);
  });
});