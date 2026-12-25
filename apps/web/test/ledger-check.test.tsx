import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import * as sdk from "@parsec/sdk/browser";
import { LedgerCheck } from "../src/components/LedgerCheck.js";
import type { ParsecState } from "../src/types.js";

vi.mock("@parsec/sdk/browser", async (original) => ({ ...(await original<typeof sdk>()), checkClaims: vi.fn(), checkCode: vi.fn() }));

const state = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../../deployments/testnet.json"), "utf8")) as ParsecState;
const show = (s: ParsecState | null = state) => <LedgerCheck state={s} stateError={null} onBack={() => {}} />;
const answer = (statusOf: (index: number) => sdk.ClaimResult["status"]) =>
  vi.mocked(sdk.checkClaims).mockImplementation(async (_read, claims, onResult) =>
    claims.map((claim, i) => {
      const status = statusOf(i);
      const result: sdk.ClaimResult = { claim, status, problems: status === "confirmed" ? [] : [`problem ${i}`] };
      onResult?.(result);
      return result;
    }),
  );
const summary = () => screen.getByTestId("ledger-check-summary").textContent;

beforeEach(() => {
  vi.mocked(sdk.checkClaims).mockReset();
  vi.mocked(sdk.checkCode).mockReset().mockResolvedValue([{ name: "Wallet", ok: true, detail: "47,021 bytes" }]);
});
afterEach(cleanup);

describe("LedgerCheck", () => {
  it("starts by itself, once, as soon as the list of claims is there", async () => {
    answer(() => "confirmed");
    const { rerender } = render(show(null));
    expect(screen.getByText("Loading the list of claims...")).toBeTruthy();
    rerender(show());
    rerender(show({ ...state }));
    await waitFor(() => expect(summary()).toMatch(/^87 of 87 confirmedIncluding the 21 payments that had to fail/));
    expect(sdk.checkClaims).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("ledger-check-code").textContent).toContain("47,021 bytes");
  });

  it("shows what is not as claimed apart from what Stellar did not answer", async () => {
    answer((i) => (i === 0 ? "wrong" : i === 1 ? "unanswered" : "confirmed"));
    render(show());
    await waitFor(() => expect(summary()).toMatch(/^85 of 87 confirmed1 not as claimed\. 1 without an answer/));
    expect(screen.getByText("Not so")).toBeTruthy();
    expect(screen.getByText("No answer")).toBeTruthy();
    expect(screen.getByText("problem 0")).toBeTruthy();
  });

  it("says so when Stellar's server cannot be reached", async () => {
    answer(() => "confirmed");
    vi.mocked(sdk.checkCode).mockRejectedValue(new Error("Network Error"));
    render(show());
    expect(await screen.findByText(/Stellar's server gave no answer \(Network Error\)/)).toBeTruthy();
  });
});
