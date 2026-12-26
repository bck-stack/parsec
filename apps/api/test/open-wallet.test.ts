import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { Account, Keypair, MuxedAccount, hash } from "@stellar/stellar-sdk";
import { buildOpeningOrders, buildSwitchAction, buildVaultAction, bytesToHex, computeDeployedContractId, generatePqKeypair, signPqAction } from "@parsec/sdk";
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
const HIDDEN = newId(4).contractId;
const CARD_SECRET = "11".repeat(32);
const CARD_HASH = bytesToHex(new Uint8Array(hash(Buffer.from(CARD_SECRET, "hex"))));
const SWITCH_STATE = { pkHashHex: guardian.pkHashHex, nonce: "4", frozen: false, stoppedByCard: false, hasCard: true, sharedCap: null };

function setup(over: Partial<ParsecRelay> = {}, opts: { feePayerSecret?: string; limits?: { perIpPerHour: number; globalPerDay: number } } = {}) {
  const openWallets = vi.fn(async (p: WalletOpening) => ({ killSwitchId: p.killSwitch.contractId, ...TX }));
  const showLimits = vi.fn(async () => ({ ...TX, cpuInstructions: 1 }));
  const submitVaultAction = vi.fn(async () => ({ ...TX, cpuInstructions: 1 }));
  const collectDeposits = vi.fn(async () => [{ asset: "USDC" as const, amountStroops: "5", ...TX }]);
  const topUpWallet = vi.fn(async () => TX);
  const stopByCard = vi.fn(async () => TX);
  const relay = {
    openWallets,
    showLimits,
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
    deployment: { contracts: { priceGuardId: XLM, xlmSacId: XLM, usdcSacId: USDC, batchId: XLM, stopCardId: STOP_CARD, hiddenLimitsId: HIDDEN }, wasmHashes: { treasury: "ab", killSwitch: "cd" } },
  } as unknown as ApiConfig;
  const app = express();
  app.use(express.json({ limit: "200kb" }));
  registerVaultRoutes(app, { config, relay, rateLimit: (_q, _s, next) => next(), recordSession: vi.fn(), limits: opts.limits });
  return { app, openWallets, showLimits, submitVaultAction, collectDeposits, topUpWallet, stopByCard };
}

type WalletBody = { contractId: string; saltHex: string; signatures: string[] } & Record<string, unknown>;
function walletBody(at = WALLET, allowlist = [payee], key = guardian): WalletBody {
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
  const orders = buildOpeningOrders({
    networkPassphrase: NETWORK,
    contractId: at.contractId,
    policy: { agent, dailyUsdCapE7: 50_000_000n, perTxUsdCapE7: 10_000_000n, minIntervalSecs: 0n, allowlist, expiresAt, revoked: false, keySigns: true },
    tokens: [
      { tokenId: XLM, symbol: "XLM" },
      { tokenId: USDC, symbol: "USDC" },
    ],
    reconciler: SPONSOR.publicKey(),
  });
  return {
    ...at,
    perTxUsd: 1,
    dailyUsd: 5,
    agent,
    allowlist,
    expiresAt: expiresAt.toString(),
    signatures: orders.map((o) => bytesToHex(signPqAction(key.secretKey, "ml-dsa-65", o.message).signature)),
  };
}
function opening(over: Record<string, unknown> = {}, allowlist = [payee], key = guardian) {
  return { killSwitch: SWITCH as { contractId: string; saltHex?: string }, guardianPublicKeyHex: bytesToHex(key.publicKey), wallets: [walletBody(WALLET, allowlist, key)], ...over };
}

