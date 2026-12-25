import type { Keypair } from "@stellar/stellar-sdk";

/**
 * A Stellar account sends one transaction after the other, because each one carries the next sequence
 * number. With a single sending account four visitors would wait for each other. These accounts only
 * carry transactions and pay their fees: no contract knows them, so any of them can take the next one.
 */
export class Senders {
  private readonly idle: Keypair[];
  private readonly waiting: Array<(sender: Keypair) => void> = [];
  private readonly ready = new Map<string, Promise<void>>();

  /** `open` sees to it that the account exists; it runs once per account. */
  constructor(accounts: Keypair[], private readonly open: (publicKey: string) => Promise<void>) {
    this.idle = [...accounts];
  }

  async run<T>(job: (sender: Keypair) => Promise<T>): Promise<T> {
    const sender = this.idle.shift() ?? (await new Promise<Keypair>((take) => this.waiting.push(take)));
    try {
      await this.opened(sender.publicKey());
      return await job(sender);
    } finally {
      const next = this.waiting.shift();
      if (next) next(sender);
      // The accounts that were used before come first, so a quiet server needs only one.
      else this.idle.unshift(sender);
    }
  }

  private opened(publicKey: string): Promise<void> {
    let ready = this.ready.get(publicKey);
    if (!ready) {
      ready = this.open(publicKey);
      this.ready.set(publicKey, ready);
      ready.catch(() => this.ready.delete(publicKey));
    }
    return ready;
  }
}
