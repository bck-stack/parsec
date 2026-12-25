import { afterEach, describe, expect, it, vi } from "vitest";
import { Account, Address, Keypair, Networks, SorobanDataBuilder, StrKey, type Transaction, authorizeInvocation, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import type { ApiConfig } from "../src/config.js";
import { LiveStellarRelay } from "../src/relay.js";
import { Senders } from "../src/senders.js";
import { signerOf } from "../src/sponsor-guard.js";

const accounts = [Keypair.random(), Keypair.random()];
const later = () => {
  let done!: () => void;
  const promise = new Promise<void>((r) => (done = r));
  return { promise, done };
};
const settled = () => new Promise((r) => setTimeout(r, 5));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the accounts that carry transactions", () => {
  it("run as many jobs side by side as there are accounts, and the next one waits", async () => {
    const open = vi.fn(async () => undefined);
    const senders = new Senders(accounts, open);
    const [a, b] = [later(), later()];
    const used: string[] = [];
    const job = (wait: Promise<void>) => senders.run(async (s) => (used.push(s.publicKey()), await wait));
    const all = [job(a.promise), job(b.promise), job(Promise.resolve())];
    await settled();
    expect(used).toEqual(accounts.map((k) => k.publicKey()));
    b.done();
    await settled();
    expect(used[2]).toBe(accounts[1]!.publicKey());
    a.done();
    await Promise.all(all);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("use one account while nobody else is there, and get it back after a failure", async () => {
    const senders = new Senders(accounts, async () => undefined);
    await expect(senders.run(async () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    const used = [await senders.run(async (s) => s.publicKey()), await senders.run(async (s) => s.publicKey())];
    expect(used).toEqual([accounts[0]!.publicKey(), accounts[0]!.publicKey()]);
  });

  it("try again to open an account that could not be opened", async () => {
    const open = vi.fn(async () => undefined).mockRejectedValueOnce(new Error("Friendbot is busy"));
    const senders = new Senders([accounts[0]!], open);
    await expect(senders.run(async () => 1)).rejects.toThrow("Friendbot is busy");
    await expect(senders.run(async () => 2)).resolves.toBe(2);
    expect(open).toHaveBeenCalledTimes(2);
  });
});

describe("a visitor's call that needs the fee payer to agree", () => {
  const sponsor = Keypair.random();
  const [BATCH, WALLET, XLM] = [1, 2, 3].map((n) => StrKey.encodeContract(Buffer.alloc(32, n))) as [string, string, string];
  const at = (a: string) => Address.fromString(a).toScVal();
  const invocation = (id: string, functionName: string, args: xdr.ScVal[], subInvocations: xdr.SorobanAuthorizedInvocation[] = []) =>
    new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({ contractAddress: Address.fromString(id).toScAddress(), functionName, args })),
      subInvocations,
    });

  async function send(paysTo: string) {
    const relay = new LiveStellarRelay({
      networkPassphrase: Networks.TESTNET,
      feePayerSecret: sponsor.secret(),
      rpcUrl: "https://rpc.invalid",
      deployment: { contracts: { xlmSacId: XLM, usdcSacId: "", priceGuardId: "", fleetManagerId: "", channelId: "", treasuryVaults: [] }, wasmHashes: {}, recentTxs: [] },
    } as unknown as ApiConfig);
    const { server } = (relay as unknown as { rpcClient: { server: rpc.Server } }).rpcClient;
    vi.spyOn(server, "getAccount").mockImplementation(async (id) => new Account(id, "1"));
    const asked = invocation(BATCH, "run", [at(sponsor.publicKey())], [invocation(XLM, "transfer", [at(sponsor.publicKey()), at(paysTo), nativeToScVal(5n, { type: "i128" })])]);
    const unsigned = await authorizeInvocation({ signer: sponsor, validUntilLedgerSeq: 1, invocation: asked, networkPassphrase: Networks.TESTNET });
    const simulated: Transaction[] = [];
    vi.spyOn(server, "simulateTransaction").mockImplementation(async (tx) => {
      simulated.push(tx as Transaction);
      return { transactionData: new SorobanDataBuilder(), minResourceFee: "1000", result: { auth: [unsigned], retval: xdr.ScVal.scvVoid() }, latestLedger: 50, events: [], id: "1", _parsed: true } as unknown as rpc.Api.SimulateTransactionSuccessResponse;
    });
    const sent: Transaction[] = [];
    vi.spyOn(server, "sendTransaction").mockImplementation(async (tx) => (sent.push(tx as Transaction), { status: "PENDING", hash: tx.hash().toString("hex"), latestLedger: 50, latestLedgerCloseTime: 0 }));
    vi.spyOn(server, "getTransaction").mockResolvedValue({ status: "SUCCESS", ledger: 51 } as unknown as rpc.Api.GetTransactionResponse);
    const call = (relay as unknown as { submitForVisitor: (...a: unknown[]) => Promise<{ ledger: number }> }).submitForVisitor(BATCH, "run", [at(sponsor.publicKey()), at(WALLET)], "a wallet");
    return { call, simulated, sent };
  }

  it("goes out from another account, with the fee payer's signature on that call alone", async () => {
    const { call, simulated, sent } = await send(WALLET);
    await expect(call).resolves.toMatchObject({ ledger: 51 });
    expect(simulated).toHaveLength(2);
    expect(sent[0]!.source).not.toBe(sponsor.publicKey());
    const { auth } = sent[0]!.operations[0] as unknown as { auth: xdr.SorobanAuthorizationEntry[] };
    expect(auth.map(signerOf)).toEqual([sponsor.publicKey()]);
    expect((auth[0]!.credentials as unknown as { addressV2: { signatureExpirationLedger: number } }).addressV2.signatureExpirationLedger).toBe(74);
  });

  it("does not go out when it would also pay a stranger", async () => {
    const { call, sent } = await send(Keypair.random().publicKey());
    await expect(call).rejects.toThrow(/transfer of its own tokens/);
    expect(sent).toHaveLength(0);
  });
});
