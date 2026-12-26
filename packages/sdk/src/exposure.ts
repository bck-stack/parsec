/**
 * What stolen agent keys can take. Every number comes from a contract: the 24-hour caps from the
 * policies, the spendable balance from `AgentHot`, the price from the price guard, and any leak
 * reward the owner set aside from `ColdPq` with an ML-DSA signature (`pq_set_leak_reward`). The
 * rest of `ColdPq` and `TaxReserve` cannot be reached by any agent key.
 */
export interface WalletExposure {
  /** 24-hour dollar cap of every agent key of the wallet. A wallet may have more than one. */
  dailyCapsUsd: number[];
  /** What the wallet holds for its agents, in dollars. */
  agentBalanceUsd: number;
  /** Leak reward the owner set aside from `ColdPq` for this wallet's agent keys, in dollars. */
  rewardUsd?: number;
}

export interface ExposureBreakdown {
  /** Most a thief can spend in 24 hours from `AgentHot`, only at approved addresses. */
  spendableUsd: number;
  /** Leak reward the owner set aside from `ColdPq` for whoever reports the key. */
  rewardUsd: number;
  /** Sum of both parts. */
  totalUsd: number;
}

/**
 * The most that whoever holds the keys can spend in 24 hours, in dollars, and only at approved
 * addresses. `sharedCapUsd` is the one cap over all wallets, when the owner has set it. Any leak
 * reward the owner set aside from `ColdPq` is counted separately by `leakRewardUsd`.
 */
export function mostSpendableUsd(wallets: WalletExposure[], sharedCapUsd: number | null = null): number {
  const all = wallets.reduce((sum, w) => sum + Math.min(w.agentBalanceUsd, w.dailyCapsUsd.reduce((a, b) => a + b, 0)), 0);
  return sharedCapUsd === null ? all : Math.min(all, sharedCapUsd);
}

/** Total leak reward set aside by the owner across `wallets`, in dollars. */
export function leakRewardUsd(wallets: WalletExposure[]): number {
  return wallets.reduce((sum, w) => sum + Math.max(0, w.rewardUsd ?? 0), 0);
}

/** Both lines of a stolen-key risk view: spendable in 24 hours and set-aside leak reward. */
export function exposureBreakdown(wallets: WalletExposure[], sharedCapUsd: number | null = null): ExposureBreakdown {
  const spendableUsd = mostSpendableUsd(wallets, sharedCapUsd);
  const rewardUsd = leakRewardUsd(wallets);
  return { spendableUsd, rewardUsd, totalUsd: spendableUsd + rewardUsd };
}
