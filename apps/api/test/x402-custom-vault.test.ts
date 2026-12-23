import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { Address, Keypair, buildWithDelegatesEntry, authorizeEntry, xdr } from "@stellar/stellar-sdk";
import {
  buildCustomVaultGovernanceMessages,
  bytesToHex,
  computeDeployedContractId,
  generatePqKeypair,
  signPqAction,
} from "@parsec/sdk";
import { createApp } from "../src/app.js";
import type { ApiConfig } from "../src/config.js";
import type { ParsecRelay } from "../src/relay.js";
import {
  type ParsecX402Facilitator,
  buildX402Requirements,
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
  validateCap71AuthEntries,
} from "../src/x402.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const MERCHANT = Keypair.random().publicKey();
const X402_VAULT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const FEE_PAYER = Keypair.random();

const CONFIG: ApiConfig = {
  port: 8787,
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: PASSPHRASE,
  feePayerSecret: FEE_PAYER.secret(),
  mppEd25519SeedHex: "",
  recoveryHtmlPath: "/nonexistent/parsec-recovery.html",
  deployment: {
    network: "testnet",
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: PASSPHRASE,
    sponsorPublicKey: FEE_PAYER.publicKey(),
    merchantPublicKey: MERCHANT,
    contracts: {
      priceGuardId: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
      fleetManagerId: XLM_SAC,
      channelId: XLM_SAC,
      treasuryVaults: ["CTREASURY1"],
      x402VaultId: X402_VAULT,
      xlmSacId: XLM_SAC,
      usdcSacId: X402_VAULT,
      reflectorOracleId: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
    },
    wasmHashes: { priceGuard: "", treasury: "ab".repeat(32), lockdown: "", channel: "", fleetManager: "" },
    sampleMuxedAddress: "",
    activeChannelId: "1",
    recentTxs: [],
  },
};

const BUCKETS = { cold_pq: "7000000", tax_reserve: "2000000", agent_hot: "1000000", total_tracked: "10000000" };

function relay(overrides: Partial<ParsecRelay> = {}): ParsecRelay {
  return {
    getState: vi.fn(async () => ({})),
    getChannelCursor: vi.fn(async () => null),
    getXlmPriceUsd: vi.fn(async () => null),
    getVaultBuckets: vi.fn(async () => BUCKETS),
    ...overrides,
  } as unknown as ParsecRelay;
}

function facilitator(over: Partial<ParsecX402Facilitator> = {}): ParsecX402Facilitator {
  return {
    verify: vi.fn(async () => ({ isValid: true, payer: X402_VAULT })),
    settle: vi.fn(async () => ({ success: true, transaction: "cd".repeat(32), network: "stellar:testnet", payer: X402_VAULT })),
    getExtra: () => ({ areFeesSponsored: true }),
    explainSimulationFailure: vi.fn(async () => null),
    ...over,
  } as ParsecX402Facilitator;
}

async function signedHeader(units = 1, overrides: Record<string, unknown> = {}) {
  const requirements = await buildX402Requirements({ xlmSacId: XLM_SAC, payTo: MERCHANT, units, vaultHint: X402_VAULT });
  return encodePaymentSignatureHeader({
    x402Version: 2,
    accepted: { ...requirements, ...overrides },
    payload: { transaction: "AAAA" },
  });
}

