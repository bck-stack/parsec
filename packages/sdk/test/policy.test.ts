import { describe, expect, it } from "vitest";
import { hash as sha256, scValToNative } from "@stellar/stellar-sdk";
import {
  PQ_ALGORITHMS,
  PQ_KEY_COMMITMENT_BYTES,
  SPLIT_PRESETS,
  buildAgentPolicyScVal,
  buildPolicyExport,
  buildPqActionMessage,
  buildPqKeyCommitmentScVal,
  generatePqKeypair,
  hexToBytes,
  pqStorageFootprint,
  usdToE7,
  validatePolicyBuilderInput,
  verifyPqAction,
  type PolicyBuilderInput,
} from "../src/index.js";

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
const VAULT = "CAFKODK5FZF7OT4XCTRNP5SIZVPOXR2M22EZZ3D4Q26K2EJCVMGCSM2N";
const SPONSOR = "GAUTR5PVTFYL5MBPW2Z6Q76SFH7H6LU24XC6P4LCZS4GW7RXQP4T3G6L";

function baseInput(overrides: Partial<PolicyBuilderInput> = {}): PolicyBuilderInput {
  return {
    alg: "ml-dsa-65",
    perTxUsd: "1.00",
    dailyUsd: "25.00",
    cooldownSecs: "30",
    splitPreset: "conservative",
    agent: SPONSOR,
    recipient: SPONSOR,
    vaultId: VAULT,
    nonce: "0",
    expiresAt: 1_900_000_000n,
    networkPassphrase: TESTNET_PASSPHRASE,
    ...overrides,
  };
}

describe("ML-DSA-44/65/87 storage footprint", () => {
  it("stores a 36-byte commitment and saves 97.3% / 98.2% / 98.6% of raw key storage", () => {
    expect(PQ_KEY_COMMITMENT_BYTES).toBe(36);
    const rows = PQ_ALGORITHMS.map((alg) => pqStorageFootprint(alg));
    expect(rows.map((r) => [r.pkBytes, r.sigBytes, r.commitmentBytes, r.savedPct])).toEqual([
      [1312, 2420, 36, 97.3],
      [1952, 3309, 36, 98.2],
      [2592, 4627, 36, 98.6],
    ]);
    expect(rows.map((r) => r.nistCategory)).toEqual([2, 3, 5]);
    expect(rows[1]?.savedBytes).toBe(1952 - 36);
  });

  it("matches real keypairs and the XDR commitment payload for every parameter set", () => {
    for (const alg of PQ_ALGORITHMS) {
      const kp = generatePqKeypair(alg, new Uint8Array(32).fill(9));
      const fp = pqStorageFootprint(alg);
      expect(kp.publicKey.length).toBe(fp.pkBytes);
      // param_set (u32, 4 bytes) + pk_hash (32 bytes) is the only key material stored on-chain.
      expect(kp.pkHash.length + 4).toBe(fp.commitmentBytes);
      const native = scValToNative(buildPqKeyCommitmentScVal(alg, kp.pkHash)) as Record<string, unknown>;
      expect(Object.keys(native).sort()).toEqual(["param_set", "pk_hash"]);
      expect(native.param_set).toBe(fp.paramSet);
      expect((native.pk_hash as Uint8Array).length).toBe(32);
    }
  });
});

describe("Agent policy builder", () => {
  it("converts USD caps to e7 integers and rejects malformed input", () => {
    expect(usdToE7("1.00")).toBe(10_000_000n);
    expect(usdToE7("25")).toBe(250_000_000n);
    expect(usdToE7("0.0000001")).toBe(1n);
    expect(() => usdToE7("1.00000001")).toThrow();
    expect(() => usdToE7("-1")).toThrow();
    for (const preset of Object.values(SPLIT_PRESETS)) {
      expect(preset.coldBps + preset.reserveBps + preset.hotBps).toBe(10_000);
    }
    expect(() => validatePolicyBuilderInput(baseInput({ dailyUsd: "0.50" }))).toThrow(/Daily USD cap/);
    expect(() => validatePolicyBuilderInput(baseInput({ perTxUsd: "0" }))).toThrow(/greater than 0/);
    expect(() => validatePolicyBuilderInput(baseInput({ recipient: "GBAD" }))).toThrow(/recipient/);
    expect(() => validatePolicyBuilderInput(baseInput({ cooldownSecs: "1.5" }))).toThrow(/cooldown/);
  });

  it("exports a seed-free config whose pq_set_agent_policy signature verifies for 44/65/87", () => {
    for (const alg of PQ_ALGORITHMS) {
      const seed = new Uint8Array(32).fill(0x2a);
      const kp = generatePqKeypair(alg, seed);
      const out = buildPolicyExport(baseInput({ alg, splitPreset: "active" }), kp, new Date(0));

      const { policy } = validatePolicyBuilderInput(baseInput({ alg }));
      const payloadHash = new Uint8Array(sha256(Buffer.from(buildAgentPolicyScVal(policy).toXDR())));
      const msg = buildPqActionMessage({
        networkPassphrase: TESTNET_PASSPHRASE,
        contractId: VAULT,
        actionTag: "set_agent",
        nonce: 0n,
        payloadHash,
      });
      const sigHex = (out.config.pqSetAgentPolicy as { signatureHex: string }).signatureHex;
      expect(verifyPqAction(hexToBytes(sigHex), kp.publicKey, alg, msg)).toBe(true);
      expect(out.signatureBytes).toBe(pqStorageFootprint(alg).sigBytes);

      const json = JSON.stringify(out.config);
      expect(json).not.toContain(Buffer.from(seed).toString("hex"));
      // Bytes 32..64 of an ML-DSA secret key are the private key K (bytes 0..32 are the public rho).
      expect(json).not.toContain(Buffer.from(kp.secretKey.slice(32, 64)).toString("hex"));
      expect(out.config.agentPolicy).toMatchObject({
        per_tx_usd_cap_e7: "10000000",
        daily_usd_cap_e7: "250000000",
        key_signs: false,
        min_interval_secs: 30,
        allowlist: [SPONSOR],
      });
      expect(out.config.defaultSplit).toMatchObject({ cold_bps: 5000, reserve_bps: 2000, hot_bps: 3000 });
      expect(out.invokeCommand).toContain(`--id ${VAULT}`);
      expect(out.invokeCommand).toContain("pq_set_agent_policy --policy '{");
      expect(out.invokeCommand).toContain(`--nonce 0 --pq_sig '{"public_key":"`);
    }
  });
});
