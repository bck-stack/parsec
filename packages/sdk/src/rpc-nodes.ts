/**
 * Two public nodes of Stellar's Testnet, both listed at developers.stellar.org/docs/data/apis/rpc/providers.
 * When many people use the first one, its answers can take five seconds and more. A question that it has not
 * answered after a moment goes to the second one too, and the first good answer counts.
 */
const SECOND_NODE: Readonly<Record<string, string>> = {
  "https://soroban-testnet.stellar.org": "https://soroban-rpc.testnet.stellar.gateway.fm",
};
export const TESTNET_SECOND_RPC_URL = SECOND_NODE["https://soroban-testnet.stellar.org"]!;

/** The other node to ask, or null for a node of your own. */
export const secondNodeOf = (url: string): string | null => SECOND_NODE[url.replace(/\/+$/, "")] ?? null;

/** How long the first node may take before the second one is asked as well. */
export const SECOND_AFTER_MS = 700;

/**
 * The first answer that `good` accepts. `second` starts after `afterMs`, or at once when `first` fails with an
 * error that `retry` accepts; any other error of `first` is an answer too. A failure of `second` counts for
 * nothing: then `first` decides alone.
 */
export function firstAnswer<T>(
  first: () => Promise<T>,
  second: () => Promise<T>,
  { afterMs = SECOND_AFTER_MS, good = () => true, retry = () => true }: { afterMs?: number; good?: (answer: T) => boolean; retry?: (e: unknown) => boolean } = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let asked = false;
    let secondOver = false;
    let failure: { error: unknown } | null = null;
    const askSecond = () => {
      if (asked) return;
      asked = true;
      clearTimeout(timer);
      const over = () => {
        secondOver = true;
        if (failure) reject(failure.error);
      };
      second().then((answer) => (good(answer) ? resolve(answer) : over()), over);
    };
    const timer = setTimeout(askSecond, afterMs);
    first().then(
      (answer) => {
        clearTimeout(timer);
        resolve(answer);
      },
      (error: unknown) => {
        if (secondOver || !retry(error)) {
          clearTimeout(timer);
          return reject(error);
        }
        failure = { error };
        askSecond();
      },
    );
  });
}
