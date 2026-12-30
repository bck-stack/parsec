import { rpc, type FeeBumpTransaction, type SorobanDataBuilder, type Transaction } from "@stellar/stellar-sdk";
import { firstAnswer, SECOND_AFTER_MS, secondNodeOf } from "./rpc-nodes.js";

/** JSON-RPC code of an RPC node whose simulation queue is full ("preflight queue full; retry later"). */
export const RPC_BUSY_CODE = -32004;
const RETRY_DELAYS_MS = [300, 700, 1_500, 3_000];
/** Without it a node that accepts the connection and stays silent would be waited for without end. */
export const RPC_TRY_TIMEOUT_MS = 10_000;

/** Calls that only read. Sending a transaction is not on the list. */
const READS = ["simulateTransaction", "getTransaction", "getLedgerEntry", "getLedgerEntries", "getHealth", "getNetwork", "getEvents"] as const;
type Call = (this: rpc.Server, ...args: unknown[]) => Promise<unknown>;
const patientCalls = new WeakSet<Call>();

/** A node answered 200 with neither a result nor an error, for example with a bare `null`. */
class EmptyAnswerError extends Error {
  constructor() {
    super("the RPC node sent an empty answer");
    this.name = "EmptyAnswerError";
  }
}

/** A gateway in front of the node answered instead of the node. */
const GATEWAY_STATUSES = new Set([502, 503, 504]);

/** True when the node had no room for the request or sent an empty answer, its gateway could not reach it, or the connection broke before any answer. */
export function isTransientRpcError(e: unknown): boolean {
  const { code, isAxiosError, response } = (e ?? {}) as { code?: unknown; isAxiosError?: unknown; response?: { status?: number } };
  return e instanceof EmptyAnswerError || code === RPC_BUSY_CODE || (isAxiosError === true && (response === undefined || GATEWAY_STATUSES.has(response.status ?? 0)));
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
      const sent = await handIn(server, envelope);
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
      await handIn(server, envelope).catch(() => undefined);
    }
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/**
 * Stroops on top of the simulated resource fee. A ledger entry that many wallets share, such as the balance of
 * a shop, is renewed by the first payment after it reaches a certain age. When that moment falls between the
 * simulation and the ledger, the payment owes a rent that the simulation did not see, and the network fails it
 * with `insufficient_refundable_fee`. The most one such entry cost was 153,767. What is not used comes back in
 * the same transaction.
 */
export const RENT_RESERVE_STROOPS = 300_000n;

function withRentReserve(answer: unknown): void {
  const { transactionData } = (answer ?? {}) as { transactionData?: SorobanDataBuilder };
  transactionData?.setResourceFee(BigInt(transactionData.build().resourceFee) + RENT_RESERVE_STROOPS);
}

/** Answers name the ledger the node had reached; those of a node that is behind would show the past. */
const ledgerOf = (answer: unknown): number | null => (answer as { latestLedger?: number } | undefined)?.latestLedger ?? null;
/** The highest ledger any node has named so far, for each network. */
const newest = new Map<string, number>();
const others = new WeakMap<rpc.Server, rpc.Server>();

/** The second public node next to `server`; null next to a node of your own. */
function otherNode(server: rpc.Server): rpc.Server | null {
  const url = secondNodeOf(String((server as { serverURL?: unknown }).serverURL ?? ""));
  if (!url) return null;
  let other = others.get(server);
  if (!other) {
    other = new rpc.Server(url, { timeout: RPC_TRY_TIMEOUT_MS, allowHttp: url.startsWith("http://") });
    // Two headers with the name and version of the library. This node allows a browser only Content-Type.
    const headers = other.httpClient.defaults.headers as unknown as Record<string, unknown>;
    delete headers["X-Client-Name"];
    delete headers["X-Client-Version"];
    refuseEmptyAnswers(other.httpClient);
    others.set(server, other);
  }
  return other;
}

/** The first node comes first. Only where it was slow within the last minute both are asked at once. */
const SLOW_FOR_MS = 60_000;
const slowUntil = new Map<string, number>();

