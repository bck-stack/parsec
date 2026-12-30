import { describe, expect, it } from "vitest";
import { Address, Keypair, SorobanDataBuilder, StrKey, scValToNative } from "@stellar/stellar-sdk";
import { loadRecoveryPayloadModule } from "../../../scripts/lib/load-recovery-payload.mjs";
import {
  PQ_SIZES,
  StreamSession,
  bucketToU32,
  buildAgentPolicyScVal,
  buildPqActionMessage,
  buildPqKeyCommitmentScValStruct,
  buildPqSignatureScVal,
  buildPqWithdrawPayload,
  buildPqWithdrawPayloadHash,
  bytesToHex,
  decodeContractError,
  encodeSubAccountAddress,
  extractCpuInstructions,
  extractTransactionFee,
  findLookalikeAddress,
  generatePqKeypair,
  hexToBytes,
  i128ToBeBytes,
  isValidMuxedContract,
  lookalikeRecipientWarning,
  parseContractErrorCode,
  parseSubAccountAddress,
  pqKeyCommitment,
  prepareVoucherMessage,
  signPqAction,
  signVoucher,
  u64ToBeBytes,
  verifyPqAction,
  verifyVoucher,
} from "../src/index.js";

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
const SAMPLE_CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

describe("@parsec/sdk ML-DSA post-quantum primitives", () => {
  it("generates, signs, and verifies ML-DSA-44 with exact FIPS 204 byte lengths", () => {
    const seed = new Uint8Array(32).fill(1);
    const kp = generatePqKeypair("ml-dsa-44", seed);
    expect(kp.publicKey.length).toBe(1312);
    expect(kp.pkHash.length).toBe(32);

    const msg = new TextEncoder().encode("parsec-mldsa44");
    const signed = signPqAction(kp.secretKey, "ml-dsa-44", msg);
    expect(signed.signature.length).toBe(2420);
    expect(verifyPqAction(signed.signature, kp.publicKey, "ml-dsa-44", msg)).toBe(true);
  });

  it("generates, signs, and verifies ML-DSA-65 with exact FIPS 204 byte lengths", () => {
    const seed = new Uint8Array(32).fill(7);
    const kp = generatePqKeypair("ml-dsa-65", seed);
    expect(kp.publicKey.length).toBe(1952);
    const msg = new TextEncoder().encode("parsec-mldsa65");
    const signed = signPqAction(kp.secretKey, "ml-dsa-65", msg);
    expect(signed.signature.length).toBe(3309);
    expect(signed.durationMs).toBeGreaterThanOrEqual(0);
    expect(verifyPqAction(signed.signature, kp.publicKey, "ml-dsa-65", msg)).toBe(true);
  });

  it("generates, signs, and verifies ML-DSA-87 with exact FIPS 204 byte lengths", () => {
    const seed = new Uint8Array(32).fill(9);
    const kp = generatePqKeypair("ml-dsa-87", seed);
    expect(kp.publicKey.length).toBe(2592);
    const msg = new TextEncoder().encode("parsec-mldsa87");
    const signed = signPqAction(kp.secretKey, "ml-dsa-87", msg);
    expect(signed.signature.length).toBe(4627);
    expect(verifyPqAction(signed.signature, kp.publicKey, "ml-dsa-87", msg)).toBe(true);
  });

  it("produces deterministic keypairs from identical 32-byte seeds", () => {
    const seed = new Uint8Array(32).fill(42);
    const a = generatePqKeypair("ml-dsa-65", seed);
    const b = generatePqKeypair("ml-dsa-65", seed);
    expect(a.pkHashHex).toBe(b.pkHashHex);
    expect(bytesToHex(a.publicKey)).toBe(bytesToHex(b.publicKey));
  });

  it("rejects wrong message on ML-DSA-65 verify", () => {
    const kp = generatePqKeypair("ml-dsa-65", new Uint8Array(32).fill(2));
    const signed = signPqAction(kp.secretKey, "ml-dsa-65", new Uint8Array([1, 2, 3]));
    expect(verifyPqAction(signed.signature, kp.publicKey, "ml-dsa-65", new Uint8Array([1, 2, 4]))).toBe(false);
  });

  it("rejects wrong public key on ML-DSA-65 verify", () => {
    const kp1 = generatePqKeypair("ml-dsa-65", new Uint8Array(32).fill(2));
    const kp2 = generatePqKeypair("ml-dsa-65", new Uint8Array(32).fill(3));
    const msg = new Uint8Array([9, 8, 7]);
    const signed = signPqAction(kp1.secretKey, "ml-dsa-65", msg);
    expect(verifyPqAction(signed.signature, kp2.publicKey, "ml-dsa-65", msg)).toBe(false);
  });

  it("rejects 1-bit flipped signature", () => {
    const kp = generatePqKeypair("ml-dsa-44", new Uint8Array(32).fill(5));
    const msg = new Uint8Array([10, 20, 30]);
    const signed = signPqAction(kp.secretKey, "ml-dsa-44", msg);
    signed.signature[0] = (signed.signature[0] ?? 0) ^ 0x01;
    expect(verifyPqAction(signed.signature, kp.publicKey, "ml-dsa-44", msg)).toBe(false);
  });

  it("throws on non-32-byte seed", () => {
    expect(() => generatePqKeypair("ml-dsa-65", new Uint8Array(16))).toThrow();
  });

  it("computes consistent pqKeyCommitment", () => {
    const kp = generatePqKeypair("ml-dsa-65", new Uint8Array(32).fill(11));
    const c = pqKeyCommitment("ml-dsa-65", kp.publicKey);
    expect(c.paramSet).toBe(65);
    expect(c.pkHashHex).toBe(kp.pkHashHex);
  });

  it("throws on invalid public key length in pqKeyCommitment", () => {
    expect(() => pqKeyCommitment("ml-dsa-65", new Uint8Array(100))).toThrow();
  });

  it("matches PQ_SIZES constants", () => {
    expect(PQ_SIZES["ml-dsa-44"]).toEqual({ paramSet: 44, pkBytes: 1312, sigBytes: 2420, nistCategory: 2 });
    expect(PQ_SIZES["ml-dsa-65"]).toEqual({ paramSet: 65, pkBytes: 1952, sigBytes: 3309, nistCategory: 3 });
    expect(PQ_SIZES["ml-dsa-87"]).toEqual({ paramSet: 87, pkBytes: 2592, sigBytes: 4627, nistCategory: 5 });
  });
});

