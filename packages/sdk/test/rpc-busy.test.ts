import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Account, Networks, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { RPC_BUSY_CODE, retryWhenRpcBusy } from "../src/rpc-busy.js";

const tx = new TransactionBuilder(new Account("GBS4CXNTZZC2IUN64LUMTPNZMUDAQBCA3ETK5NATSYVMV4YZYTUIXA2M", "0"), { fee: "100", networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.bumpSequence({ bumpTo: "1" }))
  .setTimeout(30)
  .build();
const BUSY = { error: { code: RPC_BUSY_CODE, message: "preflight queue full; retry later" } };
const DONE = { result: { id: "1", latestLedger: 7, error: "HostError: Error(Contract, #13)", events: [] } };

let node: HttpServer;
/** A local RPC node that plays back `answers`, then repeats the last one. */
async function nodeAnswering(...answers: object[]) {
  let calls = 0;
  node = createServer((_req, res) => {
    const body = answers[Math.min(calls++, answers.length - 1)];
    res.setHeader("content-type", "application/json").end(JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }));
  });
  await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(node.address() as AddressInfo).port}`, calls: () => calls };
}
afterEach(() => new Promise((r) => node.close(r)));

describe("retryWhenRpcBusy", () => {
  it("asks again while the simulation queue is full, then returns the node's answer", async () => {
    const { url, calls } = await nodeAnswering(BUSY, BUSY, DONE);
    const server = retryWhenRpcBusy(new rpc.Server(url, { allowHttp: true }), [1, 1, 1]);
    expect(await server.simulateTransaction(tx)).toMatchObject({ latestLedger: 7 });
    expect(calls()).toBe(3);
  });

  it("gives up after the last delay with the node's own error, also when applied twice", async () => {
    const { url, calls } = await nodeAnswering(BUSY);
    const server = retryWhenRpcBusy(retryWhenRpcBusy(new rpc.Server(url, { allowHttp: true }), [1, 1]), [1, 1]);
    await expect(server.simulateTransaction(tx)).rejects.toMatchObject({ code: RPC_BUSY_CODE });
    expect(calls()).toBe(3);
  });

  it("does not repeat other errors", async () => {
    const { url, calls } = await nodeAnswering({ error: { code: -32602, message: "invalid params" } });
    const server = retryWhenRpcBusy(new rpc.Server(url, { allowHttp: true }), [1, 1]);
    await expect(server.simulateTransaction(tx)).rejects.toMatchObject({ code: -32602 });
    expect(calls()).toBe(1);
  });
});
