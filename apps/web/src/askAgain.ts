/**
 * Runs `ask` until it works, waiting 2, 4, 8 and 16 seconds in between: a server that has just started
 * may not have its answer yet. Then it gives up. Returns what stops it.
 */
export function askAgain(ask: () => Promise<void>, giveUp?: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const next = (wait: number) =>
    void ask().catch(() => {
      if (stopped) return;
      if (wait > 16_000) giveUp?.();
      else timer = setTimeout(() => next(wait * 2), wait);
    });
  next(2_000);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