describe("x402 v2 agent-service (POST /api/x402/agent-service)", () => {
  it("answers 402 with a PAYMENT-REQUIRED header for 0.05 XLM to the independent merchant", async () => {
    const app = createApp({ config: CONFIG, relay: relay(), x402Facilitator: facilitator() });
    const res = await request(app).post("/api/x402/agent-service").send({});
    expect(res.status).toBe(402);
    const required = decodePaymentRequiredHeader(res.headers["payment-required"]!);
    expect(required.x402Version).toBe(2);
    expect(required.accepts[0]).toMatchObject({
      scheme: "exact",
      network: "stellar:testnet",
      asset: XLM_SAC,
      amount: "500000",
      payTo: MERCHANT,
      extra: { areFeesSponsored: true, parsecVault: X402_VAULT },
    });
    expect(res.body.accepts[0].payTo).toBe(MERCHANT);
    const big = await request(app).post("/api/x402/agent-service").send({ units: 400 });
    expect(decodePaymentRequiredHeader(big.headers["payment-required"]!).accepts[0]!.amount).toBe("200000000");
  });

  it("verifies and settles a matching payment and returns PAYMENT-RESPONSE", async () => {
    const fac = facilitator();
    const app = createApp({ config: CONFIG, relay: relay(), x402Facilitator: fac });
    const res = await request(app)
      .post("/api/x402/agent-service")
      .set("PAYMENT-SIGNATURE", await signedHeader())
      .send({ prompt: "hi" });
    expect(res.status).toBe(200);
    expect(res.body.payment).toMatchObject({ payTo: MERCHANT, amountStroops: "500000", txHash: "cd".repeat(32) });
    expect(res.body.buckets.after).toEqual(BUCKETS);
    expect(decodePaymentResponseHeader(res.headers["payment-response"]!)).toMatchObject({ success: true });
    expect(fac.verify).toHaveBeenCalledTimes(1);
    expect(fac.settle).toHaveBeenCalledTimes(1);
  });

  it("refuses a payload that does not match the requirements before touching the facilitator", async () => {
    const fac = facilitator();
    const app = createApp({ config: CONFIG, relay: relay(), x402Facilitator: fac });
    const attacker = Keypair.random().publicKey();
    const res = await request(app)
      .post("/api/x402/agent-service")
      .set("PAYMENT-SIGNATURE", await signedHeader(1, { payTo: attacker }))
      .send({});
    expect(res.status).toBe(402);
    expect(res.body.error).toMatch(/does not match/);
    expect(fac.verify).not.toHaveBeenCalled();
    const garbage = await request(app).post("/api/x402/agent-service").set("PAYMENT-SIGNATURE", "%%%").send({});
    expect(garbage.status).toBe(402);
  });

  it("reports the on-chain block when the vault's __check_auth rejects the payment", async () => {
    const fac = facilitator({
      verify: vi.fn(async () => ({ isValid: false, invalidReason: "invalid_exact_stellar_payload_simulation_failed", payer: X402_VAULT })),
      explainSimulationFailure: vi.fn(async () => ({ code: 13, name: "PerTxCapExceeded", qualifiedName: "TreasuryError::PerTxCapExceeded", firstLine: "HostError" })),
    });
    const app = createApp({ config: CONFIG, relay: relay(), x402Facilitator: fac });
    const res = await request(app)
      .post("/api/x402/agent-service")
      .set("PAYMENT-SIGNATURE", await signedHeader(400))
      .send({ units: 400 });
    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({ blockedOnChain: true, contractError: { code: 13 } });
    expect(fac.settle).not.toHaveBeenCalled();
  });

  it("returns 503 for settlement without a facilitator and when no merchant is configured", async () => {
    const app = createApp({ config: CONFIG, relay: relay(), x402Facilitator: null });
    const res = await request(app).post("/api/x402/agent-service").set("PAYMENT-SIGNATURE", await signedHeader()).send({});
    expect(res.status).toBe(503);
    const noMerchant = createApp({
      config: { ...CONFIG, deployment: { ...CONFIG.deployment, merchantPublicKey: undefined } },
      relay: relay(),
      x402Facilitator: null,
    });
    expect((await request(noMerchant).post("/api/x402/agent-service").send({})).status).toBe(503);
  });
});

