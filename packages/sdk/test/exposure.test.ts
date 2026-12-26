import { describe, expect, it } from "vitest";
import { exposureBreakdown, leakRewardUsd, mostSpendableUsd } from "../src/exposure.js";

describe("mostSpendableUsd", () => {
  it("is the cap when the wallet holds more, and the balance when it holds less", () => {
    expect(mostSpendableUsd([{ dailyCapsUsd: [0.1], agentBalanceUsd: 8 }])).toBeCloseTo(0.1);
    expect(mostSpendableUsd([{ dailyCapsUsd: [5], agentBalanceUsd: 0.7 }])).toBeCloseTo(0.7);
  });

  it("counts every key and every wallet, up to the shared cap", () => {
    const wallets = [
      { dailyCapsUsd: [0.1, 0.1], agentBalanceUsd: 8 },
      { dailyCapsUsd: [0.5], agentBalanceUsd: 8 },
    ];
    expect(mostSpendableUsd(wallets)).toBeCloseTo(0.7);
    expect(mostSpendableUsd(wallets, 0.3)).toBeCloseTo(0.3);
    expect(mostSpendableUsd(wallets, 3)).toBeCloseTo(0.7);
    expect(mostSpendableUsd([])).toBe(0);
  });

  it("reports set-aside leak rewards alongside spendable exposure", () => {
    const wallets = [
      { dailyCapsUsd: [0.1], agentBalanceUsd: 8, rewardUsd: 0.25 },
      { dailyCapsUsd: [0.5], agentBalanceUsd: 8, rewardUsd: 0.15 },
    ];
    expect(leakRewardUsd(wallets)).toBeCloseTo(0.4);
    expect(exposureBreakdown(wallets, 0.3)).toEqual({
      spendableUsd: expect.closeTo(0.3, 6),
      rewardUsd: expect.closeTo(0.4, 6),
      totalUsd: expect.closeTo(0.7, 6),
    });
    expect(leakRewardUsd([{ dailyCapsUsd: [0.1], agentBalanceUsd: 8 }])).toBe(0);
  });
});