describe("@parsec/sdk CAP-84 W... muxed contract addresses", () => {
  it("encodes and parses sub-account #4021", () => {
    const w = encodeSubAccountAddress(SAMPLE_CONTRACT, 4021);
    expect(w.startsWith("W")).toBe(true);
    expect(isValidMuxedContract(w)).toBe(true);
    const parsed = parseSubAccountAddress(w);
    expect(parsed.contractId).toBe(SAMPLE_CONTRACT);
    expect(parsed.muxedId).toBe("4021");
  });

  it("encodes and parses sub-account #0", () => {
    const w = encodeSubAccountAddress(SAMPLE_CONTRACT, 0n);
    const parsed = parseSubAccountAddress(w);
    expect(parsed.muxedId).toBe("0");
  });

  it("encodes and parses max u64 sub-account", () => {
    const maxU64 = "18446744073709551615";
    const w = encodeSubAccountAddress(SAMPLE_CONTRACT, maxU64);
    const parsed = parseSubAccountAddress(w);
    expect(parsed.muxedId).toBe(maxU64);
  });

  it("rejects out-of-range u64 muxedId", () => {
    expect(() => encodeSubAccountAddress(SAMPLE_CONTRACT, -1n)).toThrow();
    expect(() => encodeSubAccountAddress(SAMPLE_CONTRACT, 1n << 64n)).toThrow();
  });

  it("rejects non-contract address in encodeSubAccountAddress", () => {
    const gAddr = Keypair.random().publicKey();
    expect(() => encodeSubAccountAddress(gAddr, 1)).toThrow();
  });

  it("returns false for non-W addresses in isValidMuxedContract", () => {
    expect(isValidMuxedContract(SAMPLE_CONTRACT)).toBe(false);
    expect(isValidMuxedContract(Keypair.random().publicKey())).toBe(false);
    expect(isValidMuxedContract("invalid")).toBe(false);
  });

  it("throws in parseSubAccountAddress for C... address", () => {
    expect(() => parseSubAccountAddress(SAMPLE_CONTRACT)).toThrow();
  });
});

