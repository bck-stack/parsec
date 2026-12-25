import { afterEach, describe, expect, it, vi } from "vitest";
import { Account, Keypair, Networks, SorobanDataBuilder, StrKey, type Transaction, type rpc, xdr } from "@stellar/stellar-sdk";
import { KEEP_BELOW_LEDGERS, KEEP_FOR_LEDGERS, Lifetimes, persistentKeysOf } from "../src/lifetime.js";
import { sorobanDataOf } from "../src/submit.js";
import { walletKeys } from "../src/ttl.js";

const NOW = 1_000;
const VAULT = StrKey.encodeContract(Buffer.alloc(32, 7));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 8));
const payer = Keypair.random();
const keys = walletKeys(VAULT, { tokens: [TOKEN], agents: [payer.publicKey()] });
const text = (k: xdr.LedgerKey) => k.toXDR("base64");

/** A ledger on which `left` says how long an entry still lives; null for one that nobody wrote. */
function setup(left: (key: xdr.LedgerKey) => number | null, over: { sendStatus?: string } = {}) {
  const sent: Transaction[] = [];
  const server = {
    getLedgerEntries: vi.fn(async (...asked: xdr.LedgerKey[]) => ({
      latestLedger: NOW,
      entries: asked.flatMap((key) => (left(key) === null ? [] : [{ key, liveUntilLedgerSeq: NOW + left(key)! }])),
    })),
    getAccount: vi.fn(async (id: string) => new Account(id, "1")),
    simulateTransaction: vi.fn(async (tx: Transaction) => ({ transactionData: new SorobanDataBuilder(sorobanDataOf(tx)), minResourceFee: "5000", events: [], latestLedger: NOW, id: "1", _parsed: true })),
    sendTransaction: vi.fn(async (tx: Transaction) => (sent.push(tx), { status: over.sendStatus ?? "PENDING", hash: tx.hash().toString("hex") })),
    getTransaction: vi.fn(async () => ({ status: "SUCCESS" })),
  };
  const open = vi.fn(async () => undefined);
  return { server, sent, open, lifetimes: new Lifetimes({ server: server as unknown as rpc.Server, payer, networkPassphrase: Networks.TESTNET, open, waitMs: 1 }) };
}
const extended = (tx: Transaction) => new SorobanDataBuilder(sorobanDataOf(tx)).getReadOnly().map(text);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("lifetimes", () => {
  it("extends what ends within a month and leaves the rest alone", async () => {
    const [short, long, absent] = keys;
    const { lifetimes, sent, open } = setup((k) => (text(k) === text(absent!) ? null : text(k) === text(short!) ? KEEP_BELOW_LEDGERS - 1 : KEEP_BELOW_LEDGERS));
    lifetimes.keep([short!, long!, absent!]);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(extended(sent[0]!)).toEqual([text(short!)]);
    expect(sent[0]!.source).toBe(payer.publicKey());
    expect(sent[0]!.operations[0]).toMatchObject({ type: "extendFootprintTtl", extendTo: KEEP_FOR_LEDGERS });
    expect(open).toHaveBeenCalledOnce();
  });

  it("asks once for keys that several orders share, and sends nothing when all live long", async () => {
    const { lifetimes, server, sent } = setup(() => KEEP_FOR_LEDGERS);
    lifetimes.keep(keys);
    lifetimes.keep(keys);
    await vi.waitFor(() => expect(server.getLedgerEntries).toHaveBeenCalled());
    await lifetimes.flush();
    expect(server.getLedgerEntries.mock.calls[0]).toHaveLength(keys.length);
    expect(sent).toHaveLength(0);
  });

  it("says so when it could not, and goes on with the next ones", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { lifetimes, server, sent } = setup(() => 10);
    server.getLedgerEntries.mockRejectedValueOnce(new Error("no answer"));
    lifetimes.keep([keys[0]!]);
    await lifetimes.flush();
    expect(warn.mock.calls[0]![0]).toMatch(/lifetime of 1 entries was not extended: no answer/);
    lifetimes.keep([keys[1]!]);
    await lifetimes.flush();
    expect(sent).toHaveLength(1);
  });

  it("takes the persistent data of a footprint: no code, no nonces", () => {
    const nonce = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({ contract: keys[0]!.type === "contractData" ? keys[0]!.contractData.contract : (undefined as never), key: xdr.ScVal.scvVoid(), durability: xdr.ContractDataDurability.temporary })
    );
    const code = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 1) }));
    const data = new SorobanDataBuilder().setReadOnly([code, keys[0]!]).setReadWrite([nonce, keys[1]!]).build();
    expect(persistentKeysOf(data).map(text)).toEqual([text(keys[0]!), text(keys[1]!)]);
  });
});
