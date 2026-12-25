import { describe, expect, it } from "vitest";
import { mostSpendableUsd } from "../src/exposure.js";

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
});