describe("@parsec/sdk MPP streaming vouchers", () => {
  const edSeed = new Uint8Array(32).fill(0x11);
  const edKp = Keypair.fromRawEd25519Seed(Buffer.from(edSeed));
  const edPk = new Uint8Array(StrKey.decodeEd25519PublicKey(edKp.publicKey()));

  it("builds deterministic voucher preimages", () => {
    const a = prepareVoucherMessage({
      networkPassphrase: TESTNET_PASSPHRASE,
      contractId: SAMPLE_CONTRACT,
      channelId: 1n,
      cumulativeAmount: 100_000n,
      seq: 1n,
    });
    const b = prepareVoucherMessage({
      networkPassphrase: TESTNET_PASSPHRASE,
      contractId: SAMPLE_CONTRACT,
      channelId: 1n,
      cumulativeAmount: 100_000n,
      seq: 1n,
    });
    expect(bytesToHex(a)).toBe(bytesToHex(b));
  });

  it("changes voucher preimage when seq, channelId, or amount changes", () => {
    const base = prepareVoucherMessage({
      networkPassphrase: TESTNET_PASSPHRASE,
      contractId: SAMPLE_CONTRACT,
      channelId: 1,
      cumulativeAmount: 100n,
      seq: 1,
    });
    const diffSeq = prepareVoucherMessage({
      networkPassphrase: TESTNET_PASSPHRASE,
      contractId: SAMPLE_CONTRACT,
      channelId: 1,
      cumulativeAmount: 100n,
      seq: 2,
    });
    const diffChan = prepareVoucherMessage({
      networkPassphrase: TESTNET_PASSPHRASE,
      contractId: SAMPLE_CONTRACT,
      channelId: 2,
      cumulativeAmount: 100n,
      seq: 1,
    });
    const diffAmt = prepareVoucherMessage({
      networkPassphrase: TESTNET_PASSPHRASE,
      contractId: SAMPLE_CONTRACT,
      channelId: 1,
      cumulativeAmount: 101n,
      seq: 1,
    });
    expect(bytesToHex(base)).not.toBe(bytesToHex(diffSeq));
    expect(bytesToHex(base)).not.toBe(bytesToHex(diffChan));
    expect(bytesToHex(base)).not.toBe(bytesToHex(diffAmt));
  });

  it("signs and verifies Ed25519 voucher", () => {
    const msg = prepareVoucherMessage({
      networkPassphrase: TESTNET_PASSPHRASE,
      contractId: SAMPLE_CONTRACT,
      channelId: 7,
      cumulativeAmount: 5_000_000n,
      seq: 3,
    });
    const sig = signVoucher(edSeed, msg);
    expect(sig.length).toBe(64);
    expect(verifyVoucher(edPk, msg, sig)).toBe(true);
  });

  it("rejects tampered voucher message", () => {
    const msg = prepareVoucherMessage({
      networkPassphrase: TESTNET_PASSPHRASE,
      contractId: SAMPLE_CONTRACT,
      channelId: 7,
      cumulativeAmount: 5_000_000n,
      seq: 3,
    });
    const sig = signVoucher(edSeed, msg);
    const tampered = new Uint8Array(msg);
    tampered[tampered.length - 1] ^= 0xff;
    expect(verifyVoucher(edPk, tampered, sig)).toBe(false);
  });

  it("tracks monotonic seq and cumulative stroops in StreamSession", () => {
    const session = new StreamSession({
      networkPassphrase: TESTNET_PASSPHRASE,
      contractId: SAMPLE_CONTRACT,
      channelId: 1,
      rateStroopsPerToken: 2_500,
      ed25519Seed32: edSeed,
    });
    const t1 = session.issueNextTokenVoucher(1);
    const t2 = session.issueNextTokenVoucher(1);
    const t3 = session.issueNextTokenVoucher(3);
    expect(t1.seq).toBe(1);
    expect(t1.cumulativeStroops).toBe("2500");
    expect(t2.seq).toBe(2);
    expect(t2.cumulativeStroops).toBe("5000");
    expect(t3.seq).toBe(3);
    expect(t3.tokensStreamed).toBe(5);
    expect(t3.cumulativeStroops).toBe("12500");
    expect(t3.voucherSigHex.length).toBe(128);
  });

  it("throws when issuing zero or negative tokens", () => {
    const session = new StreamSession({
      networkPassphrase: TESTNET_PASSPHRASE,
      contractId: SAMPLE_CONTRACT,
      channelId: 1,
      rateStroopsPerToken: 100,
      ed25519Seed32: edSeed,
    });
    expect(() => session.issueNextTokenVoucher(0)).toThrow();
    expect(() => session.issueNextTokenVoucher(-1)).toThrow();
  });
});

