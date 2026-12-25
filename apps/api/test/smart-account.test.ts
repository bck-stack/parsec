import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { Account, Keypair, Networks, SorobanDataBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import { type AccountCall, type AccountSigner, accountCallToSign, addPolicyCall, addRuleCall, bytesToHex, computeDeployedContractId, reopenCardCall, transferCall } from "@parsec/sdk";
import type { ApiConfig } from "../src/config.js";
import { type ParsecRelay, LiveStellarRelay } from "../src/relay.js";
import { registerSmartAccountRoutes } from "../src/smart-account-routes.js";
import { signerOf } from "../src/sponsor-guard.js";
import * as submit from "../src/submit.js";

const ACCOUNT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const CARD = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const USD_POLICY = "CAN7XPJ5B72K6MN6I6QZL64CF3QLL4IKCBUUBBHRLYPYA4XGQQHFTDYL";
const XLM = "CBPW3YCL2BEWQUKOBMQNGICJ237SUMQHVFGMYGUSGHNIPGK6HI2NLPDE";
const BATCH = "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD";
const [sponsor, agent, owner] = [Keypair.random(), Keypair.random(), Keypair.random()];
const keyHex = (k: Keypair) => bytesToHex(new Uint8Array(k.rawPublicKey()));
const signer = (k: Keypair): AccountSigner => ({ kind: "key", verifier: CARD, publicKeyHex: keyHex(k) });
const config = {
  networkPassphrase: Networks.TESTNET,
  rpcUrl: "http://127.0.0.1:1",
  feePayerSecret: sponsor.secret(),
  deployment: {
    contracts: { usdPolicyId: USD_POLICY, stopCardId: CARD, xlmSacId: XLM, usdcSacId: BATCH, priceGuardId: CARD, smartAccountVerifierId: CARD, batchId: BATCH },
    wasmHashes: { smartAccount: "ab".repeat(32) },
    recentTxs: [],
    proofs: { x402AgentPayment: { blocked: { attackerPayTo: { payTo: agent.publicKey() } } } },
  },
} as unknown as ApiConfig;

const signed = (call: AccountCall, by = agent, ruleId = 1) => {
  const asked = accountCallToSign({ networkPassphrase: Networks.TESTNET, accountId: ACCOUNT, ruleId, signers: [signer(by)], call, validUntilLedger: 99 });
  return { call, auth: asked.signed(asked.requests.map((r) => new Uint8Array(by.sign(Buffer.from(r.digest))))) };
};
const wire = (list: ReturnType<typeof signed>[]) => ({
  calls: list.map(({ call }) => ({ ...call, args: call.args.map((a) => a.toXDR("base64")) })),
  auth: list.flatMap((s) => s.auth.map((a) => a.toXDR("base64"))),
});
const pay = (amount = 5n, to = owner.publicKey(), from = ACCOUNT, token = XLM) => transferCall(token, from, to, amount);

describe("/api/smart-accounts", () => {
  function setup() {
    const callAsSmartAccount = vi.fn(async (_p: unknown) => ({ status: "done" as const, txHash: "ab".repeat(32), explorerUrl: "https://x", ledger: 7 }));
    const openSmartAccount = vi.fn(async (_p: unknown) => ({ contractId: ACCOUNT, txHash: "cd".repeat(32), explorerUrl: "https://x" }));
    const recordSession = vi.fn();
    const app = express();
    app.use(express.json());
    registerSmartAccountRoutes(app, { config, relay: { callAsSmartAccount, openSmartAccount } as unknown as ParsecRelay, rateLimit: (_q, _s, next) => next(), recordSession });
    return { app, callAsSmartAccount, openSmartAccount, recordSession, post: (body: object, id = ACCOUNT) => request(app).post(`/api/smart-accounts/${id}/calls`).send(body) };
  }

  it("names every contract that a program needs to build such calls", async () => {
    const { app } = setup();
    expect((await request(app).get("/api/smart-accounts")).body).toMatchObject({ enabled: true, canOpen: true, usdPolicyId: USD_POLICY, stopCardId: CARD, stranger: agent.publicKey(), tokens: [{ code: "XLM", contractId: XLM }, { code: "USDC" }] });
  });

  it("passes on payments, rules, limits and cards of that account, as they were signed", async () => {
    const { post, callAsSmartAccount, recordSession } = setup();
    const limits = addPolicyCall(ACCOUNT, 1, [USD_POLICY, xdr.ScVal.scvVoid()]);
    const list = [signed(limits, owner, 0), signed(reopenCardCall(CARD, ACCOUNT, "ab".repeat(32)), owner, 0)];
    expect((await post(wire(list))).status).toBe(200);
    const got = callAsSmartAccount.mock.calls[0]![0] as { calls: AccountCall[]; auth: xdr.SorobanAuthorizationEntry[] };
    expect(got.calls.map((c) => [c.contract, c.method])).toEqual([[ACCOUNT, "add_policy"], [CARD, "reopen"]]);
    expect(got.auth.map((a) => a.toXDR("base64"))).toEqual(wire(list).auth);
    const [payment, probe] = [signed(pay()), signed(pay(1n))];
    expect((await post({ ...wire([payment]), probe: { call: wire([probe]).calls[0], auth: wire([probe]).auth } })).status).toBe(200);
    expect(callAsSmartAccount.mock.calls[1]![0]).toMatchObject({ probe: { call: { method: "transfer" } } });
    expect(recordSession).toHaveBeenCalledTimes(2);
  });

  it("pays for nothing else", async () => {
    const { post, callAsSmartAccount } = setup();
    const refused: AccountCall[] = [
      pay(5n, owner.publicKey(), BATCH),
      pay(5n, owner.publicKey(), ACCOUNT, USD_POLICY),
      { contract: ACCOUNT, method: "upgrade", args: [] },
      { contract: CARD, method: "raise_alarm", args: [] },
      reopenCardCall(CARD, BATCH, "ab".repeat(32)),
      { contract: XLM, method: "approve", args: pay().args },
    ];
    for (const call of refused) expect((await post(wire([signed(call)]))).status, `${call.method} on ${call.contract}`).toBe(403);
    const good = signed(pay());
    expect((await post({ ...wire([good]), probe: { call: wire([signed(refused[0]!)]).calls[0], auth: wire([good]).auth } })).status).toBe(403);
    expect((await post({ calls: wire([good]).calls, auth: ["AAAA"] })).status).toBe(400);
    expect((await post({})).status).toBe(400);
    expect((await post(wire([good]), "GABC")).status).toBe(400);
    expect(callAsSmartAccount).not.toHaveBeenCalled();
  });

  it("opens an account for two keys of the visitor", async () => {
    const { app, openSmartAccount } = setup();
    const body = { saltHex: "01".repeat(32), ownerKeyHex: keyHex(owner), agentKeyHex: keyHex(agent), auth: wire([signed(pay())]).auth };
    expect((await request(app).post("/api/smart-accounts").send(body)).body).toMatchObject({ contractId: ACCOUNT });
    expect(openSmartAccount).toHaveBeenCalledOnce();
    expect((await request(app).post("/api/smart-accounts").send({ ...body, agentKeyHex: agent.secret() })).status).toBe(400);
  });

  it("has an end for one visitor", async () => {
    const { post } = setup();
    const body = wire([signed(pay())]);
    for (let i = 0; i < 60; i++) expect((await post(body)).status).toBe(200);
    const over = await post(body);
    expect([over.status, Number(over.headers["retry-after"]) > 0]).toEqual([429, true]);
  });
});

describe("the relay for such an account", () => {
  const key = (n: number) => xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromRawEd25519Seed(Buffer.alloc(32, n)).xdrAccountId() }));
  const passed = (n: number) => ({ transactionData: new SorobanDataBuilder().setReadWrite([key(n)]).setResourceFee(1_000), result: { auth: [] }, latestLedger: 5 });
  const errorBy = (id: string, code: number) => ({
    error: "HostError: Error(Auth, InvalidAction)\nmore",
    events: [{ event: { contractId: { value: Buffer.from(xdr.ScAddress.fromXDR(addressXdr(id)).toXDR().subarray(4)) }, body: { value: { topics: [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(xdr.ScError.sceContract(code))], data: xdr.ScVal.scvString("x") } } } }],
  });
  const addressXdr = (id: string) => (pay(1n, id).args[1] as unknown as { address: xdr.ScAddress }).address.toXDR();

  function setup(answers: unknown[]) {
    const relay = new LiveStellarRelay(config);
    const { server } = (relay as unknown as { rpcClient: { server: rpc.Server } }).rpcClient;
    const sims: string[] = [];
    vi.spyOn(server, "getAccount").mockImplementation(async (id) => new Account(id, "1"));
    vi.spyOn(server, "getHealth").mockResolvedValue({ status: "healthy", latestLedger: 100, oldestLedger: 1, ledgerRetentionWindow: 99 });
    vi.spyOn(server, "simulateTransaction").mockImplementation(async (tx) => {
      sims.push((tx.operations[0] as unknown as { func: { value: { functionName: unknown } } }).func.value.functionName!.toString());
      return answers.shift() as rpc.Api.SimulateTransactionResponse;
    });
    const sent: Array<Parameters<typeof submit.submitOperation>[0]> = [];
    let status = "SUCCESS";
    vi.spyOn(submit, "submitOperation").mockImplementation(async (p) => {
      sent.push(p);
      return { hash: "ab".repeat(32), final: { status, ledger: 9, diagnosticEventsXdr: status === "FAILED" ? errorBy(USD_POLICY, 7).events : [] } as unknown as rpc.Api.GetTransactionResponse };
    });
    return { relay, sims, sent, ends: (s: string) => (status = s) };
  }
  const ask = (list: ReturnType<typeof signed>[], probe?: ReturnType<typeof signed>) => ({ accountId: ACCOUNT, calls: list.map((s) => s.call), auth: list.flatMap((s) => s.auth), ...(probe ? { probe } : {}) });

  it("puts a refused payment on the ledger with the footprint of a small one that would pass", async () => {
    const { relay, sims, sent, ends } = setup([errorBy(USD_POLICY, 7), passed(3)]);
    ends("FAILED");
    await expect(relay.callAsSmartAccount(ask([signed(pay())], signed(pay(1n))))).resolves.toMatchObject({ status: "refused", refusal: { by: USD_POLICY, qualifiedName: "UsdPolicyError::RecipientNotAllowed" }, txHash: "ab".repeat(32) });
    expect(sims).toEqual(["transfer", "transfer"]);
    const written = sent[0]!.data.resources.footprint.readWrite;
    expect(written[0]!.toXDR("base64")).toBe(key(3).toXDR("base64"));
    expect(written.slice(1).map((k) => k.type)).toEqual(["contractData"]);
  });

  it("answers from the simulation when nothing has passed yet, and sends nothing", async () => {
    const { relay, sent } = setup([errorBy(USD_POLICY, 7), errorBy(CARD, 3)]);
    await expect(relay.callAsSmartAccount(ask([signed(pay())], signed(pay(1n))))).resolves.toMatchObject({ status: "refused", txHash: null });
    expect(sent).toHaveLength(0);
  });

  it("runs several orders in one transaction, and agrees to nothing but that list", async () => {
    const { relay, sims, sent } = setup([passed(1)]);
    const list = [signed(addPolicyCall(ACCOUNT, 1, [USD_POLICY, xdr.ScVal.scvVoid()]), owner, 0), signed(addPolicyCall(ACCOUNT, 1, [CARD, xdr.ScVal.scvVoid()]), owner, 0)];
    await expect(relay.callAsSmartAccount(ask(list))).resolves.toMatchObject({ status: "done", ledger: 9 });
    expect(sims).toEqual(["run"]);
    const { auth } = (sent[0]!.operation.body as unknown as { invokeHostFunctionOp: { auth: xdr.SorobanAuthorizationEntry[] } }).invokeHostFunctionOp;
    expect(auth.map((a) => a.credentials.type)).toEqual(["sorobanCredentialsSourceAccount", "sorobanCredentialsAddress", "sorobanCredentialsAddress"]);
    expect(auth[0]!.rootInvocation.subInvocations).toEqual([]);
  });

  it("never takes an authorization that would be its own", async () => {
    const { relay, sent } = setup([]);
    const own = new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: signed(pay()).auth[0]!.rootInvocation });
    await expect(relay.callAsSmartAccount({ ...ask([signed(pay())]), auth: [own] })).rejects.toThrow("name who signed");
    expect(sent).toHaveLength(0);
  });

  it("opens an account whose address the browser knew before, and pays it itself when Friendbot does not", async () => {
    const { relay, sent } = setup([passed(1)]);
    const direct = vi.spyOn(relay as unknown as { submitContractTx: (...a: unknown[]) => Promise<unknown> }, "submitContractTx").mockResolvedValue({});
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const saltHex = "01".repeat(32);
    const contractId = computeDeployedContractId({ deployer: sponsor.publicKey(), salt: Buffer.from(saltHex, "hex"), networkPassphrase: Networks.TESTNET });
    const { auth } = signed(addRuleCall(contractId, { name: "agent", signers: [signer(agent)], policies: [] }), owner, 0);
    await expect(relay.openSmartAccount({ saltHex, ownerKeyHex: keyHex(owner), agentKeyHex: keyHex(agent), auth })).resolves.toMatchObject({ contractId });
    expect(sent).toHaveLength(1);
    // The address belongs to the fee payer, so that one signs, but another account carries the transaction.
    const first = (sent[0]!.operation.body as unknown as { invokeHostFunctionOp: { auth: xdr.SorobanAuthorizationEntry[] } }).invokeHostFunctionOp.auth[0]!;
    expect(signerOf(first)).toBe(sponsor.publicKey());
    expect(sent[0]!.payer.publicKey()).not.toBe(sponsor.publicKey());
    expect(direct).toHaveBeenCalledWith(XLM, "transfer", expect.anything(), expect.any(String));
    vi.unstubAllGlobals();
  });
});
