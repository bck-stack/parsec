import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { Account, Keypair, MuxedAccount, hash } from "@stellar/stellar-sdk";
import { buildOpeningOrders, buildSwitchAction, bytesToHex, computeDeployedContractId, generatePqKeypair, signPqAction } from "@parsec/sdk";
import type { ApiConfig } from "../src/config.js";
import type { ParsecRelay, WalletOpening } from "../src/relay.js";
import { registerVaultRoutes } from "../src/vault-routes.js";

const NETWORK = "Test SDF Network ; September 2015";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const SPONSOR = Keypair.random();
const guardian = generatePqKeypair("ml-dsa-65");
const stranger = generatePqKeypair("ml-dsa-65");
const agent = Keypair.random().publicKey();
const payee = Keypair.random().publicKey();
const subAccount = new MuxedAccount(new Account(payee, "0"), "77").accountId();
const TX = { txHash: "ab".repeat(32), explorerUrl: "https://stellar.expert/x" };
const newId = (byte: number) => {
  const salt = new Uint8Array(32).fill(byte);
  return { saltHex: bytesToHex(salt), contractId: computeDeployedContractId({ deployer: SPONSOR.publicKey(), salt, networkPassphrase: NETWORK }) };
};
const WALLET = newId(1);
const SWITCH = newId(2);
const STOP_CARD = newId(3).contractId;
const CARD_SECRET = "11".repeat(32);
const CARD_HASH = bytesToHex(new Uint8Array(hash(Buffer.from(CARD_SECRET, "hex"))));
const SWITCH_STATE = { pkHashHex: guardian.pkHashHex, nonce: "4", frozen: false, stoppedByCard: false, hasCard: true, sharedCap: null };

function setup(over: Partial<ParsecRelay> = {}, opts: { feePayerSecret?: string; limits?: { perIpPerHour: number; globalPerDay: number } } = {}) {
  const openWallet = vi.fn(async (p: WalletOpening) => ({ contractId: p.contractId, killSwitchId: p.killSwitch.contractId, explorerUrl: "", txs: [{ label: "Wallet opened", ...TX }] }));
  const submitVaultAction = vi.fn(async () => ({ ...TX, cpuInstructions: 1 }));
  const collectDeposits = vi.fn(async () => [{ asset: "USDC" as const, amountStroops: "5", ...TX }]);
  const topUpWallet = vi.fn(async () => TX);
  const stopByCard = vi.fn(async () => TX);
  const relay = {
    openWallet,
    submitVaultAction,
    collectDeposits,
    topUpWallet,
    readSwitch: vi.fn(async () => SWITCH_STATE),
    readStopCard: vi.fn(async () => ({ hashHex: CARD_HASH, stoppedAt: null })),
    stopByCard,
    readVaultGuardian: vi.fn(async () => ({ pkHashHex: guardian.pkHashHex, nonce: "4" })),
    ...over,
  } as unknown as ParsecRelay;
  const config = {
    networkPassphrase: NETWORK,
    feePayerSecret: opts.feePayerSecret ?? SPONSOR.secret(),
    deployment: { contracts: { priceGuardId: XLM, xlmSacId: XLM, usdcSacId: USDC, batchId: XLM, stopCardId: STOP_CARD }, wasmHashes: { treasury: "ab", killSwitch: "cd" } },
  } as unknown as ApiConfig;
  const app = express();
  app.use(express.json({ limit: "200kb" }));
  registerVaultRoutes(app, { config, relay, rateLimit: (_q, _s, next) => next(), recordSession: vi.fn(), limits: opts.limits });
  return { app, openWallet, submitVaultAction, collectDeposits, topUpWallet, stopByCard };
}

function opening(over: Record<string, unknown> = {}, allowlist = [payee], key = guardian) {
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
  const orders = buildOpeningOrders({
    networkPassphrase: NETWORK,
    contractId: WALLET.contractId,
    policy: { agent, dailyUsdCapE7: 50_000_000n, perTxUsdCapE7: 10_000_000n, minIntervalSecs: 0n, allowlist, expiresAt, revoked: false, keySigns: true },
    tokens: [
      { tokenId: XLM, symbol: "XLM" },
      { tokenId: USDC, symbol: "USDC" },
    ],
    reconciler: SPONSOR.publicKey(),
  });
  return {
    ...WALLET,
    killSwitch: SWITCH,
    guardianPublicKeyHex: bytesToHex(key.publicKey),
    perTxUsd: 1,
    dailyUsd: 5,
    agent,
    allowlist,
    expiresAt: expiresAt.toString(),
    signatures: orders.map((o) => bytesToHex(signPqAction(key.secretKey, "ml-dsa-65", o.message).signature)),
    ...over,
  };
}

