import { rpc } from "@stellar/stellar-sdk";

/** JSON-RPC code of an RPC node whose simulation queue is full ("preflight queue full; retry later"). */
export const RPC_BUSY_CODE = -32004;
const RETRY_DELAYS_MS = [300, 700, 1_500, 3_000];
const retrying = new WeakSet<object>();

/**
 * Makes `server.simulateTransaction` wait and ask again while the RPC node says its queue is full.
 * The node has not looked at such a request yet, so repeating it is safe. Every other error passes
 * through at once. Accepts `rpc.Server.prototype` to cover servers that a library creates itself.
 */
export function retryWhenRpcBusy<T extends rpc.Server>(server: T, delaysMs: readonly number[] = RETRY_DELAYS_MS): T {
  const simulate = server.simulateTransaction;
  if (retrying.has(simulate)) return server;
  const patient: typeof simulate = async function (this: rpc.Server, ...args) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await simulate.apply(this, args);
      } catch (e) {
        if ((e as { code?: unknown } | null)?.code !== RPC_BUSY_CODE || attempt >= delaysMs.length) throw e;
        await new Promise((r) => setTimeout(r, delaysMs[attempt]! * (0.75 + Math.random() / 2)));
      }
    }
  };
  retrying.add(patient);
  server.simulateTransaction = patient;
  return server;
}
