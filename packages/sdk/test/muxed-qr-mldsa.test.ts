import { describe, expect, it } from "vitest";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { hash as sha256 } from "@stellar/stellar-sdk";
import {
  DEFAULT_SPLIT_BPS,
  PARSEC_API_ENDPOINTS,
  PARSEC_CLI_COMMANDS,
  PARSEC_MCP_TOOLS,
  PQ_SIZES,
  U64_MAX,
  bytesToHex,
  decodeSubAccountAddress,
  encodeQr,
  encodeSubAccountAddress,
  generatePqKeypair,
  isValidMuxedContract,
  parseSubAccountAddress,
  parseU64,
  partitionStroops,
  previewWaterfall,
  qrDataCodewords,
  qrToSvg,
  qrToSvgPath,
  readQrFormat,
  signPqAction,
  stroopsToXlm,
  verifyPqAction,
  xlmToStroops,
  type PqAlgorithm,
} from "../src/index.js";

const VAULT_ALPHA = "CAFKODK5FZF7OT4XCTRNP5SIZVPOXR2M22EZZ3D4Q26K2EJCVMGCSM2N";
const VAULT_BETA = "CAV3NZUQW2XNVW2X42XD64EU64GZHUGNONK53U5UODPATRAWHQE4WYX4";
const VAULT_GAMMA = "CDAB4B2KU4LCU5PBKVKVCX472ALZGNM4Y2OG742OCD4HRLUHDB5HLV2H";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const SAMPLE_W_4021 = "WAFKODK5FZF7OT4XCTRNP5SIZVPOXR2M22EZZ3D4Q26K2EJCVMGCSAAAAAAAAAAPWVKFG";
const KNOWN_VAULTS = [
  { name: "Vault Alpha", contractId: VAULT_ALPHA },
  { name: "Vault Beta", contractId: VAULT_BETA },
  { name: "Vault Gamma", contractId: VAULT_GAMMA },
];

/** Flips the final base32 character so the CRC16 checksum no longer matches. */
function corruptChecksum(addr: string): string {
  const last = addr[addr.length - 1]!;
  return addr.slice(0, -1) + (last === "A" ? "B" : "A");
}

