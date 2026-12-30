import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { earnedReward } from "../src/relay/wallets.js";
import express from "express";
import request from "supertest";
import { Account, Keypair, StrKey, rpc } from "@stellar/stellar-sdk";
import { type VaultActionCall, buildLeakReportMessage, signVaultTransfer } from "@parsec/sdk";
import type { ApiConfig } from "../src/config.js";
import { ROUNDS_PER_DAY, registerOpenKeyRoutes } from "../src/open-key.js";
import type { ParsecRelay, WalletOpening } from "../src/relay.js";
import { deriveServerKeypair } from "../src/server-keys.js";

const NETWORK = "Test SDF Network ; September 2015";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const SPONSOR = Keypair.random();
const SHOP = Keypair.random().publicKey();
const THIEF = Keypair.random().publicKey();
const REWARD = { tokenId: XLM, amountStroops: "10000000", earnedStroops: "9980000" };
const TX = { txHash: "ab".repeat(32), explorerUrl: "https://stellar.expert/x" };
const agent = (round: number) => deriveServerKeypair(SPONSOR.secret(), `open-key-${round}`);

/** A vault on a ledger of its own: it knows the keys that signed orders registered. */
function setup(keys: Array<{ revoked: boolean; reward: typeof REWARD | null }> | null = null, warm = false) {
  let known = keys;
  let nonce = 0;
  const openWallets = vi.fn(async (_p: WalletOpening) => {
    known = [{ revoked: false, reward: null }];
    nonce = 5;
    return {} as never;
  });
  const submitVaultOrders = vi.fn(async (p: { orders: Array<{ call: VaultActionCall; nonce: bigint }> }) => {
    for (const o of p.orders) {
      expect(o.nonce).toBe(BigInt(nonce++));
      if (o.call.method === "pq_set_agent_policy") known!.push({ revoked: false, reward: null });
      if (o.call.method === "pq_set_leak_reward") known!.find((k) => !k.reward)!.reward = REWARD;
    }
    return TX;
  });
  const reportLeakedKey = vi.fn(async (p: { agent: string }) => {
    known!.forEach((k, i) => agent(i + 1).publicKey() === p.agent && (k.revoked = true));
    // Somebody spent with the key between the look and the report.
    return { ...TX, reward: { tokenId: XLM, amountStroops: "7500000" } };
  });
  const fundWithFriendbot = vi.fn(async () => undefined);
  const relay = {
    openWallets,
    submitVaultOrders,
    reportLeakedKey,
    fundWithFriendbot,
    topUpWallet: vi.fn(async () => TX),
    readVaultGuardian: async () => (known ? { pkHashHex: "", nonce: String(nonce) } : null),
    readAgentKey: async (_id: string, who: string) => known?.find((_, i) => agent(i + 1).publicKey() === who) ?? null,
    getVaultBuckets: async (_id: string, token = XLM) =>
      token === XLM ? { agent_hot: "60000000", cold_pq: "420000000", tax_reserve: "120000000" } : { agent_hot: "0", cold_pq: "0", tax_reserve: "0" },
  } as unknown as ParsecRelay;
  const config = {
    networkPassphrase: NETWORK,
    rpcUrl: "https://rpc.invalid",
    feePayerSecret: SPONSOR.secret(),
    deployment: { merchantPublicKey: SHOP, contracts: { xlmSacId: XLM, usdcSacId: USDC, batchId: XLM }, wasmHashes: { treasury: "ab" } },
  } as unknown as ApiConfig;
  const app = express();
  app.use(express.json());
  const onBlocked = vi.fn();
  registerOpenKeyRoutes(app, { config, relay, rateLimit: (_q, _s, next) => next(), xlmPriceUsd: async () => 0.25, recordSession: vi.fn(), onBlocked, warm });
  return { app, openWallets, submitVaultOrders, reportLeakedKey, fundWithFriendbot, onBlocked };
}

