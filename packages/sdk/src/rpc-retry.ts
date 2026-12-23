import { rpc } from "@stellar/stellar-sdk";

/** JSON-RPC code of an RPC node whose simulation queue is full ("preflight queue full; retry later"). */
export const RPC_BUSY_CODE = -32004;
const RETRY_DELAYS_MS = [300, 700, 1_500, 3_000];

/** Calls that only read. Sending a transaction is not on the list. */
const READS = ["simulateTransaction", "getTransaction", "getLedgerEntry", "getLedgerEntries", "getLatestLedger", "getEvents"] as const;
type Call = (this: rpc.Server, ...args: unknown[]) => Promise<unknown>;
const patientCalls = new WeakSet<Call>();

/** True when the node had no room for the request, or the connection broke before any answer. */
export function isTransientRpcError(e: unknown): boolean {
  const { code, isAxiosError, response } = (e ?? {}) as { code?: unknown; isAxiosError?: unknown; response?: unknown };
  return code === RPC_BUSY_CODE || (isAxiosError === true && response === undefined);
}

/**
 * Makes the reading calls of `server` wait and ask again when the RPC node is busy or the connection
 * drops, also while a submitted transaction is being looked up. Every other error passes through at
 * once. Accepts `rpc.Server.prototype` to cover servers that a library creates itself.
 */
export function withRpcRetry<T extends rpc.Server>(server: T, delaysMs: readonly number[] = RETRY_DELAYS_MS): T {
  const calls = server as unknown as Record<(typeof READS)[number], Call>;
  for (const name of READS) {
    const call = calls[name];
    if (patientCalls.has(call)) continue;
    const patient: Call = async function (...args) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await call.apply(this, args);
        } catch (e) {
          if (!isTransientRpcError(e) || attempt >= delaysMs.length) throw e;
          await new Promise((r) => setTimeout(r, delaysMs[attempt]! * (0.75 + Math.random() / 2)));
        }
      }
    };
    patientCalls.add(patient);
    calls[name] = patient;
  }
  return server;
}
