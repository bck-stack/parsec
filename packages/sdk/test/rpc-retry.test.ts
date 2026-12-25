import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Account, Networks, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { confirmSigned, RPC_BUSY_CODE, sendSigned, withFreshSequence, withRpcRetry } from "../src/rpc-retry.js";

const tx = new TransactionBuilder(new Account("GBS4CXNTZZC2IUN64LUMTPNZMUDAQBCA3ETK5NATSYVMV4YZYTUIXA2M", "0"), { fee: "100", networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.bumpSequence({ bumpTo: "1" }))
  .setTimeout(30)
  .build();
const BUSY = { error: { code: RPC_BUSY_CODE, message: "preflight queue full; retry later" } };
const DONE = { result: { id: "1", latestLedger: 7, error: "HostError: Error(Contract, #13)", events: [] } };

let node: HttpServer;
/** A local RPC node that plays back `answers`, then repeats the last one. */
async function nodeAnswering(...answers: Array<object | "drop" | "silent" | number>) {
  let calls = 0;
  node = createServer((req, res) => {
    const body = answers[Math.min(calls++, answers.length - 1)];
    if (body === "silent") return;
    if (body === "drop") return void req.socket.destroy();
    if (typeof body === "number") return void res.writeHead(body).end("bad gateway");
    res.setHeader("content-type", "application/json").end(JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }));
  });
  await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(node.address() as AddressInfo).port}`, calls: () => calls };
}
afterEach(() => new Promise((r) => node.close(r)));

describe("withRpcRetry", () => {
  it("asks again while the simulation queue is full, then returns the node's answer", async () => {
    const { url, calls } = await nodeAnswering(BUSY, BUSY, DONE);
    const server = withRpcRetry(new rpc.Server(url, { allowHttp: true }), [1, 1, 1]);
    expect(await server.simulateTransaction(tx)).toMatchObject({ latestLedger: 7 });
    expect(calls()).toBe(3);
  });

  it("gives up after the last delay with the node's own error, also when applied twice", async () => {
    const { url, calls } = await nodeAnswering(BUSY);
    const server = withRpcRetry(withRpcRetry(new rpc.Server(url, { allowHttp: true }), [1, 1]), [1, 1]);
    await expect(server.simulateTransaction(tx)).rejects.toMatchObject({ code: RPC_BUSY_CODE });
    expect(calls()).toBe(3);
  });

  it("does not wait without end for a node that stays silent", async () => {
    const { url, calls } = await nodeAnswering("silent", DONE);
    expect(withRpcRetry(new rpc.Server(url, { allowHttp: true })).httpClient.defaults.timeout).toBe(10_000);
    const server = withRpcRetry(new rpc.Server(url, { allowHttp: true, timeout: 200 }), [1]);
    expect(await server.simulateTransaction(tx)).toMatchObject({ latestLedger: 7 });
    expect(calls()).toBe(2);
  });

  it("also limits servers that a library makes from a wrapped class", async () => {
    class Own extends rpc.Server {}
    withRpcRetry(Own.prototype);
    const server = new Own((await nodeAnswering(DONE)).url, { allowHttp: true });
    await server.simulateTransaction(tx);
    expect(server.httpClient.defaults.timeout).toBe(10_000);
  });

  it("does not repeat other errors", async () => {
    const { url, calls } = await nodeAnswering({ error: { code: -32602, message: "invalid params" } });
    const server = withRpcRetry(new rpc.Server(url, { allowHttp: true }), [1, 1]);
    await expect(server.simulateTransaction(tx)).rejects.toMatchObject({ code: -32602 });
    expect(calls()).toBe(1);
  });

  it("keeps looking for a submitted transaction after the connection drops", async () => {
    const { url, calls } = await nodeAnswering("drop", { result: { status: "NOT_FOUND", latestLedger: 7 } }, "drop", { result: { status: "NOT_FOUND", latestLedger: 8 } });
    const server = withRpcRetry(new rpc.Server(url, { allowHttp: true }), [1, 1]);
    expect(await server.pollTransaction("ab".repeat(32), { attempts: 2, sleepStrategy: () => 1 })).toMatchObject({ status: "NOT_FOUND", latestLedger: 8 });
    expect(calls()).toBe(4);
  });

  it.each([502, 503, 504])("asks again when a gateway answers %i for the node", async (status) => {
    const { url, calls } = await nodeAnswering(status, status, status, status, DONE);
    const server = withRpcRetry(new rpc.Server(url, { allowHttp: true }), [1, 1, 1, 1]);
    expect(await server.simulateTransaction(tx)).toMatchObject({ latestLedger: 7 });
    expect(calls()).toBe(5);
  });

  it("does not repeat a request the node itself refused", async () => {
    const { url, calls } = await nodeAnswering(400);
    const server = withRpcRetry(new rpc.Server(url, { allowHttp: true }), [1, 1]);
    await expect(server.simulateTransaction(tx)).rejects.toThrow();
    expect(calls()).toBe(1);
  });

  it("never sends a transaction twice by itself", async () => {
    const { url, calls } = await nodeAnswering("drop");
    const server = withRpcRetry(new rpc.Server(url, { allowHttp: true }), [1, 1]);
    await expect(server.sendTransaction(tx)).rejects.toThrow();
    expect(calls()).toBe(1);
  });
});

describe("sendSigned", () => {
  const hash = Buffer.from(tx.hash()).toString("hex");
  const lookup = (status: string) => ({ result: { status, latestLedger: 7 } });
  const accepted = { result: { status: "PENDING", hash, latestLedger: 7 } };
  const send = (url: string) => sendSigned(withRpcRetry(new rpc.Server(url, { allowHttp: true }), [1, 1]), tx, [1, 1]);

  it("sends the same envelope again when the gateway failed and the ledger does not have it", async () => {
    const { url, calls } = await nodeAnswering(502, lookup("NOT_FOUND"), accepted);
    expect(await send(url)).toEqual({ hash });
    expect(calls()).toBe(3);
  });

  it("offers the same envelope again while the node's queue is full, and says so when it stays full", async () => {
    const full = { result: { status: "TRY_AGAIN_LATER", hash, latestLedger: 7 } };
    const { url, calls } = await nodeAnswering(full, full, accepted);
    expect(await send(url)).toEqual({ hash });
    expect(calls()).toBe(3);
    await new Promise((r) => node.close(r));
    await expect(send((await nodeAnswering(full)).url)).rejects.toThrow("not accepted: the network is busy");
  });

  it("does not send again when the first try reached the network", async () => {
    const { url, calls } = await nodeAnswering("drop");
    const server = withRpcRetry(new rpc.Server(url, { allowHttp: true }), [1, 1]);
    server.getTransaction = async () => ({ status: "SUCCESS" }) as rpc.Api.GetSuccessfulTransactionResponse;
    expect(await sendSigned(server, tx, [1, 1])).toEqual({ hash });
    expect(calls()).toBe(1);
  });

  it("reports a rejected transaction at once", async () => {
    const { url, calls } = await nodeAnswering({ result: { status: "ERROR", hash, latestLedger: 7 } });
    await expect(send(url)).rejects.toThrow("transaction rejected");
    expect(calls()).toBe(1);
  });
});

describe("withFreshSequence", () => {
  /** `TransactionResult` with fee 43348 and the given code, as a node sends it. */
  const refusedWith = (code: number) => {
    const b = Buffer.alloc(16);
    b.writeBigInt64BE(43_348n, 0);
    b.writeInt32BE(code, 8);
    return { result: { status: "ERROR", hash: "ab".repeat(32), latestLedger: 7, errorResultXdr: b.toString("base64") } };
  };
  const accepted = { result: { status: "PENDING", hash: "ab".repeat(32), latestLedger: 7 } };

  it("builds a new envelope when a node was a ledger behind", async () => {
    const { url } = await nodeAnswering(refusedWith(-5), accepted);
    let built = 0;
    const sent = withFreshSequence(() => (built++, sendSigned(new rpc.Server(url, { allowHttp: true }), tx, [1])), [1, 1]);
    await expect(sent).resolves.toHaveProperty("hash");
    expect(built).toBe(2);
  });

  it("reports it when the number stays wrong, and repeats no other refusal", async () => {
    let { url } = await nodeAnswering(refusedWith(-5));
    let built = 0;
    const job = () => (built++, sendSigned(new rpc.Server(url, { allowHttp: true }), tx, [1]));
    await expect(withFreshSequence(job, [1, 1])).rejects.toMatchObject({ code: -5, message: "transaction rejected: AAAAAAAAqVT////7AAAAAA==" });
    expect(built).toBe(3);
    await new Promise((r) => node.close(r));
    ({ url } = await nodeAnswering(refusedWith(-9)));
    built = 0;
    await expect(withFreshSequence(job, [1, 1])).rejects.toMatchObject({ code: -9 });
    expect(built).toBe(1);
  });
});

describe("confirmSigned", () => {
  const missing = { result: { status: "NOT_FOUND", latestLedger: 7 } };
  /** The ledger has the envelope only after it was sent `needed` times. */
  const server = (needed: number, sent: string[]) =>
    ({
      getTransaction: async () => ({ status: sent.length >= needed ? "SUCCESS" : missing.result.status }),
      sendTransaction: async (t: typeof tx) => {
        sent.push(Buffer.from(t.hash()).toString("hex"));
        throw new Error("DUPLICATE");
      },
    }) as unknown as rpc.Server;

  it("sends the same envelope again while no ledger has it", async () => {
    const sent: string[] = [];
    const final = await confirmSigned(server(2, sent), tx, { forMs: 2_000, everyMs: 1, resendMs: 5 });
    expect(final.status).toBe("SUCCESS");
    expect(sent).toEqual([Buffer.from(tx.hash()).toString("hex"), Buffer.from(tx.hash()).toString("hex")]);
  });

  it("sends nothing again once the ledger has it, and stops when the time is over", async () => {
    const sent: string[] = [];
    expect((await confirmSigned(server(0, sent), tx, { resendMs: 0 })).status).toBe("SUCCESS");
    expect(sent).toEqual([]);
    expect((await confirmSigned(server(99, sent), tx, { forMs: 20, everyMs: 5, resendMs: 1_000 })).status).toBe("NOT_FOUND");
    expect(sent).toEqual([]);
  });
});