describe("CAP-71 auth-entry check of the x402 facilitator", () => {
  const vault = X402_VAULT;
  const agent = Keypair.random();
  function baseEntry(): xdr.SorobanAuthorizationEntry {
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: Address.fromString(vault).toScAddress(),
          nonce: xdr.Int64.fromString("7"),
          signatureExpirationLedger: 100,
          signature: xdr.ScVal.scvVoid(),
        })
      ),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({ contractAddress: Address.fromString(XLM_SAC).toScAddress(), functionName: "transfer", args: [] })
        ),
        subInvocations: [],
      }),
    });
  }
  const facilitatorSet = new Set([FEE_PAYER.publicKey()]);

  it("accepts a vault entry whose CAP-71 delegate signed", async () => {
    const wd = buildWithDelegatesEntry({ entry: baseEntry(), validUntilLedgerSeq: 100, delegates: [{ address: agent.publicKey() }] });
    const signed = await authorizeEntry(wd, agent, 100, PASSPHRASE, agent.publicKey());
    expect(validateCap71AuthEntries({ auth: [signed], facilitatorAddresses: facilitatorSet, fromAddress: vault, maxLedger: 100 })).toBeUndefined();
  });

  it("rejects unsigned delegates, an unsigned vault, far expirations and facilitator delegates", async () => {
    const unsignedDelegate = buildWithDelegatesEntry({ entry: baseEntry(), validUntilLedgerSeq: 100, delegates: [{ address: agent.publicKey() }] });
    expect(
      validateCap71AuthEntries({ auth: [unsignedDelegate], facilitatorAddresses: facilitatorSet, fromAddress: vault, maxLedger: 100 })?.invalidReason
    ).toBe("invalid_exact_stellar_payload_unexpected_pending_signatures");
    expect(
      validateCap71AuthEntries({ auth: [baseEntry()], facilitatorAddresses: facilitatorSet, fromAddress: vault, maxLedger: 100 })?.invalidReason
    ).toBe("invalid_exact_stellar_payload_unexpected_pending_signatures");
    const wd = buildWithDelegatesEntry({ entry: baseEntry(), validUntilLedgerSeq: 100, delegates: [{ address: agent.publicKey() }] });
    const signed = await authorizeEntry(wd, agent, 100, PASSPHRASE, agent.publicKey());
    expect(
      validateCap71AuthEntries({ auth: [signed], facilitatorAddresses: facilitatorSet, fromAddress: vault, maxLedger: 50 })?.invalidReason
    ).toBe("invalid_exact_stellar_signature_expiration_too_far");
    const viaFacilitator = buildWithDelegatesEntry({ entry: baseEntry(), validUntilLedgerSeq: 100, delegates: [{ address: FEE_PAYER.publicKey() }] });
    const facSigned = await authorizeEntry(viaFacilitator, FEE_PAYER, 100, PASSPHRASE, FEE_PAYER.publicKey());
    expect(
      validateCap71AuthEntries({ auth: [facSigned], facilitatorAddresses: facilitatorSet, fromAddress: vault, maxLedger: 100 })?.invalidReason
    ).toBe("invalid_exact_stellar_payload_facilitator_in_auth");
    expect(
      validateCap71AuthEntries({ auth: [signed], facilitatorAddresses: facilitatorSet, fromAddress: Keypair.random().publicKey(), maxLedger: 100 })?.invalidReason
    ).toBe("invalid_exact_stellar_payload_missing_payer_signature");
  });
});