describe("POST /api/vaults/deploy-custom", () => {
  const open = (app: express.Express, body: object) => request(app).post("/api/vaults/deploy-custom").send(body);

  it("publishes what a browser needs to sign the opening", async () => {
    const res = await request(setup().app).get("/api/vaults/deploy-custom");
    expect(res.body).toMatchObject({ deployer: SPONSOR.publicKey(), xlmSacId: XLM, usdcSacId: USDC, guardianAlgorithm: "ml-dsa-65", enabled: true });
  });

  it("checks every signature, then opens wallet and switch together", async () => {
    const { app, openWallet } = setup();
    const res = await open(app, opening());
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ contractId: WALLET.contractId, killSwitchId: SWITCH.contractId, nextNonce: "5", guardianPkHashHex: guardian.pkHashHex });
    const sent = openWallet.mock.calls[0]![0];
    expect(sent.killSwitch).toEqual(SWITCH);
    expect(sent.orders.map((o) => o.call.method)).toEqual(["pq_set_agent_policy", "pq_register_token", "pq_register_token", "pq_set_reconciler", "pq_share_budget"]);
  });

  it("adds a signed sub-account rule for a payee written as M...", async () => {
    const { app, openWallet } = setup();
    expect((await open(app, opening({}, [subAccount]))).body.nextNonce).toBe("6");
    expect(openWallet.mock.calls[0]![0].orders.at(-1)!.call.method).toBe("pq_set_payee_ids");
  });

  it("spends nothing on forged signatures, other contract IDs, bad limits or bad payees", async () => {
    const { app, openWallet } = setup();
    const good = opening();
    expect((await open(app, { ...good, perTxUsd: 2 })).status).toBe(401);
    expect((await open(app, { ...good, signatures: good.signatures.slice(0, 3) })).status).toBe(401);
    expect((await open(app, { ...good, contractId: XLM })).status).toBe(400);
    expect((await open(app, { ...good, killSwitch: { ...SWITCH, contractId: XLM } })).status).toBe(400);
    expect((await open(app, { ...good, perTxUsd: 500 })).status).toBe(400);
    expect((await open(app, { ...good, dailyUsd: 0.5 })).status).toBe(400);
    expect((await open(app, { ...good, allowlist: [`G${"A".repeat(55)}`] })).status).toBe(400);
    expect(openWallet).not.toHaveBeenCalled();
  });

  it("puts a second wallet on an existing switch only when the same key owns it", async () => {
    const existing = { killSwitch: { contractId: SWITCH.contractId } };
    expect((await open(setup().app, opening(existing))).status).toBe(201);
    expect((await open(setup().app, opening(existing, [payee], stranger))).status).toBe(403);
    expect((await open(setup({ readSwitch: vi.fn(async () => null) }).app, opening(existing))).status).toBe(403);
  });

  it("puts a new wallet under the cap the others share, and refuses one that would stay outside", async () => {
    const at = { killSwitch: { contractId: SWITCH.contractId } };
    const capped = { readSwitch: vi.fn(async () => ({ ...SWITCH_STATE, sharedCap: { capUsd: 3, spentUsd: 1 } })) };
    const join = (capUsd: number, nonce = "4") => {
      const { message } = buildSwitchAction({ networkPassphrase: NETWORK, contractId: SWITCH.contractId, nonce: BigInt(nonce), action: { type: "set_shared_cap", capUsdE7: BigInt(capUsd * 1e7), wallets: [WALLET.contractId] } });
      return { ...at, sharedCap: { capUsd, nonce, signatureHex: bytesToHex(signPqAction(guardian.secretKey, "ml-dsa-65", message).signature) } };
    };
    const { app, openWallet } = setup(capped);
    expect((await open(app, opening(at))).status).toBe(409);
    expect((await open(app, opening(join(3, "3")))).status).toBe(409);
    const forged = join(3);
    expect((await open(app, opening({ ...forged, sharedCap: { ...forged.sharedCap, capUsd: 900 } }))).status).toBe(401);
    expect(openWallet).not.toHaveBeenCalled();
    expect((await open(app, opening(join(3)))).status).toBe(201);
    expect(openWallet.mock.calls[0]![0].switchOrder!.call.method).toBe("pq_set_shared_cap");
  });

  it("limits how many wallets one visitor opens and is off without a fee payer", async () => {
    const { app } = setup({}, { limits: { perIpPerHour: 1, globalPerDay: 10 } });
    expect((await open(app, opening())).status).toBe(201);
    expect((await open(app, opening())).status).toBe(429);
    expect((await open(setup({}, { feePayerSecret: "" }).app, opening())).status).toBe(503);
  });
});