describe("@parsec/sdk helpers and Soroban ScVal builders", () => {
  it("builds domain-separated action messages bound to nonce and contract", () => {
    const hash = new Uint8Array(32).fill(0xaa);
    const m1 = buildPqActionMessage({
      networkPassphrase: TESTNET_PASSPHRASE,
      contractId: SAMPLE_CONTRACT,
      actionTag: "fleet_lock",
      nonce: 0,
      payloadHash: hash,
    });
    const m2 = buildPqActionMessage({
      networkPassphrase: TESTNET_PASSPHRASE,
      contractId: SAMPLE_CONTRACT,
      actionTag: "fleet_lock",
      nonce: 1,
      payloadHash: hash,
    });
    expect(bytesToHex(m1)).not.toBe(bytesToHex(m2));
  });

  it("throws on non-32-byte payloadHash", () => {
    expect(() =>
      buildPqActionMessage({
        networkPassphrase: TESTNET_PASSPHRASE,
        contractId: SAMPLE_CONTRACT,
        actionTag: "x",
        nonce: 0,
        payloadHash: new Uint8Array(10),
      })
    ).toThrow();
  });

  it("round-trips hexToBytes and bytesToHex", () => {
    const raw = new Uint8Array([0, 15, 16, 255]);
    const hex = bytesToHex(raw);
    expect(hex).toBe("000f10ff");
    expect(Array.from(hexToBytes("0x" + hex))).toEqual([0, 15, 16, 255]);
  });

  it("rejects invalid hex strings", () => {
    expect(() => hexToBytes("abc")).toThrow();
    expect(() => hexToBytes("zzzz")).toThrow();
  });

  it("encodes u64 and i128 big-endian bytes accurately", () => {
    expect(bytesToHex(u64ToBeBytes(258))).toBe("0000000000000102");
    expect(bytesToHex(i128ToBeBytes(1n))).toBe("00000000000000000000000000000001");
    expect(bytesToHex(i128ToBeBytes(-1n))).toBe("ffffffffffffffffffffffffffffffff");
  });

  it("builds valid ScVal structs for PqSignaturePayload and PqKeyCommitment", () => {
    const sigVal = buildPqSignatureScVal(new Uint8Array(4), new Uint8Array(8));
    expect(sigVal.toXDR().length).toBeGreaterThan(0);
    const commVal = buildPqKeyCommitmentScValStruct("ml-dsa-65", new Uint8Array(32));
    expect(commVal.toXDR().length).toBeGreaterThan(0);
  });

  it("extracts CPU instructions from simulation response", () => {
    expect(extractCpuInstructions({ cost: { cpuInsns: "2741234" } } as never)).toBe(2741234);
    expect(extractCpuInstructions({} as never)).toBe(0);
  });

  it("extracts non-zero CPU instructions from real Protocol 30 SorobanTransactionData", () => {
    const builder = new SorobanDataBuilder().setResources(3_142_000, 1_024, 2_048);
    const sim = { transactionData: builder, minResourceFee: "98765" };
    const insns = extractCpuInstructions(sim as never);
    expect(insns).toBe(3_142_000);
    expect(insns).toBeGreaterThan(0);

    // Also accepts an already-built xdr.SorobanTransactionData
    const built = new SorobanDataBuilder().setResources(2_740_001, 0, 0).build();
    expect(extractCpuInstructions({ transactionData: built } as never)).toBe(2_740_001);

    // transactionData wins over the legacy cost field
    expect(
      extractCpuInstructions({ transactionData: builder, cost: { cpuInsns: "1" } } as never)
    ).toBe(3_142_000);
    expect(extractTransactionFee(sim as never)).toBe("98765");
    expect(extractTransactionFee({} as never)).toBe("0");
  });

  it("decodes Soroban contract error codes to exact Rust enum names", () => {
    expect(parseContractErrorCode("HostError: Error(Contract, #13)\nEvent log")).toBe(13);
    expect(parseContractErrorCode("HostError: Error(Auth, InvalidAction)")).toBeUndefined();
    expect(decodeContractError(13, "TreasuryError").qualifiedName).toBe(
      "TreasuryError::PerTxCapExceeded"
    );
    expect(decodeContractError(10, "TreasuryError").qualifiedName).toBe(
      "TreasuryError::RecipientNotAllowlisted"
    );
    expect(decodeContractError(4, "GuardError").qualifiedName).toBe(
      "GuardError::InsufficientQuorum"
    );
    expect(decodeContractError(100, "TreasuryError").qualifiedName).toBe(
      "LockdownError::FleetEmergencyLockdown"
    );
    expect(decodeContractError(6, "ChannelError").name).toBe("InvalidSequence");
    expect(decodeContractError(999, "GuardError").domain).toBe("Unknown");
  });

  it("warns when a refused unlisted recipient shares the first 4 and last 4 characters with an approved address", () => {
    const supplier = "GABC222222222222222222222222222222222222222222222222XYZ9";
    const poison = "GABC999999999999999999999999999999999999999999999999XYZ9";
    const unrelated = "GDEF999999999999999999999999999999999999999999999999ABCD";
    expect(findLookalikeAddress(poison, [supplier])).toBe(supplier);
    expect(lookalikeRecipientWarning(poison, [supplier])).toBe(
      "This looks like your supplier, but it is another address."
    );
    expect(lookalikeRecipientWarning(supplier, [supplier])).toBeNull();
    expect(lookalikeRecipientWarning(unrelated, [supplier])).toBeNull();
  });

  it("builds the canonical sorted AgentPolicy ScMap", () => {
    const agent = Keypair.random().publicKey();
    const val = buildAgentPolicyScVal({
      agent,
      dailyUsdCapE7: 50_000_000n,
      perTxUsdCapE7: 10_000_000n,
      minIntervalSecs: 0n,
      allowlist: [agent],
      expiresAt: 1_900_000_000n,
      revoked: false,
    });
    const keys = (val.type === "scvMap" ? val.map ?? [] : []).map((e) =>
      String(scValToNative(e.key))
    );
    expect(keys).toEqual([...keys].sort());
    expect(keys).toEqual([
      "agent",
      "allowlist",
      "daily_usd_cap_e7",
      "expires_at",
      "hidden",
      "key_signs",
      "min_interval_secs",
      "per_tx_usd_cap_e7",
      "revoked",
    ]);
  });
});

