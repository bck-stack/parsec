/** Cache status reported in the `X-Parsec-Cache` response header. */
export type SwrStatus = "HIT" | "STALE" | "MISS";

export const SWR_CACHE_HEADER = "X-Parsec-Cache";

export interface SwrResult<T> {
  value: T;
  status: SwrStatus;
  /** Age of the served value in milliseconds (0 for a fresh load). */
  ageMs: number;
}

export interface SwrCacheOptions {
  /** A cached value younger than this is served as HIT. */
  ttlMs: number;
  /** A cached value older than ttlMs but younger than this is served as STALE and refreshed in the background. */
  maxStaleMs: number;
  now?: () => number;
}

/**
 * Single-value stale-while-revalidate cache.
 *
 * - No usable value: the caller waits for the loader (MISS). Concurrent misses share one load.
 * - Value younger than `ttlMs`: served immediately (HIT).
 * - Value older than `ttlMs` but younger than `maxStaleMs`: served immediately (STALE) while one
 *   background load refreshes it. A failed background load keeps the stale value.
 * - `invalidate()` drops the value, and any load that started before it never writes its result,
 *   so a read after a mutation always reflects post-mutation chain state.
 */
export class SwrCache<T> {
  private entry: { value: T; at: number } | null = null;
  private inflight: Promise<T> | null = null;
  private generation = 0;
  private readonly now: () => number;

  constructor(
    private readonly loader: () => Promise<T>,
    private readonly opts: SwrCacheOptions
  ) {
    this.now = opts.now ?? Date.now;
  }

  async get(options: { fresh?: boolean } = {}): Promise<SwrResult<T>> {
    if (options.fresh) {
      this.invalidate();
      return { value: await this.load(), status: "MISS", ageMs: 0 };
    }
    const entry = this.entry;
    if (entry) {
      const ageMs = this.now() - entry.at;
      if (ageMs < this.opts.ttlMs) return { value: entry.value, status: "HIT", ageMs };
      if (ageMs < this.opts.maxStaleMs) {
        this.load().catch(() => undefined);
        return { value: entry.value, status: "STALE", ageMs };
      }
    }
    return { value: await this.load(), status: "MISS", ageMs: 0 };
  }

  /** Starts a background load without waiting for it; failures are ignored. */
  warm(): void {
    this.load().catch(() => undefined);
  }

  invalidate(): void {
    this.generation += 1;
    this.entry = null;
    this.inflight = null;
  }

  private load(): Promise<T> {
    if (this.inflight) return this.inflight;
    const generation = this.generation;
    const promise = this.loader().then(
      (value) => {
        if (generation === this.generation) {
          this.entry = { value, at: this.now() };
          this.inflight = null;
        }
        return value;
      },
      (err: unknown) => {
        if (generation === this.generation) this.inflight = null;
        throw err;
      }
    );
    this.inflight = promise;
    return promise;
  }
}
