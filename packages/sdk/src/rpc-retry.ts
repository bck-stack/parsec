import { rpc, type FeeBumpTransaction, type Transaction } from "@stellar/stellar-sdk";

/** JSON-RPC code of an RPC node whose simulation queue is full ("preflight queue full; retry later"). */
export const RPC_BUSY_CODE = -32004;
const RETRY_DELAYS_MS = [300, 700, 1_500, 3_000];
/** Without it a node that accepts the connection and stays silent would be waited for without end. */
export const RPC_TRY_TIMEOUT_MS = 10_000;

/** Calls that only read. Sending a transaction is not on the list. */
const READS = ["simulateTransaction", "getTransaction", "getLedgerEntry", "getLedgerEntries", "getLatestLedger", "getEvents"] as const;
type Call = (this: rpc.Server, ...args: unknown[]) => Promise<unknown>;
const patientCalls = new WeakSet<Call>();

/** A gateway in front of the node answered instead of the node. */
const GATEWAY_STATUSES = new Set([502, 503, 504]);

/** True when the node had no room for the request, its gateway could not reach it, or the connection broke before any answer. */
export function isTransientRpcError(e: unknown): boolean {
  const { code, isAxiosError, response } = (e ?? {}) as { code?: unknown; isAxiosError?: unknown; response?: { status?: number } };
  return code === RPC_BUSY_CODE || (isAxiosError === true && (response === undefined || GATEWAY_STATUSES.has(response.status ?? 0)));
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms * (0.75 + Math.random() / 2)));

/** `txBAD_SEQ`: the sequence number of the envelope is not the next one of its source account. */
const TX_BAD_SEQ = -5;

/** The network refused the envelope before it reached a ledger: nothing was paid and no sequence number was used. */
export class TransactionRejectedError extends Error {
  /** `TransactionResultCode`, such as -5 for `txBAD_SEQ`. */
  readonly code: number | null;
  constructor(sent: { errorResult?: { toXDR(format: "base64"): string } }) {
    const result = sent.errorResult?.toXDR("base64");
    super(`transaction rejected: ${result ?? JSON.stringify(sent)}`);
    this.name = "TransactionRejectedError";
    // `TransactionResult`: an int64 fee, then the int32 code.
    const bytes = result ? Uint8Array.from(atob(result), (c) => c.charCodeAt(0)) : null;
    this.code = bytes && bytes.length >= 12 ? new DataView(bytes.buffer).getInt32(8) : null;
  }
}

/**
 * Runs `job`, which reads the sequence number, builds one transaction and sends it, and runs it again
 * after `txBAD_SEQ`. The nodes behind one RPC address close a ledger at slightly different moments, so
 * right after a transaction one of them can still be a ledger behind. The refused envelope can never be
 * applied, so a new one with the current number cannot pay twice.
 */
export async function withFreshSequence<T>(job: () => Promise<T>, delaysMs: readonly number[] = [1_500, 3_000]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await job();
    } catch (e) {
      if (!(e instanceof TransactionRejectedError) || e.code !== TX_BAD_SEQ || attempt >= delaysMs.length) throw e;
      await pause(delaysMs[attempt]!);
    }
  }
}

const hashOf = (envelope: Transaction | FeeBumpTransaction): string => Array.from(envelope.hash(), (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Submits a signed envelope. When no answer comes back, the node may still have it, so the ledger is
 * asked first and the same envelope is sent again only while it is not there. One envelope has one
 * hash and one sequence number: the network can apply it once at most.
 */
export async function sendSigned(
  server: rpc.Server,
  envelope: Transaction | FeeBumpTransaction,
  delaysMs: readonly number[] = RETRY_DELAYS_MS,
): Promise<{ hash: string }> {
  const hash = hashOf(envelope);
  const onLedger = async () => (await server.getTransaction(hash)).status !== rpc.Api.GetTransactionStatus.NOT_FOUND;
  for (let attempt = 0; ; attempt++) {
    try {
      const sent = await server.sendTransaction(envelope);
      // The node did not take it: its queue is full or this account already has a transaction waiting.
      if (sent.status === "TRY_AGAIN_LATER") {
        if (attempt >= delaysMs.length) throw new Error(`transaction ${hash} was not accepted: the network is busy, try again in a minute`);
        await pause(delaysMs[attempt]!);
        continue;
      }
      if (sent.status !== "ERROR" || (attempt > 0 && (await onLedger()))) return { hash };
      throw new TransactionRejectedError(sent);
    } catch (e) {
      if (!isTransientRpcError(e) || attempt >= delaysMs.length) throw e;
      await pause(delaysMs[attempt]!);
      if (await onLedger()) return { hash };
    }
  }
}

/** A transaction that is missing after this time, two ledgers, was dropped on the way. */
const RESEND_AFTER_MS = 10_000;

/**
 * Waits until the ledger has a submitted envelope. A node can accept a transaction that then never
 * reaches a ledger; so while it is missing the same envelope is sent again. It has one hash and one
 * sequence number, so it can be applied once at most. The answer is `NOT_FOUND` when the time is over.
 */
export async function confirmSigned(
  server: rpc.Server,
  envelope: Transaction | FeeBumpTransaction,
  { forMs = 60_000, everyMs = 500, resendMs = RESEND_AFTER_MS }: { forMs?: number; everyMs?: number; resendMs?: number } = {},
): Promise<rpc.Api.GetTransactionResponse> {
  const hash = hashOf(envelope);
  const start = Date.now();
  let sentAt = start;
  for (;;) {
    const found = await server.getTransaction(hash);
    if (found.status !== rpc.Api.GetTransactionStatus.NOT_FOUND || Date.now() - start >= forMs) return found;
    if (Date.now() - sentAt >= resendMs) {
      sentAt = Date.now();
      // The ledger has the last word, so an answer such as "already known" needs no handling.
      await server.sendTransaction(envelope).catch(() => undefined);
    }
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** The prototype has no client of its own; each server made from it gets the limit with its first reading call. */
function limitWait(server: rpc.Server): void {
  const client = server.httpClient as rpc.Server["httpClient"] | undefined;
  if (client) client.defaults.timeout ||= RPC_TRY_TIMEOUT_MS;
}

/**
 * Makes the reading calls of `server` wait and ask again when the RPC node is busy or the connection
 * drops, also while a submitted transaction is being looked up. Every other error passes through at
 * once. Accepts `rpc.Server.prototype` to cover servers that a library creates itself.
 */
export function withRpcRetry<T extends rpc.Server>(server: T, delaysMs: readonly number[] = RETRY_DELAYS_MS): T {
  limitWait(server);
  const calls = server as unknown as Record<(typeof READS)[number], Call>;
  for (const name of READS) {
    const call = calls[name];
    if (patientCalls.has(call)) continue;
    const patient: Call = async function (...args) {
      limitWait(this);
      for (let attempt = 0; ; attempt++) {
        try {
          return await call.apply(this, args);
        } catch (e) {
          if (!isTransientRpcError(e) || attempt >= delaysMs.length) throw e;
          await pause(delaysMs[attempt]!);
        }
      }
    };
    patientCalls.add(patient);
    calls[name] = patient;
  }
  return server;
}
