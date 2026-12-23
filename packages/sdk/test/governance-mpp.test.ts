import { describe, expect, it } from "vitest";
import {
  TREASURY_ERRORS,
  buildDeployFleetVaultPayloadHash,
  buildRegisterTokenPayloadHash,
  bytesToHex,
  checkStreamVoucher,
  decodeContractError,
  ed25519PublicKeyFromSeed,
  hexToBytes,
  signVoucherBatch,
} from "../src/index.js";

/** Test-only Ed25519 voucher seed (never used on Testnet). */
const TEST_MPP_SEED_HEX = "7e".repeat(32);

const CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PASSPHRASE = "Test SDF Network ; September 2015";

describe("guardian payloads (Rust parity vectors)", () => {
  it("pq_register_token payload matches the Rust treasury test vector", () => {
    // contracts/parsec-treasury/tests: test_register_token_payload_matches_sdk_vector
    expect(bytesToHex(buildRegisterTokenPayloadHash(CONTRACT, "XLM"))).toBe(
      "b9956f5f578ea748d5735a787cbc6362683e8aaefb6215fab22532925c5d636d"
    );
    expect(bytesToHex(buildRegisterTokenPayloadHash(CONTRACT, "USDC"))).not.toBe(
      bytesToHex(buildRegisterTokenPayloadHash(CONTRACT, "XLM"))
    );
  });

  it("deploy_fleet_vault payload matches the Rust fleet-manager test vector", () => {
    // contracts/parsec-fleet-manager/tests: test_deploy_vault_payload_matches_sdk_vector
    const params = {
      salt: new Uint8Array(32).fill(1),
      vaultGuardianAlg: "ml-dsa-65" as const,
      vaultGuardianPkHash: new Uint8Array(32).fill(2),
      priceGuardId: CONTRACT,
      split: { coldBps: 7000, reserveBps: 2000, hotBps: 1000 },
      taxUnlockTimestamp: 1_700_000_000n,
    };
    expect(bytesToHex(buildDeployFleetVaultPayloadHash(params))).toBe(
      "55842f905fe5737f4be760878ee830928243e61b47b1b01e4fc9db1af45e8b9f"
    );
    // Any tampered field changes the signed payload.
    const hot = { ...params, split: { coldBps: 0, reserveBps: 0, hotBps: 10_000 } };
    expect(bytesToHex(buildDeployFleetVaultPayloadHash(hot))).not.toBe(
      bytesToHex(buildDeployFleetVaultPayloadHash(params))
    );
    expect(() => buildDeployFleetVaultPayloadHash({ ...params, salt: new Uint8Array(31) })).toThrow("salt");
  });

  it("decodes the new treasury error codes", () => {
    expect(TREASURY_ERRORS[20]).toBe("TokenNotRegistered");
    expect(decodeContractError(21, "TreasuryError").qualifiedName).toBe("TreasuryError::InvalidAssetSymbol");
  });
});

describe("client-signed MPP vouchers", () => {
  const seed = hexToBytes(TEST_MPP_SEED_HEX);
  const pk = ed25519PublicKeyFromSeed(seed);
  const base = {
    networkPassphrase: PASSPHRASE,
    contractId: CONTRACT,
    channelId: "1",
    rateStroopsPerToken: 10_000n,
    startSeq: 10,
    startStroops: "100000",
  };

  it("signs consecutive per-token vouchers that the server-side check accepts", () => {
    const vouchers = signVoucherBatch({ ...base, count: 3, ed25519Seed32: seed });
    expect(vouchers.map((v) => v.seq)).toEqual([11, 12, 13]);
    expect(vouchers.map((v) => v.cumulativeStroops)).toEqual(["110000", "120000", "130000"]);
    vouchers.forEach((v, i) => {
      expect(checkStreamVoucher({ ...base, commitmentPublicKey32: pk }, i, v)).toEqual({ ok: true });
    });
  });

  it("rejects wrong keys, skipped sequences, overpriced or underpriced amounts and bad formats", () => {
    const [v0, v1] = signVoucherBatch({ ...base, count: 2, ed25519Seed32: seed });
    const params = { ...base, commitmentPublicKey32: pk };
    const otherPk = ed25519PublicKeyFromSeed(new Uint8Array(32).fill(0x22));
    expect(checkStreamVoucher({ ...params, commitmentPublicKey32: otherPk }, 0, v0!)).toEqual({ ok: false, reason: "signature" });
    expect(checkStreamVoucher(params, 1, v0!)).toEqual({ ok: false, reason: "sequence" });
    expect(checkStreamVoucher(params, 0, { ...v0!, cumulativeStroops: "120000" })).toEqual({ ok: false, reason: "amount" });
    expect(checkStreamVoucher(params, 0, { ...v0!, cumulativeStroops: "105000" })).toEqual({ ok: false, reason: "amount" });
    expect(checkStreamVoucher(params, 0, { ...v0!, signatureHex: "zz" })).toEqual({ ok: false, reason: "format" });
    // A valid signature for seq 12 is not accepted in place of seq 11.
    expect(checkStreamVoucher(params, 0, { ...v1!, seq: 11, cumulativeStroops: "110000" })).toEqual({
      ok: false,
      reason: "signature",
    });
  });

  it("derives the 32-byte demo signer public key and validates inputs", () => {
    expect(pk).toHaveLength(32);
    expect(() => ed25519PublicKeyFromSeed(new Uint8Array(31))).toThrow("32 bytes");
    expect(() => signVoucherBatch({ ...base, count: 0, ed25519Seed32: seed })).toThrow("positive");
  });
});