describe("POST /api/vaults/deploy-custom", () => {
  const open = (app: express.Express, body: object) => request(app).post("/api/vaults/deploy-custom").send(body);

  it("publishes what a browser needs to sign the opening", async () => {
    const res = await request(setup().app).get("/api/vaults/deploy-custom");
    expect(res.body).toMatchObject({ deployer: SPONSOR.publicKey(), xlmSacId: XLM, usdcSacId: USDC, guardianAlgorithm: "ml-dsa-65", enabled: true });
  });

  it("checks every signature, then opens wallet and switch together", async () => {
    const { app, openWallets } = setup();
    const res = await open(app, opening());
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ wallets: [{ contractId: WALLET.contractId, nextNonce: "5" }], killSwitchId: SWITCH.contractId, guardianPkHashHex: guardian.pkHashHex });
    const sent = openWallets.mock.calls[0]![0];
    expect(sent.killSwitch).toEqual(SWITCH);
    expect(sent.wallets[0]!.split).toMatchObject({ coldBps: 7000, reserveBps: 2000, hotBps: 1000 });
    expect(sent.wallets[0]!.orders.map((o) => o.call.method)).toEqual(["pq_set_agent_policy", "pq_register_token", "pq_register_token", "pq_set_reconciler", "pq_share_budget"]);
  });

  it("adds a signed sub-account rule for a payee written as M...", async () => {
    const { app, openWallets } = setup();
    expect((await open(app, opening({}, [subAccount]))).body.wallets[0].nextNonce).toBe("6");
    expect(openWallets.mock.calls[0]![0].wallets[0]!.orders.at(-1)!.call.method).toBe("pq_set_payee_ids");
  });

  it("spends nothing on forged signatures, other contract IDs, bad limits or bad payees", async () => {
    const { app, openWallets } = setup();
    const good = walletBody();
    const second = walletBody(newId(5));
    const only = (over: object) => open(app, opening({ wallets: [{ ...good, ...over }] }));
    expect((await only({ perTxUsd: 2 })).status).toBe(401);
    expect((await only({ signatures: good.signatures.slice(0, 3) })).status).toBe(401);
    expect((await only({ contractId: XLM })).status).toBe(400);
    expect((await open(app, opening({ killSwitch: { ...SWITCH, contractId: XLM } }))).status).toBe(400);
    expect((await only({ perTxUsd: 500 })).status).toBe(400);
    expect((await only({ dailyUsd: 0.5 })).status).toBe(400);
    expect((await only({ split: "all-hot" })).status).toBe(400);
    expect((await only({ allowlist: [`G${"A".repeat(55)}`] })).status).toBe(400);
    // One bad wallet stops all of them.
    expect((await open(app, opening({ wallets: [good, { ...second, signatures: good.signatures }] }))).status).toBe(401);
    expect((await open(app, opening({ wallets: [] }))).status).toBe(400);
    expect((await open(app, opening({ wallets: [good, good, good, good] }))).status).toBe(400);
    expect(openWallets).not.toHaveBeenCalled();
  });

  it("opens three wallets at once, each with the split its owner chose, and counts all three", async () => {
    const { app, openWallets } = setup({}, { limits: { perIpPerHour: 4, globalPerDay: 10 } });
    const wallets = [walletBody(), { ...walletBody(newId(5)), split: "active" }, walletBody(newId(6))];
    expect((await open(app, opening({ wallets }))).body.wallets).toHaveLength(3);
    expect(openWallets.mock.calls[0]![0].wallets.map((w) => w.split!.hotBps)).toEqual([1000, 3000, 1000]);
    expect((await open(app, opening({ wallets }))).status).toBe(429);
    expect((await open(app, opening())).status).toBe(201);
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
    const { app, openWallets } = setup(capped);
    expect((await open(app, opening(at))).status).toBe(409);
    expect((await open(app, opening(join(3, "3")))).status).toBe(409);
    const forged = join(3);
    expect((await open(app, opening({ ...forged, sharedCap: { ...forged.sharedCap, capUsd: 900 } }))).status).toBe(401);
    expect(openWallets).not.toHaveBeenCalled();
    expect((await open(app, opening(join(3)))).status).toBe(201);
    expect(openWallets.mock.calls[0]![0].switchOrder!.call.method).toBe("pq_set_shared_cap");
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

  it("batches cancel_pending only for wallets that actually have an open approval", async () => {
    const readVaultGuardian = vi.fn(async () => ({ pkHashHex: guardian.pkHashHex, nonce: "0", fleetManager: SWITCH.contractId }));
    const { app, stopByCard } = setup({ readVaultGuardian });
    const validUntil = BigInt(Math.floor(Date.now() / 1000) + 900);
    const payment = { agent: payee, to: payee, tokenId: XLM, amountStroops: 10_000_000n, validUntil };
    const { message } = buildVaultAction({
      networkPassphrase: NETWORK,
      contractId: WALLET.contractId,
      nonce: 0n,
      action: { type: "approve_payment", payment },
    });
    const sig = bytesToHex(signPqAction(guardian.secretKey, "ml-dsa-65", message).signature);
    const approveRes = await request(app).post(`/api/vaults/custom/${WALLET.contractId}/actions`).send({
      nonce: "0",
      guardianPublicKeyHex: bytesToHex(guardian.publicKey),
      signatureHex: sig,
      action: { type: "approve_payment", agent: payee, to: payee, asset: "XLM", amountStroops: "10000000", validUntil: validUntil.toString() },
    });
    expect(approveRes.status).toBe(200);
    expect((await stop(app, CARD_SECRET)).status).toBe(200);
    expect(stopByCard).toHaveBeenCalledWith(SWITCH.contractId, CARD_SECRET, [WALLET.contractId]);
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

describe("hidden limits", () => {
  const rootHex = "12".repeat(32);
  const proof = { a: "01".repeat(64), b: "02".repeat(128), c: "03".repeat(64) };
  const good = { rootHex, to: payee, perPaymentUsdE7: "140000", perDayUsdE7: "700000", proof };

  it("submits the owner's order with nothing but the number", async () => {
    const { app, submitVaultAction } = setup();
    const expiresAt = String(Math.floor(Date.now() / 1000) + 86_400);
    const policy = { agent, dailyUsdCapE7: 0n, perTxUsdCapE7: 0n, minIntervalSecs: 0n, allowlist: [], hidden: { contractId: HIDDEN, rootHex }, expiresAt: BigInt(expiresAt), revoked: false, keySigns: true };
    const { message } = buildVaultAction({ networkPassphrase: NETWORK, contractId: WALLET.contractId, nonce: 4n, action: { type: "set_limits", policy } });
    const order = (over: object = {}) => ({
      nonce: "4",
      guardianPublicKeyHex: bytesToHex(guardian.publicKey),
      signatureHex: bytesToHex(signPqAction(guardian.secretKey, "ml-dsa-65", message).signature),
      action: { type: "set_hidden_limits", agent, rootHex, expiresAt, ...over },
    });
    const send = (body: object) => request(app).post(`/api/vaults/custom/${WALLET.contractId}/actions`).send(body);
    expect((await send(order({ rootHex: "13".repeat(32) }))).status).toBe(401);
    expect((await send(order({ expiresAt: "5" }))).status).toBe(400);
    expect((await send(order())).body).toMatchObject({ method: "pq_set_agent_policy", nextNonce: "5" });
    expect(submitVaultAction).toHaveBeenCalledTimes(1);
  });

  it("hands a proof to the contract and leaves the verdict to it", async () => {
    const { app, showLimits } = setup();
    const show = (body: object, to = app) => request(to).post("/api/hidden-limits").send(body);
    expect((await show(good)).status).toBe(201);
    expect(showLimits).toHaveBeenCalledWith({ rootHex, to: payee, shown: { perPaymentUsdE7: 140_000n, perDayUsdE7: 700_000n }, proof });
    expect((await show({ ...good, proof: { ...proof, b: "02" } })).status).toBe(400);
    expect((await show({ ...good, to: "GABC" })).status).toBe(400);
    const refused = setup({ showLimits: vi.fn(async () => { throw new Error("InvalidProof"); }) });
    expect((await show(good, refused.app)).body.error).toBe("InvalidProof");
  });
});