describe("Deploy Your Own Vault (POST /api/vaults/deploy-custom)", () => {
  const guardian = generatePqKeypair("ml-dsa-65");
  const agent = Keypair.random().publicKey();
  const recipient = Keypair.random().publicKey();

  function signedBody(overrides: Record<string, unknown> = {}) {
    const salt = new Uint8Array(32).map((_, i) => i + 1);
    const contractId = computeDeployedContractId({ deployer: FEE_PAYER.publicKey(), salt, networkPassphrase: PASSPHRASE });
    const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
    const policy = {
      agent,
      dailyUsdCapE7: 50_000_000n,
      perTxUsdCapE7: 10_000_000n,
      minIntervalSecs: 0n,
      allowlist: [recipient],
      expiresAt,
      revoked: false,
    };
    const msgs = buildCustomVaultGovernanceMessages({ networkPassphrase: PASSPHRASE, contractId, policy, xlmSacId: XLM_SAC });
    return {
      saltHex: bytesToHex(salt),
      contractId,
      guardianPublicKeyHex: bytesToHex(guardian.publicKey),
      perTxUsd: 1,
      dailyUsd: 5,
      agent,
      allowlist: [recipient],
      expiresAt: expiresAt.toString(),
      setAgentSigHex: bytesToHex(signPqAction(guardian.secretKey, "ml-dsa-65", msgs.setAgentMessage).signature),
      registerTokenSigHex: bytesToHex(signPqAction(guardian.secretKey, "ml-dsa-65", msgs.registerTokenMessage).signature),
      ...overrides,
    };
  }

  it("publishes the deploy parameters", async () => {
    const app = createApp({ config: CONFIG, relay: relay({ deployCustomVault: vi.fn() } as Partial<ParsecRelay>) });
    const res = await request(app).get("/api/vaults/deploy-custom");
    expect(res.body).toMatchObject({ deployer: FEE_PAYER.publicKey(), xlmSacId: XLM_SAC, guardianAlgorithm: "ml-dsa-65", enabled: true });
  });

  it("verifies the visitor's ML-DSA-65 signatures off-chain, then deploys", async () => {
    const deployCustomVault = vi.fn(async (p: { expectedContractId: string }) => ({
      contractId: p.expectedContractId,
      explorerUrl: "",
      executable: "contractExecutableWasm" as const,
      wasmHash: "ab".repeat(32),
      txs: [{ label: "createCustomContract", txHash: "ef".repeat(32), explorerUrl: "" }],
    }));
    const app = createApp({ config: CONFIG, relay: relay({ deployCustomVault } as Partial<ParsecRelay>) });
    const body = signedBody();
    const res = await request(app).post("/api/vaults/deploy-custom").send(body);
    expect(res.status).toBe(201);
    expect(res.body.contractId).toBe(body.contractId);
    expect(res.body.guardianPkHashHex).toBe(guardian.pkHashHex);
    const call = deployCustomVault.mock.calls[0]![0] as unknown as { policy: { perTxUsdCapE7: bigint }; guardianPkHashHex: string };
    expect(call.policy.perTxUsdCapE7).toBe(10_000_000n);
    expect(call.guardianPkHashHex).toBe(guardian.pkHashHex);
  });

  it("rejects forged signatures, wrong contract IDs, bad caps and then rate-limits", async () => {
    const deployCustomVault = vi.fn(async (p: { expectedContractId: string }) => ({
      contractId: p.expectedContractId,
      explorerUrl: "",
      executable: "contractExecutableWasm" as const,
      wasmHash: "",
      txs: [],
    }));
    const app = createApp({
      config: CONFIG,
      relay: relay({ deployCustomVault } as Partial<ParsecRelay>),
      customVaultLimits: { perIpPerHour: 1, globalPerDay: 10 },
    });
    const good = signedBody();
    const forged = { ...good, perTxUsd: 2 }; // signatures cover a $1 policy
    expect((await request(app).post("/api/vaults/deploy-custom").send(forged)).status).toBe(401);
    expect((await request(app).post("/api/vaults/deploy-custom").send({ ...good, contractId: X402_VAULT })).status).toBe(400);
    expect((await request(app).post("/api/vaults/deploy-custom").send({ ...good, perTxUsd: 500 })).status).toBe(400);
    expect((await request(app).post("/api/vaults/deploy-custom").send({ ...good, dailyUsd: 0.5 })).status).toBe(400);
    expect(deployCustomVault).not.toHaveBeenCalled();
    expect((await request(app).post("/api/vaults/deploy-custom").send(good)).status).toBe(201);
    expect((await request(app).post("/api/vaults/deploy-custom").send(good)).status).toBe(429);
  });

  it("returns 503 when no fee payer is configured", async () => {
    const app = createApp({ config: { ...CONFIG, feePayerSecret: "" }, relay: relay({ deployCustomVault: vi.fn() } as Partial<ParsecRelay>) });
    expect((await request(app).post("/api/vaults/deploy-custom").send(signedBody())).status).toBe(503);
  });
});