describe("what a report earns", () => {
  const now = 1_000_000n;
  const earns = (over: Partial<Parameters<typeof earnedReward>[0]> = {}) => earnedReward({ amount: 1_000n, spentE7: 0n, dailyCapE7: 100n, expiresAt: now + 10n * 86_400n, now, ...over });

  it("is the whole reward for an unused key and less for one that spent first", () => {
    expect(earns()).toBe(1_000n);
    expect(earns({ spentE7: 25n })).toBe(750n);
    expect(earns({ spentE7: 100n })).toBe(0n);
    expect(earns({ spentE7: 120n })).toBe(0n);
  });

  it("runs out with the key and follows hidden limits like the contract", () => {
    expect(earns({ expiresAt: now + 43_200n })).toBe(500n);
    expect(earns({ expiresAt: now })).toBe(0n);
    expect(earns({ dailyCapE7: 0n })).toBe(1_000n);
    expect(earns({ dailyCapE7: 0n, spentE7: 1n })).toBe(0n);
  });
});

describe("the vault with a public agent key", () => {
  beforeEach(() => {
    vi.spyOn(rpc.Server.prototype, "getAccount").mockImplementation(async (id) => new Account(id, String((6_400_000n << 32n) + 12n)));
    vi.spyOn(rpc.Server.prototype, "getHealth").mockResolvedValue({ latestLedger: 1000 } as never);
    vi.spyOn(rpc.Server.prototype, "simulateTransaction").mockResolvedValue({ error: "HostError: Error(Contract, #10)", events: [], latestLedger: 1 } as never);
  });
  afterEach(() => vi.restoreAllMocks());

  const status = async (app: express.Express) => (await request(app).get("/api/open-key")).body;
  const theft = async (vaultId: string, key: Keypair) =>
    (await signVaultTransfer({ transfer: { asset: XLM, payTo: THIEF, amount: "600000000", maxTimeoutSeconds: 60 }, vaultId, agent: key, rpcUrl: "https://rpc.invalid", networkPassphrase: NETWORK })).transaction;
  const report = (vaultId: string, key: Keypair, finder = THIEF) => ({
    vaultId,
    agent: key.publicKey(),
    finder,
    signatureHex: Buffer.from(key.sign(Buffer.from(buildLeakReportMessage({ networkPassphrase: NETWORK, contractId: vaultId, finder })))).toString("hex"),
  });

  it("opens the vault once and publishes its key, its limits and what a thief could spend", async () => {
    const { app, openWallets } = setup();
    const [first] = await Promise.all([status(app), status(app)]);
    expect(first).toMatchObject({
      enabled: true,
      round: 1,
      agentPublicKey: agent(1).publicKey(),
      agentSecret: agent(1).secret(),
      shop: SHOP,
      mostSpendableUsd: 0.1,
      rewardXlm: 0.998,
      refused: { count: 12 },
    });
    expect(first.holdings).toEqual({ xlm: 61, usdc: 0, usd: 15.25 });
    expect(openWallets).toHaveBeenCalledOnce();
    expect(StrKey.isValidContract(first.vaultId)).toBe(true);
  });

  it("has the key ready before the first visitor when the server asks for it", async () => {
    const { openWallets } = setup(null, true);
    await vi.waitFor(() => expect(openWallets).toHaveBeenCalledOnce());
  });

  it("finds the current round again after a restart", async () => {
    const used = { revoked: true, reward: null };
    const fresh = { revoked: false, reward: REWARD };
    for (const [keys, round] of [
      [[fresh, fresh], 1],
      [[used, used, used, fresh, fresh], 4],
      [[used, used, fresh], 3],
    ] as const) {
      const { app, openWallets } = setup(keys.map((k) => ({ ...k })));
      expect((await status(app)).round).toBe(round);
      expect(openWallets).not.toHaveBeenCalled();
    }
  });

  it("takes only a transfer out of this vault", async () => {
    const { app } = setup();
    const { vaultId } = await status(app);
    const send = (transaction: string) => request(app).post("/api/open-key/attempts").send({ transaction });
    expect((await send("AAAA")).status).toBe(400);
    expect((await send(await theft(USDC, agent(1)))).status).toBe(400);
    const refused = await send(await theft(vaultId, agent(1)));
    // The node of this test names no contract as the source of the error, so nothing is claimed about the vault.
    expect(refused.body.status).toBe("failed");
  });

  it("pays for a report signed with the key, ends the key and hands out the next one", async () => {
    const { app, reportLeakedKey } = setup();
    const { vaultId } = await status(app);
    const good = report(vaultId, agent(1));
    expect((await request(app).post("/api/leaked-keys").send({ ...good, finder: SHOP })).status).toBe(401);
    expect((await request(app).post("/api/leaked-keys").send(report(vaultId, Keypair.random()))).status).toBe(404);
    const look = async (key: Keypair) => (await request(app).get(`/api/leaked-keys/${vaultId}/${key.publicKey()}`)).body;
    expect(await look(agent(1))).toEqual({ known: true, revoked: false, rewardXlm: 0.998, setAsideXlm: 1 });
    expect((await look(Keypair.random())).known).toBe(false);
    expect((await request(app).get("/api/leaked-keys/x/y")).status).toBe(400);
    const paid = await request(app).post("/api/leaked-keys").send(good);
    expect(paid.body).toMatchObject({ txHash: TX.txHash, rewardXlm: 0.75 });
    expect(reportLeakedKey).toHaveBeenCalledOnce();
    expect(await status(app)).toMatchObject({ round: 2, agentPublicKey: agent(2).publicKey(), rewardXlm: 0.998 });
    expect((await look(agent(1))).revoked).toBe(true);
    expect((await request(app).post("/api/leaked-keys").send(good)).status).toBe(409);
  });

  it("tells the second of two finders that the first one was faster", async () => {
    const { app, reportLeakedKey } = setup();
    const { vaultId } = await status(app);
    reportLeakedKey.mockImplementationOnce(async (p) => {
      await reportLeakedKey(p);
      throw new Error("Simulation failed for report_leaked_key: ContractError #9");
    });
    const late = await request(app).post("/api/leaked-keys").send(report(vaultId, agent(1)));
    expect([late.status, late.body.error]).toEqual([409, "Somebody handed this key in already. It cannot pay any more."]);
  });

  it("starts a bounded number of rounds per day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { app, reportLeakedKey } = setup();
    await status(app);
    for (let round = 1; round <= ROUNDS_PER_DAY; round++) {
      // Handed in at the contract, past this server.
      await reportLeakedKey({ agent: agent(round).publicKey() });
      vi.setSystemTime(Date.now() + 6_000);
      expect((await status(app)).round).toBe(round + 1);
    }
    await reportLeakedKey({ agent: agent(ROUNDS_PER_DAY + 1).publicKey() });
    vi.setSystemTime(Date.now() + 6_000);
    const resting = await status(app);
    expect(resting.round).toBe(ROUNDS_PER_DAY + 1);
    expect(Date.parse(resting.nextKeyAt)).toBeGreaterThan(Date.now() + 80_000_000);
    vi.setSystemTime(Date.now() + 86_400_000);
    expect(await status(app)).toMatchObject({ round: ROUNDS_PER_DAY + 2, nextKeyAt: null });
    vi.useRealTimers();
  }, 30_000);

  it("gives a finder without an account one, so the reward can arrive", async () => {
    const { app, fundWithFriendbot } = setup();
    const { vaultId } = await status(app);
    vi.mocked(rpc.Server.prototype.getAccount).mockRejectedValueOnce(new Error("not found"));
    expect((await request(app).post("/api/leaked-keys").send(report(vaultId, agent(1)))).status).toBe(200);
    expect(fundWithFriendbot).toHaveBeenCalledWith(THIEF);
  });
});