/** Asks `server`, and the second node too when the answer takes long. */
async function askNodes<T>(server: rpc.Server, name: string, ask: (node: rpc.Server) => Promise<T>, good: (answer: T) => boolean = () => true): Promise<T> {
  const other = otherNode(server);
  if (!other) return ask(server);
  const net = String(server.serverURL);
  const slow = `${net} ${name}`;
  const isBehind = (answer: T): boolean => {
    const ledger = ledgerOf(answer);
    if (ledger === null) return false;
    if (ledger < (newest.get(net) ?? 0)) return true;
    newest.set(net, ledger);
    return false;
  };
  const isRead = name !== "sendTransaction";
  const start = Date.now();
  return firstAnswer(
    async () => {
      const answer = await ask(server);
      const behind = isBehind(answer);
      if (Date.now() - start > SECOND_AFTER_MS) slowUntil.set(slow, Date.now() + SLOW_FOR_MS);
      else slowUntil.delete(slow);
      if (!behind || !isRead) return answer;
      // The other node has shown a newer ledger, perhaps the one with the transaction this question is about.
      const newer = await ask(other).catch(() => null);
      return newer === null || isBehind(newer) ? answer : newer;
    },
    async () => {
      // It may be a ledger behind the first one; a second later it is not.
      for (let left = isRead ? 5 : 0; ; left--) {
        const answer = await ask(other);
        if (left === 0 || !isBehind(answer)) return answer;
        await pause(1_000);
      }
    },
    {
      afterMs: Date.now() < (slowUntil.get(slow) ?? 0) ? 0 : SECOND_AFTER_MS,
      good: (answer) => (isRead ? !isBehind(answer) : good(answer)),
      // An unhealthy node says so with an error of its own.
      retry: (e) => name === "getHealth" || isTransientRpcError(e),
    },
  );
}

const isTaken = (sent: rpc.Api.SendTransactionResponse): boolean => sent.status === "PENDING" || sent.status === "DUPLICATE";

/**
 * Hands an envelope to the network, which applies it once at most, whichever nodes it went through. A refusal
 * by the first node is final only when the second one does not have the envelope either; while that is unknown
 * the envelope counts as handed in, and the ledger decides. Otherwise a new one could pay a second time.
 */
function handIn(server: rpc.Server, envelope: Transaction | FeeBumpTransaction): Promise<rpc.Api.SendTransactionResponse> {
  let elsewhere: Promise<rpc.Api.SendTransactionResponse> | null = null;
  const ask = async (node: rpc.Server): Promise<rpc.Api.SendTransactionResponse> => {
    if (node !== server) return (elsewhere = node.sendTransaction(envelope));
    const sent = await node.sendTransaction(envelope);
    if (isTaken(sent) || !elsewhere) return sent;
    const other = await elsewhere.catch(() => null);
    return other === null ? { ...sent, status: "PENDING" } : isTaken(other) ? other : sent;
  };
  return askNodes(server, "sendTransaction", ask, isTaken);
}

const checked = new WeakSet<object>();
/** Without this the library reads fields of an empty answer and throws a `TypeError` that names no reason. */
function refuseEmptyAnswers(client: rpc.Server["httpClient"]): void {
  if (checked.has(client)) return;
  checked.add(client);
  client.interceptors.response.use((response) => {
    const { result, error } = (response.data ?? {}) as { result?: unknown; error?: unknown };
    if (result == null && error == null) throw new EmptyAnswerError();
    return response;
  });
}

/** The prototype has no client of its own; each server made from it gets the limit with its first reading call. */
function limitWait(server: rpc.Server): void {
  const client = server.httpClient as rpc.Server["httpClient"] | undefined;
  if (!client) return;
  client.defaults.timeout ||= RPC_TRY_TIMEOUT_MS;
  refuseEmptyAnswers(client);
}

/**
 * Makes the reading calls of `server` wait and ask again when the RPC node is busy or the connection
 * drops, also while a submitted transaction is being looked up. Every other error passes through at
 * once. Accepts `rpc.Server.prototype` to cover servers that a library creates itself. A simulation also
 * gets `RENT_RESERVE_STROOPS` on top of its fee.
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
          const answer = await askNodes(this, name, (node) => call.apply(node, args));
          if (name === "simulateTransaction") withRentReserve(answer);
          return answer;
        } catch (e) {
          if (!isTransientRpcError(e) || attempt >= delaysMs.length) throw e;
          await pause(delaysMs[attempt]!);
        }
      }
    };
    patientCalls.add(patient);
    calls[name] = patient;
  }
  // The answer of getLatestLedger carries the whole ledger, up to 700 KB. Its number is in getHealth, in 200 bytes.
  server.getLatestLedger = async function (this: rpc.Server) {
    return { sequence: (await this.getHealth()).latestLedger } as rpc.Api.GetLatestLedgerResponse;
  };
  return server;
}
