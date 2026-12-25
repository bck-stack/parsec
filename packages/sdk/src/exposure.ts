/**
 * What stolen agent keys can spend. Every number comes from a contract: the 24-hour caps from the
 * policies, the balance from `AgentHot`, the price from the price guard. The savings are not part of
 * it, because no agent key can reach them.
 */
export interface WalletExposure {
  /** 24-hour dollar cap of every agent key of the wallet. A wallet may have more than one. */
  dailyCapsUsd: number[];
  /** What the wallet holds for its agents, in dollars. */
  agentBalanceUsd: number;
}

/**
 * The most that whoever holds the keys can spend in 24 hours, in dollars, and only at approved
 * addresses. `sharedCapUsd` is the one cap over all wallets, when the owner has set it.
 */
export function mostSpendableUsd(wallets: WalletExposure[], sharedCapUsd: number | null = null): number {
  const all = wallets.reduce((sum, w) => sum + Math.min(w.agentBalanceUsd, w.dailyCapsUsd.reduce((a, b) => a + b, 0)), 0);
  return sharedCapUsd === null ? all : Math.min(all, sharedCapUsd);
}