describe("@parsec/sdk pq_withdraw payload parity (Rust to_xdr layout)", () => {
  const G_RECIPIENT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey();

  it("serializes recipient/token as full ScVal::Address and bucket as ScVal::U32", () => {
    const raw = buildPqWithdrawPayload({
      recipient: G_RECIPIENT,
      tokenId: SAMPLE_CONTRACT,
      bucket: "TaxReserve",
      amountStroops: 1_000_000n,
    });
    const toXdr = new Uint8Array(Address.fromString(G_RECIPIENT).toScVal().toXDR());
    const tokenXdr = new Uint8Array(Address.fromString(SAMPLE_CONTRACT).toScVal().toXDR());
    // ScVal::Address(Account) = 4 (ScValType) + 4 (ScAddressType) + 4 (PublicKeyType) + 32
    expect(toXdr.length).toBe(44);
    // ScVal::Address(Contract) = 4 + 4 + 32
    expect(tokenXdr.length).toBe(40);
    expect(raw.length).toBe(44 + 40 + 8 + 16);
    expect(bytesToHex(raw.slice(0, 44))).toBe(bytesToHex(toXdr));
    expect(bytesToHex(raw.slice(44, 84))).toBe(bytesToHex(tokenXdr));
    // ScValType::U32 = 3, value 1
    expect(bytesToHex(raw.slice(84, 92))).toBe("0000000300000001");
    expect(bytesToHex(raw.slice(92))).toBe(bytesToHex(i128ToBeBytes(1_000_000n)));
    expect(buildPqWithdrawPayloadHash({
      recipient: G_RECIPIENT,
      tokenId: SAMPLE_CONTRACT,
      bucket: "TaxReserve",
      amountStroops: 1_000_000n,
    }).length).toBe(32);
  });

  it("maps buckets to #[repr(u32)] discriminants", () => {
    expect(bucketToU32("ColdPq")).toBe(0);
    expect(bucketToU32("TaxReserve")).toBe(1);
    expect(bucketToU32("AgentHot")).toBe(2);
    expect(() => bucketToU32("Nope" as never)).toThrow();
  });

  it("matches the standalone offline recovery signer byte-for-byte", async () => {
    const recovery = (await loadRecoveryPayloadModule()) as {
      buildPqWithdrawPayloadHash: typeof buildPqWithdrawPayloadHash;
      buildPqActionMessage: (p: {
        networkPassphrase: string;
        contractId: string;
        actionTag: string;
        nonce: bigint;
        payloadHash: Uint8Array;
      }) => Uint8Array;
      signAction: (o: Record<string, unknown>) => { payloadHashHex: string; invokeArgs: string[]; cliCommand: string };
    };
    const wRecipient = encodeSubAccountAddress(SAMPLE_CONTRACT, 4021);
    for (const recipient of [G_RECIPIENT, SAMPLE_CONTRACT, wRecipient]) {
      for (const bucket of ["ColdPq", "TaxReserve", "AgentHot"] as const) {
        const params = { recipient, tokenId: SAMPLE_CONTRACT, bucket, amountStroops: 1_000_000n };
        expect(bytesToHex(recovery.buildPqWithdrawPayloadHash(params))).toBe(
          bytesToHex(buildPqWithdrawPayloadHash(params))
        );
      }
    }
    const payloadHash = buildPqWithdrawPayloadHash({
      recipient: G_RECIPIENT,
      tokenId: SAMPLE_CONTRACT,
      bucket: "ColdPq",
      amountStroops: 5n,
    });
    const msgParams = {
      networkPassphrase: TESTNET_PASSPHRASE,
      contractId: SAMPLE_CONTRACT,
      actionTag: "withdraw",
      nonce: 7n,
      payloadHash,
    };
    expect(bytesToHex(recovery.buildPqActionMessage(msgParams))).toBe(
      bytesToHex(buildPqActionMessage(msgParams))
    );

    const signed = recovery.signAction({
      seedHex: "07".repeat(32),
      alg: "ml-dsa-65",
      action: "withdraw",
      vaultId: SAMPLE_CONTRACT,
      nonce: "7",
      recipient: G_RECIPIENT,
      tokenId: SAMPLE_CONTRACT,
      bucket: "AgentHot",
      amountStroops: "5",
      networkPassphrase: TESTNET_PASSPHRASE,
    });
    const bucketIdx = signed.invokeArgs.indexOf("--bucket");
    expect(signed.invokeArgs[bucketIdx + 1]).toBe("2");
    expect(signed.cliCommand).toContain("--network testnet");

    // The command names the network that was signed for, and a hash may come with 0x.
    const detached = recovery.signAction({ seedHex: "07".repeat(32), alg: "ml-dsa-65", action: "detach", vaultId: SAMPLE_CONTRACT, nonce: "7", pinnedWasmHash: `0x${"ab".repeat(32)}`, networkPassphrase: "Standalone Network ; February 2017" });
    expect(detached.cliCommand).toContain('--network-passphrase "Standalone Network ; February 2017"');
    expect(detached.cliCommand).not.toContain("--network testnet");
    expect(detached.invokeArgs[2]).toBe("ab".repeat(32));

    expect(recovery.validVaultParam(`?vault=${SAMPLE_CONTRACT}`)).toBe(SAMPLE_CONTRACT);
    expect(recovery.validVaultParam("?vault=<script>alert(1)</script>")).toBeNull();
    expect(recovery.validVaultParam(`?vault=C${"A".repeat(55)}`)).toBeNull();
    expect(recovery.validVaultParam(`?vault=${G_RECIPIENT}`)).toBeNull();
  }, 30_000);
});
