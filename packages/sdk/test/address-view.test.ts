import { describe, expect, it, vi } from "vitest";
import { accountView, readAccount } from "../src/index.js";

const KEY = (n: string) => `G${n.repeat(55)}`;
const account = (signers: Array<[string, number, string?]>, thresholds: [number, number], balances = [{ balance: "5.0000000", asset_type: "native" }]) => ({
  signers: signers.map(([key, weight, type]) => ({ key, weight, type: type ?? "ed25519_public_key" })),
  thresholds: { med_threshold: thresholds[0], high_threshold: thresholds[1] },
  balances,
});

describe("what one stolen key takes from an account", () => {
  it("is everything from an ordinary one, whose thresholds are 0", () => {
    const view = accountView(
      account([[KEY("A"), 1]], [0, 0], [
        { balance: "2.5000000", asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: KEY("B") } as never,
        { balance: "0.0000000", asset_type: "credit_alphanum4", asset_code: "AED", asset_issuer: KEY("B") } as never,
        { balance: "5.0000000", asset_type: "native" },
      ])
    );
    expect(view.singleKeys).toBe(1);
    expect(view.keys[0]).toMatchObject({ canPay: true, canTakeOver: true });
    expect(view.balances).toEqual([{ code: "XLM", issuer: null, amount: 5 }, { code: "USDC", issuer: KEY("B"), amount: 2.5 }]);
  });

  it("is nothing when several have to sign", () => {
    const view = accountView(account([[KEY("A"), 1], [KEY("B"), 1], [KEY("C"), 1]], [2, 3]));
    expect(view.singleKeys).toBe(0);
    expect(view.keys.every((k) => !k.canPay && !k.canTakeOver)).toBe(true);
  });

  it("tells a key that pays from one that also takes over", () => {
    const view = accountView(account([[KEY("A"), 5], [KEY("B"), 2], [KEY("C"), 0]], [2, 5]));
    expect(view.keys.map((k) => [k.canPay, k.canTakeOver])).toEqual([[true, true], [true, false]]);
  });

  it("counts a key that only reaches the high threshold, because it can lower the other one", () => {
    expect(accountView(account([[KEY("A"), 3]], [9, 3])).keys[0]).toMatchObject({ canPay: true, canTakeOver: true });
  });

  it("does not count a transaction signed in advance as a key", () => {
    expect(accountView(account([[KEY("A"), 9, "preauth_tx"]], [1, 1])).singleKeys).toBe(0);
  });

  it("says when there is no such account, and when the server fails", async () => {
    const answer = (status: number) => vi.fn(async () => ({ status, ok: false })) as unknown as typeof fetch;
    await expect(readAccount(KEY("A"), "https://horizon.test", answer(404))).resolves.toEqual({ kind: "missing" });
    await expect(readAccount(KEY("A"), "https://horizon.test", answer(503))).rejects.toThrow("HTTP 503");
  });
});
