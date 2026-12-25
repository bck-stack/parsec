import { Keypair, Operation, SorobanDataBuilder, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import { confirmSigned, sendSigned, withFreshSequence } from "@parsec/sdk";

/**
 * Testnet gives a new entry seven days. After that it is archived: a transaction brings it back, but
 * `getLedgerEntries` no longer shows it, so a wallet that nobody touched for a week would look as if
 * it had never existed.
 */
const LEDGERS_PER_DAY = 17_280;
export const KEEP_BELOW_LEDGERS = 30 * LEDGERS_PER_DAY;
export const KEEP_FOR_LEDGERS = 60 * LEDGERS_PER_DAY;
/** One visitor's orders come in quick succession; they share one extension. */
const WAIT_MS = 5_000;
const KEYS_PER_TX = 40;
const FEE_STROOPS = "100000";

/** Persistent contract data of a footprint. Code is shared and looked after by `scripts/extend-ttl.mjs`. */
export function persistentKeysOf(data: xdr.SorobanTransactionData): xdr.LedgerKey[] {
  const read = new SorobanDataBuilder(data);
  return [...read.getReadOnly(), ...read.getReadWrite()].filter((k) => k.type === "contractData" && k.contractData.durability.name === "persistent");
}

/** Extends what this server's transactions wrote, from an account of its own, so nobody waits for it. */
export class Lifetimes {
  private readonly pending = new Map<string, xdr.LedgerKey>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> = Promise.resolve();
  private funded: Promise<void> | null = null;

  constructor(private readonly opts: { server: rpc.Server; payer: Keypair; networkPassphrase: string; fund: (publicKey: string) => Promise<void>; waitMs?: number }) {}

  keep(keys: xdr.LedgerKey[]): void {
    for (const key of keys) this.pending.set(key.toXDR("base64"), key);
    if (this.pending.size === 0 || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.opts.waitMs ?? WAIT_MS);
    this.timer.unref?.();
  }

  flush(): Promise<void> {
    const keys = [...this.pending.values()];
    this.pending.clear();
    this.running = this.running
      .then(() => this.extend(keys))
      .catch((e: unknown) => console.warn(`[parsec-api] the lifetime of ${keys.length} entries was not extended: ${e instanceof Error ? e.message : String(e)}`));
    return this.running;
  }

  private async extend(keys: xdr.LedgerKey[]): Promise<void> {
    const { server, payer, networkPassphrase } = this.opts;
    const low: xdr.LedgerKey[] = [];
    for (let i = 0; i < keys.length; i += 100) {
      const { entries, latestLedger } = await server.getLedgerEntries(...keys.slice(i, i + 100));
      low.push(...entries.filter((e) => (e.liveUntilLedgerSeq ?? Infinity) - latestLedger < KEEP_BELOW_LEDGERS).map((e) => e.key));
    }
    if (low.length === 0) return;
    await this.fund();
    for (let i = 0; i < low.length; i += KEYS_PER_TX) {
      const part = low.slice(i, i + KEYS_PER_TX);
      const { hash, tx } = await withFreshSequence(async () => {
        const plain = new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: FEE_STROOPS, networkPassphrase })
          .addOperation(Operation.extendFootprintTtl({ extendTo: KEEP_FOR_LEDGERS }))
          .setSorobanData(new SorobanDataBuilder().setReadOnly(part).build())
          .setTimeout(60)
          .build();
        const sim = await server.simulateTransaction(plain);
        if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
        const tx = rpc.assembleTransaction(plain, sim).build();
        tx.sign(payer);
        return { ...(await sendSigned(server, tx)), tx };
      });
      const final = await confirmSigned(server, tx);
      if (final.status !== "SUCCESS") throw new Error(`transaction ${hash} ended as ${final.status}`);
    }
  }

  private fund(): Promise<void> {
    const { server, payer, fund } = this.opts;
    this.funded ??= server
      .getAccount(payer.publicKey())
      .then(() => undefined, () => fund(payer.publicKey()))
      .catch((e: unknown) => {
        this.funded = null;
        throw e;
      });
    return this.funded;
  }
}
