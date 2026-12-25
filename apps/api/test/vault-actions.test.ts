import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { Keypair } from "@stellar/stellar-sdk";
import { type VaultAction, buildVaultAction, bytesToHex, generatePqKeypair, signPqAction } from "@parsec/sdk";
import type { ApiConfig } from "../src/config.js";
import type { ParsecRelay } from "../src/relay.js";
import { registerVaultRoutes } from "../src/vault-routes.js";

const NETWORK = "Test SDF Network ; September 2015";
const VAULT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PAYEE = Keypair.random().publicKey();
const guardian = generatePqKeypair("ml-dsa-65");
const stranger = generatePqKeypair("ml-dsa-65");
const EXPIRES = String(Math.floor(Date.now() / 1000) + 86_400);

function setup(over: Partial<ParsecRelay> = {}) {
  const submitVaultAction = vi.fn(async () => ({ txHash: "ab".repeat(32), explorerUrl: "https://stellar.expert/x", cpuInstructions: 1 }));
  const relay = { readVaultGuardian: vi.fn(async () => ({ pkHashHex: guardian.pkHashHex, nonce: "2" })), submitVaultAction, ...over } as unknown as ParsecRelay;
  const config = {
    networkPassphrase: NETWORK,
    feePayerSecret: Keypair.random().secret(),
    deployment: { contracts: { priceGuardId: XLM_SAC, xlmSacId: XLM_SAC, usdcSacId: VAULT }, wasmHashes: { treasury: "ab" } },
  } as unknown as ApiConfig;
  const app = express();
  app.use(express.json());
  registerVaultRoutes(app, { config, relay, rateLimit: (_q, _s, next) => next(), recordSession: vi.fn() });
  const order = (sent: object, action: VaultAction, opts: { nonce?: string; key?: typeof guardian } = {}) => {
    const { nonce = "2", key = guardian } = opts;
    const { message } = buildVaultAction({ networkPassphrase: NETWORK, contractId: VAULT, nonce: BigInt(nonce), action });
    return request(app).post(`/api/vaults/custom/${VAULT}/actions`).send({
      nonce,
      guardianPublicKeyHex: bytesToHex(key.publicKey),
      signatureHex: bytesToHex(signPqAction(key.secretKey, "ml-dsa-65", message).signature),
      action: sent,
    });
  };
  return { order, submitVaultAction };
}

describe("POST /api/vaults/custom/:contractId/actions", () => {
  it("submits a freeze signed by the vault's guardian and answers the next nonce", async () => {
    const { order, submitVaultAction } = setup();
    const res = await order({ type: "freeze" }, { type: "freeze" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ method: "pq_activate_lockdown", nextNonce: "3", txHash: "ab".repeat(32) });
    expect(submitVaultAction).toHaveBeenCalledOnce();
  });

  it("submits new limits and a withdrawal with the arguments that were signed", async () => {
    const { order, submitVaultAction } = setup();
    const policy = { agent: PAYEE, dailyUsdCapE7: 10_000_000n, perTxUsdCapE7: 5_000_000n, minIntervalSecs: 0n, allowlist: [PAYEE], expiresAt: BigInt(EXPIRES), revoked: false, keySigns: true };
    const limits = { type: "set_limits", perTxUsd: 0.5, dailyUsd: 1, agent: PAYEE, allowlist: [PAYEE], expiresAt: EXPIRES };
    expect((await order(limits, { type: "set_limits", policy })).status).toBe(200);
    const out = { to: PAYEE, bucket: "ColdPq", amountStroops: "140000000" } as const;
    expect((await order({ type: "withdraw", ...out }, { type: "withdraw", ...out, tokenId: XLM_SAC, amountStroops: 140_000_000n })).status).toBe(200);
    expect(submitVaultAction).toHaveBeenCalledTimes(2);
  });

  it("submits a one-time approval, sub-account rules and a USDC withdrawal", async () => {
    const { order, submitVaultAction } = setup();
    const validUntil = EXPIRES;
    const approve = { agent: PAYEE, to: PAYEE, amountStroops: "10000000", validUntil };
    const payment = { agent: PAYEE, to: PAYEE, tokenId: XLM_SAC, amountStroops: 10_000_000n, validUntil: BigInt(validUntil) };
    expect((await order({ type: "approve_payment", ...approve }, { type: "approve_payment", payment })).body.method).toBe("pq_approve_payment");
    // The same signature does not approve the amount in another token.
    expect((await order({ type: "approve_payment", ...approve, asset: "USDC" }, { type: "approve_payment", payment })).status).toBe(401);
    const ids = { type: "set_payee_ids", agent: PAYEE, payee: PAYEE } as const;
    expect((await order({ ...ids, ids: ["77"] }, { ...ids, ids: [77n] })).body.method).toBe("pq_set_payee_ids");
    const out = { to: PAYEE, bucket: "ColdPq", amountStroops: "5" } as const;
    expect((await order({ type: "withdraw", asset: "USDC", ...out }, { type: "withdraw", ...out, tokenId: VAULT, amountStroops: 5n })).status).toBe(200);
    const reward = { type: "leak_reward", agent: PAYEE } as const;
    expect((await order({ ...reward, amountStroops: "0" }, { ...reward, tokenId: XLM_SAC, amountStroops: 0n })).body.method).toBe("pq_set_leak_reward");
    expect(submitVaultAction).toHaveBeenCalledTimes(4);
  });

  it("spends nothing on a signature that covers other arguments, another key or an old nonce", async () => {
    const { order, submitVaultAction } = setup();
    const signed = { type: "withdraw", to: PAYEE, tokenId: XLM_SAC, bucket: "ColdPq", amountStroops: 1n } as const;
    expect((await order({ type: "withdraw", to: PAYEE, bucket: "ColdPq", amountStroops: "2" }, signed)).status).toBe(401);
    expect((await order({ type: "freeze" }, { type: "freeze" }, { key: stranger })).status).toBe(403);
    const old = await order({ type: "freeze" }, { type: "freeze" }, { nonce: "1" });
    expect([old.status, old.body.nonce]).toEqual([409, "2"]);
    expect(submitVaultAction).not.toHaveBeenCalled();
  });

  it("answers 404 for a contract that is not a Parsec vault and 400 for the locked reserve", async () => {
    const { order } = setup({ readVaultGuardian: vi.fn(async () => null) });
    expect((await order({ type: "freeze" }, { type: "freeze" })).status).toBe(404);
    const reserve = await order({ type: "withdraw", to: PAYEE, bucket: "TaxReserve", amountStroops: "1" }, { type: "freeze" });
    expect(reserve.status).toBe(400);
  });
});