describe("POST /api/switches/:contractId/actions", () => {
  const turn = (app: express.Express, type: "freeze_all" | "resume_all", signed = type, key = guardian, nonce = "4") => {
    const { message } = buildSwitchAction({ networkPassphrase: NETWORK, contractId: SWITCH.contractId, nonce: BigInt(nonce), action: { type: signed } });
    return request(app)
      .post(`/api/switches/${SWITCH.contractId}/actions`)
      .send({ nonce, guardianPublicKeyHex: bytesToHex(key.publicKey), signatureHex: bytesToHex(signPqAction(key.secretKey, "ml-dsa-65", message).signature), action: { type } });
  };

  it("submits one signed stop for every wallet behind the switch", async () => {
    const { app, submitVaultAction } = setup();
    expect((await turn(app, "freeze_all")).body).toMatchObject({ method: "pq_freeze_all", nextNonce: "5" });
    expect(submitVaultAction).toHaveBeenCalledWith(expect.objectContaining({ contractId: SWITCH.contractId }));
  });

  it("refuses a stop signature used to resume, a stranger's key and an old nonce", async () => {
    const { app, submitVaultAction } = setup();
    expect((await turn(app, "resume_all", "freeze_all")).status).toBe(401);
    expect((await turn(app, "freeze_all", "freeze_all", stranger)).status).toBe(403);
    expect((await turn(app, "freeze_all", "freeze_all", guardian, "3")).status).toBe(409);
    expect(submitVaultAction).not.toHaveBeenCalled();
  });

  it("cancels what was approved in the same transaction as a stop", async () => {
    const { app, submitVaultAction } = setup();
    const { message } = buildSwitchAction({ networkPassphrase: NETWORK, contractId: SWITCH.contractId, nonce: 4n, action: { type: "freeze_all" } });
    const body = { nonce: "4", guardianPublicKeyHex: bytesToHex(guardian.publicKey), signatureHex: bytesToHex(signPqAction(guardian.secretKey, "ml-dsa-65", message).signature), action: { type: "freeze_all" }, cancelPendingOn: [WALLET.contractId] };
    expect((await request(app).post(`/api/switches/${SWITCH.contractId}/actions`).send(body)).status).toBe(200);
    expect(submitVaultAction).toHaveBeenCalledWith(expect.objectContaining({ cancelPendingOn: [WALLET.contractId] }));
  });

  it("reads the switch, and says 404 for any other contract", async () => {
    expect((await request(setup().app).get(`/api/switches/${SWITCH.contractId}`)).body).toMatchObject({ frozen: false, nonce: "4" });
    expect((await request(setup({ readSwitch: vi.fn(async () => null) }).app).get(`/api/switches/${XLM}`)).status).toBe(404);
  });
});

describe("POST /api/vaults/custom/:contractId/deposits", () => {
  const deposit = (app: express.Express, type: string) => request(app).post(`/api/vaults/custom/${WALLET.contractId}/deposits`).send({ type });

  it("adds test money a few times an hour and counts what others sent", async () => {
    const { app, topUpWallet } = setup();
    expect((await deposit(app, "collect")).body.deposits).toEqual([{ asset: "USDC", amountStroops: "5", ...TX }]);
    for (let i = 0; i < 3; i++) expect((await deposit(app, "test_xlm")).status).toBe(200);
    expect((await deposit(app, "test_xlm")).status).toBe(429);
    expect(topUpWallet).toHaveBeenCalledTimes(3);
  });

  it("does nothing for an unknown kind or a contract that is not a Parsec wallet", async () => {
    const { app, topUpWallet } = setup({ readVaultGuardian: vi.fn(async () => null) });
    expect((await deposit(app, "mint")).status).toBe(400);
    expect((await deposit(app, "test_xlm")).status).toBe(404);
    expect(topUpWallet).not.toHaveBeenCalled();
  });
});

describe("/api/stop-cards/:owner", () => {
  const stop = (app: express.Express, secretHex: string, owner = SWITCH.contractId) => request(app).post(`/api/stop-cards/${owner}/stop`).send({ secretHex });

  it("stops with nothing but the secret on the card", async () => {
    const { app, stopByCard } = setup();
    expect((await stop(app, CARD_SECRET)).body).toMatchObject({ owner: SWITCH.contractId, txHash: TX.txHash, already: false });
    expect(stopByCard).toHaveBeenCalledWith(SWITCH.contractId, CARD_SECRET);
    expect((await request(app).get(`/api/stop-cards/${SWITCH.contractId}`)).body.card).toEqual({ hashHex: CARD_HASH, stoppedAt: null });
  });

  it("sends nothing for a replaced card, a used one or an address without one", async () => {
    const { app, stopByCard } = setup();
    expect((await stop(app, "22".repeat(32))).status).toBe(403);
    expect((await stop(app, "zz")).status).toBe(400);
    expect((await stop(app, CARD_SECRET, "CABC")).status).toBe(400);
    const used = setup({ readStopCard: vi.fn(async () => ({ hashHex: CARD_HASH, stoppedAt: 77 })) });
    expect((await stop(used.app, CARD_SECRET)).body).toMatchObject({ already: true, stoppedAt: 77 });
    expect((await stop(setup({ readStopCard: vi.fn(async () => null) }).app, CARD_SECRET)).status).toBe(404);
    expect(stopByCard).not.toHaveBeenCalled();
    expect(used.stopByCard).not.toHaveBeenCalled();
  });
});