describe("CAP-84 W... sub-account edge cases", () => {
  it.each(["0", "1", "4021", "9007199254740991", "18446744073709551615"])(
    "round-trips u64 sub-account ID %s on Vault Alpha",
    (id) => {
      const w = encodeSubAccountAddress(VAULT_ALPHA, id);
      expect(w.startsWith("W")).toBe(true);
      expect(isValidMuxedContract(w)).toBe(true);
      const parsed = parseSubAccountAddress(w);
      expect(parsed.contractId).toBe(VAULT_ALPHA);
      expect(parsed.muxedId).toBe(id);
      expect(encodeSubAccountAddress(VAULT_ALPHA, BigInt(id))).toBe(w);
    }
  );

  it("encodes the recorded deployment sample address for #4021", () => {
    expect(encodeSubAccountAddress(VAULT_ALPHA, "4021")).toBe(SAMPLE_W_4021);
    expect(encodeSubAccountAddress(VAULT_ALPHA, 4021)).toBe(SAMPLE_W_4021);
  });

  it("gives different IDs and different vaults different addresses", () => {
    const a = encodeSubAccountAddress(VAULT_ALPHA, "7001");
    const b = encodeSubAccountAddress(VAULT_ALPHA, "9001");
    const c = encodeSubAccountAddress(VAULT_BETA, "7001");
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("strictly parses u64 text and normalizes leading zeros", () => {
    expect(parseU64("0004021")).toBe(4021n);
    expect(parseU64(" 18446744073709551615 ")).toBe(U64_MAX);
    expect(parseU64(0)).toBe(0n);
  });

  it("rejects negative, oversized, fractional, exponent, hex and empty IDs", () => {
    for (const bad of ["-1", "18446744073709551616", "1.5", "1e3", "0x10", "", "12 3", "+5", "abc"]) {
      expect(() => parseU64(bad), bad).toThrow();
    }
    expect(() => encodeSubAccountAddress(VAULT_ALPHA, "18446744073709551616")).toThrow();
    expect(() => encodeSubAccountAddress(VAULT_ALPHA, -1)).toThrow("out of u64 range");
  });

  it("rejects an invalid base contract ID", () => {
    expect(() => encodeSubAccountAddress("CBAD", "1")).toThrow("Invalid Soroban contract ID");
    expect(() => encodeSubAccountAddress("GAUTR5PVTFYL5MBPW2Z6Q76SFH7H6LU24XC6P4LCZS4GW7RXQP4T3G6L", "1")).toThrow();
  });

  it("rejects a W... address with a corrupted checksum", () => {
    const bad = corruptChecksum(SAMPLE_W_4021);
    expect(isValidMuxedContract(bad)).toBe(false);
    expect(() => decodeSubAccountAddress(bad, KNOWN_VAULTS)).toThrow("Invalid W... address");
  });

  it("rejects truncated W... addresses and non-W StrKeys", () => {
    expect(() => decodeSubAccountAddress(SAMPLE_W_4021.slice(0, -4))).toThrow("Invalid W... address");
    expect(() => decodeSubAccountAddress(VAULT_ALPHA)).toThrow("Expected a CAP-84 W...");
    expect(() => decodeSubAccountAddress("GAUTR5PVTFYL5MBPW2Z6Q76SFH7H6LU24XC6P4LCZS4GW7RXQP4T3G6L")).toThrow(
      "Expected a CAP-84 W..."
    );
  });

  it("decodes the target vault for Alpha, Beta and Gamma and flags external contracts", () => {
    for (const vault of KNOWN_VAULTS) {
      const decoded = decodeSubAccountAddress(encodeSubAccountAddress(vault.contractId, "9001"), KNOWN_VAULTS);
      expect(decoded.vaultName).toBe(vault.name);
      expect(decoded.isKnownVault).toBe(true);
      expect(decoded.muxedId).toBe("9001");
    }
    const external = decodeSubAccountAddress(`  ${encodeSubAccountAddress(XLM_SAC, "1")}  `, KNOWN_VAULTS);
    expect(external.isKnownVault).toBe(false);
    expect(external.vaultName).toBeNull();
    expect(external.contractId).toBe(XLM_SAC);
  });
});

describe("Inline QR code generator", () => {
  it("is deterministic for the same input", () => {
    const a = encodeQr(SAMPLE_W_4021, "M");
    const b = encodeQr(SAMPLE_W_4021, "M");
    expect(a).toEqual(b);
    expect(qrToSvgPath(a)).toBe(qrToSvgPath(b));
  });

  it("locks the exact module matrix for the sample W... address", () => {
    const qr = encodeQr(SAMPLE_W_4021, "M");
    const bits = qr.modules.map((row) => row.map((d) => (d ? "1" : "0")).join("")).join("\n");
    expect(qr.version).toBe(5);
    expect(qr.size).toBe(37);
    expect(bytesToHex(new Uint8Array(sha256(Buffer.from(bits))))).toBe(QR_SAMPLE_SHA256);
  });

  it("picks the smallest version whose byte capacity fits the text", () => {
    for (const ecl of ["L", "M", "Q", "H"] as const) {
      const qr = encodeQr(SAMPLE_W_4021, ecl);
      // 4-bit mode + 8-bit (v1 to v9) or 16-bit (v10+) length header, rounded up to whole bytes.
      const needed = (v: number) => SAMPLE_W_4021.length + (v <= 9 ? 2 : 3);
      expect(qrDataCodewords(qr.version, ecl)).toBeGreaterThanOrEqual(needed(qr.version));
      if (qr.version > 1) expect(qrDataCodewords(qr.version - 1, ecl)).toBeLessThan(needed(qr.version - 1));
      expect(qr.size).toBe(qr.version * 4 + 17);
    }
  });

  it("writes a format field that decodes back to the chosen level and mask", () => {
    for (const ecl of ["L", "M", "Q", "H"] as const) {
      for (const mask of [0, 3, 7]) {
        const qr = encodeQr("parsec", ecl, { mask });
        expect(readQrFormat(qr)).toEqual({ ecl, mask });
      }
    }
  });

  it("draws the three 7x7 finder patterns", () => {
    const qr = encodeQr(SAMPLE_W_4021, "M");
    const finderRow = [true, true, true, true, true, true, true];
    for (const [x0, y0] of [
      [0, 0],
      [qr.size - 7, 0],
      [0, qr.size - 7],
    ] as const) {
      expect(qr.modules[y0]!.slice(x0, x0 + 7)).toEqual(finderRow);
      expect(qr.modules[y0 + 6]!.slice(x0, x0 + 7)).toEqual(finderRow);
      expect(qr.modules[y0 + 2]![x0 + 1]).toBe(false);
      expect(qr.modules[y0 + 3]![x0 + 3]).toBe(true);
    }
  });

  it("renders one SVG square per dark module inside a quiet zone", () => {
    const qr = encodeQr("W", "L");
    const dark = qr.modules.flat().filter(Boolean).length;
    const svg = qrToSvg(qr, { border: 2 });
    const dim = qr.size + 4;
    expect(svg).toContain(`viewBox="0 0 ${dim} ${dim}"`);
    expect(svg).toContain('shape-rendering="crispEdges"');
    expect((qrToSvgPath(qr, 2).match(/h1v1h-1z/g) ?? []).length).toBe(dark);
    expect(svg).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
  });

  it("rejects unknown levels, invalid masks and oversized text", () => {
    expect(() => encodeQr("x", "Z" as never)).toThrow("Unknown QR error correction level");
    expect(() => encodeQr("x", "M", { mask: 8 })).toThrow("QR mask");
    expect(() => encodeQr("x".repeat(3000), "H")).toThrow("Text too long");
  });
});

const WATERFALL_AMOUNTS = [1n, 2n, 3n, 7n, 9n, 10n, 11n, 99n, 333n, 10_001n, 123_456_789n, 99_999_999_999n];

describe("70/20/10 waterfall rounding invariants", () => {
  it.each(WATERFALL_AMOUNTS.map((a) => [a.toString(), a] as const))("partitions %s stroops with zero dust", (_label, amount) => {
    const { cold, reserve, hot } = partitionStroops(amount);
    expect(cold + reserve + hot).toBe(amount);
    expect(cold).toBe((amount * 7000n) / 10_000n);
    expect(reserve).toBe((amount * 2000n) / 10_000n);
    expect(hot).toBeGreaterThanOrEqual((amount * 1000n) / 10_000n);
    expect(hot - (amount * 1000n) / 10_000n).toBeLessThan(3n);
    for (const part of [cold, reserve, hot]) expect(part).toBeGreaterThanOrEqual(0n);
  });

  it("previews 10 XLM as 7 / 2 / 1 XLM with USD at the live price", () => {
    const p = previewWaterfall("10", 0.1116);
    expect(p.totalStroops).toBe(100_000_000n);
    expect(p.rows.map((r) => [r.bucket, r.bps, r.xlm])).toEqual([
      ["ColdPq", 7000, "7.0000000"],
      ["TaxReserve", 2000, "2.0000000"],
      ["AgentHot", 1000, "1.0000000"],
    ]);
    expect(p.totalUsd).toBeCloseTo(1.116, 10);
    expect(p.rows[0]!.usd).toBeCloseTo(0.7812, 10);
    expect(previewWaterfall("10", null).totalUsd).toBeNull();
    expect(previewWaterfall("10", Number.NaN).rows[2]!.usd).toBeNull();
  });

  it("converts XLM text to stroops exactly and back", () => {
    expect(xlmToStroops("0.0000001")).toBe(1n);
    expect(xlmToStroops("1.5")).toBe(15_000_000n);
    expect(xlmToStroops(2)).toBe(20_000_000n);
    expect(stroopsToXlm(15_000_001n)).toBe("1.5000001");
    expect(stroopsToXlm(-5n)).toBe("-0.0000005");
    for (const bad of ["1.00000001", "-1", "1e3", "", "abc"]) {
      expect(() => xlmToStroops(bad), bad).toThrow("Invalid XLM amount");
    }
  });

  it("rejects zero deposits and splits that do not sum to 10,000 bps", () => {
    expect(() => partitionStroops(0n)).toThrow("greater than 0");
    expect(() => partitionStroops(10n, { coldBps: 7000, reserveBps: 2000, hotBps: 999 })).toThrow("sum to 10,000");
    expect(() => partitionStroops(10n, { coldBps: 7000.5, reserveBps: 1999.5, hotBps: 1000 })).toThrow();
    expect(partitionStroops(10n, { coldBps: 5000, reserveBps: 2000, hotBps: 3000 })).toEqual({ cold: 5n, reserve: 2n, hot: 3n });
    expect(DEFAULT_SPLIT_BPS).toEqual({ coldBps: 7000, reserveBps: 2000, hotBps: 1000 });
  });
});

describe("ML-DSA cross-algorithm and domain rejection", () => {
  const seed = new Uint8Array(32).fill(9);
  const msg = new TextEncoder().encode("parsec domain-separation test message");
  const keys = Object.fromEntries(
    (["ml-dsa-44", "ml-dsa-65", "ml-dsa-87"] as PqAlgorithm[]).map((alg) => [alg, generatePqKeypair(alg, seed)])
  ) as Record<PqAlgorithm, ReturnType<typeof generatePqKeypair>>;

  it("rejects an ML-DSA-44 signature when checked as ML-DSA-65 or ML-DSA-87", () => {
    const sig44 = signPqAction(keys["ml-dsa-44"].secretKey, "ml-dsa-44", msg).signature;
    expect(verifyPqAction(sig44, keys["ml-dsa-44"].publicKey, "ml-dsa-44", msg)).toBe(true);
    expect(verifyPqAction(sig44, keys["ml-dsa-65"].publicKey, "ml-dsa-65", msg)).toBe(false);
    expect(verifyPqAction(sig44, keys["ml-dsa-87"].publicKey, "ml-dsa-87", msg)).toBe(false);
    expect(verifyPqAction(sig44, keys["ml-dsa-44"].publicKey, "ml-dsa-65", msg)).toBe(false);
  });

  it("rejects ML-DSA-65 and ML-DSA-87 signatures under the wrong parameter set or key", () => {
    const sig65 = signPqAction(keys["ml-dsa-65"].secretKey, "ml-dsa-65", msg).signature;
    const sig87 = signPqAction(keys["ml-dsa-87"].secretKey, "ml-dsa-87", msg).signature;
    expect(sig65.length).toBe(PQ_SIZES["ml-dsa-65"].sigBytes);
    expect(sig87.length).toBe(PQ_SIZES["ml-dsa-87"].sigBytes);
    expect(verifyPqAction(sig65, keys["ml-dsa-87"].publicKey, "ml-dsa-87", msg)).toBe(false);
    expect(verifyPqAction(sig87, keys["ml-dsa-65"].publicKey, "ml-dsa-65", msg)).toBe(false);
    const other65 = generatePqKeypair("ml-dsa-65", new Uint8Array(32).fill(10));
    expect(verifyPqAction(sig65, other65.publicKey, "ml-dsa-65", msg)).toBe(false);
  });

  it("rejects signatures made without, or with a different, domain context", () => {
    const sk = keys["ml-dsa-65"].secretKey;
    const pk = keys["ml-dsa-65"].publicKey;
    const noContext = ml_dsa65.sign(msg, sk);
    const wrongContext = ml_dsa65.sign(msg, sk, { context: new TextEncoder().encode("parsec/v2") });
    expect(verifyPqAction(noContext, pk, "ml-dsa-65", msg)).toBe(false);
    expect(verifyPqAction(wrongContext, pk, "ml-dsa-65", msg)).toBe(false);
    expect(ml_dsa65.verify(noContext, msg, pk)).toBe(true);
  });

  it("rejects a tampered message or a truncated signature", () => {
    const signed = signPqAction(keys["ml-dsa-65"].secretKey, "ml-dsa-65", msg);
    const tampered = msg.slice();
    tampered[0] ^= 1;
    expect(verifyPqAction(signed.signature, keys["ml-dsa-65"].publicKey, "ml-dsa-65", tampered)).toBe(false);
    expect(verifyPqAction(signed.signature.slice(1), keys["ml-dsa-65"].publicKey, "ml-dsa-65", msg)).toBe(false);
  });
});

describe("Shared agent discovery catalog", () => {
  it("lists unique snake_case MCP tools with complete input specs", () => {
    const names = PARSEC_MCP_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(
      expect.arrayContaining([
        "parsec_network_status",
        "parsec_decode_muxed_address",
        "parsec_simulate_spend",
        "parsec_verify_p30_auth",
        "parsec_execute_agent_spend",
      ])
    );
    for (const tool of PARSEC_MCP_TOOLS) {
      expect(tool.name).toMatch(/^parsec_[a-z0-9_]+$/);
      expect(tool.description.length).toBeGreaterThan(20);
      // Only the live agent loop submits a transaction; every other tool is read-only.
      expect(tool.mutating).toBe(tool.name === "parsec_execute_agent_spend");
      for (const input of tool.inputs) {
        expect(input.description.length).toBeGreaterThan(5);
        if (input.type === "enum") expect(input.enumValues?.length).toBeGreaterThan(0);
        if (input.required) expect(input.defaultValue).toBeUndefined();
      }
    }
  });

  it("lists unique API endpoints and CLI commands without em or en dashes", () => {
    const keys = PARSEC_API_ENDPOINTS.map((e) => `${e.method} ${e.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(
      expect.arrayContaining([
        "GET /llms.txt",
        "GET /skill.md",
        "GET /.well-known/parsec.json",
        "GET /api/audit-log.csv",
        "POST /api/demo/verify-p30-auth",
      ])
    );
    expect(PARSEC_CLI_COMMANDS.every((c) => c.usage.startsWith("parsec "))).toBe(true);
    const text = JSON.stringify([PARSEC_MCP_TOOLS, PARSEC_API_ENDPOINTS, PARSEC_CLI_COMMANDS]);
    expect(text).not.toMatch(/[\u2013\u2014]/);
  });
});

/** SHA-256 of the "0/1" module rows for `encodeQr(SAMPLE_W_4021, "M")`, cross-checked against an independent encoder. */
const QR_SAMPLE_SHA256 = "c73c7acbab2d5fa6d3601bd6fbbc2df1a811b9b3e59a54d84ae3be710799fac6";
