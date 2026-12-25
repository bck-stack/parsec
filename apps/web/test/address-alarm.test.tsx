import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NOBODYS_ED25519, NOBODYS_P256, type AddressView, type WalletView } from "@parsec/sdk/browser";
import { AddressCheck, verdictOf } from "../src/components/AddressCheck.js";
import { SignatureAlarm } from "../src/components/SignatureAlarm.js";

const G = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const C = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const said = (v: AddressView) => [verdictOf(v).title, ...verdictOf(v).lines].join(" ");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("what one stolen key could take", () => {
  const wallet = (over: Partial<WalletView>): WalletView => ({
    kind: "wallet",
    stopped: false,
    agentBalance: [{ code: "XLM", amount: 2 }],
    outOfReach: [{ code: "XLM", amount: 18 }],
    agent: { perPaymentUsd: 1, perDayUsd: 5, spentTodayUsd: 1.5, payees: 2, revoked: false, hidden: false },
    ...over,
  });

  it("is what is left of the day for the agent of a wallet", () => {
    expect(said(wallet({}))).toMatch(/\$3\.50 today.*\$1\.00 per payment and \$5\.00 in 24 hours, and only to 2 approved addresses.*18 XLM/);
    expect([verdictOf(wallet({}), 0.1).title, verdictOf(wallet({}), 0.1).lines[0]]).toEqual(["$0.20 today", "That is all it holds for its agents: 2 XLM."]);
    expect(verdictOf(wallet({ stopped: true })).title).toBe("Nothing");
    expect(verdictOf(wallet({ agent: { ...wallet({}).agent!, revoked: true } })).title).toBe("Nothing");
    expect(said(wallet({ agent: { ...wallet({}).agent!, hidden: true } }))).toMatch(/not on the ledger/);
    expect(said(wallet({ agent: null }))).toMatch(/2 XLM at most/);
  });

  it("is everything for an ordinary account, read by the browser itself", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ signers: [{ key: G, weight: 1, type: "ed25519_public_key" }], thresholds: { med_threshold: 0, high_threshold: 0 }, balances: [{ balance: "1234.5", asset_type: "native" }] })));
    vi.stubGlobal("fetch", fetchImpl);
    render(<AddressCheck state={null} onBack={() => undefined} />);
    fireEvent.change(screen.getByTestId("address-input"), { target: { value: "hello" } });
    fireEvent.click(screen.getByText("Look it up"));
    expect(screen.getByRole("alert").textContent).toMatch(/starts with G or C/);
    fireEvent.change(screen.getByTestId("address-input"), { target: { value: G } });
    fireEvent.change(screen.getByLabelText("Network"), { target: { value: "public" } });
    fireEvent.click(screen.getByText("Look it up"));
    await waitFor(() => expect(screen.getByTestId("address-verdict").textContent).toMatch(/Everything.*1,234\.5 XLM.*lock the owner out/));
    expect(fetchImpl).toHaveBeenCalledWith(`https://horizon.stellar.org/accounts/${G}`);
  });
});

describe("the signature alarm", () => {
  it("makes both keys again and holds a drill that stops the wallet", async () => {
    let on = false;
    const posted: Array<{ finder: string; signatureHex: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/alarm/drill") {
          posted.push(JSON.parse(String(init!.body)));
          on = true;
          return new Response(JSON.stringify({ txHash: "ab".repeat(32) }));
        }
        const base = { raisedAt: null, latestLedger: 100, reward: [{ code: "XLM", amount: 1000 }] };
        const drill = { ...base, contractId: C, vaultId: C, drillLedgers: 24, raisedAt: on ? 100 : null, quietAt: on ? 125 : null, trialXlm: 0.01, payment: on ? { allowed: false, errorName: "TreasuryError::VaultFrozen" } : { allowed: true, errorName: "NONE" } };
        return new Response(JSON.stringify({ ...base, contractId: C, ed25519Hex: NOBODYS_ED25519, p256Hex: NOBODYS_P256, drill }));
      })
    );
    render(<SignatureAlarm onBack={() => undefined} />);
    await waitFor(() => expect(screen.getAllByText("Same key, made here again")).toHaveLength(2));
    expect(screen.getByTestId("signature-alarm").textContent).toMatch(/1,000 test XLM for the finder/);
    expect(screen.getByTestId("drill-payment").textContent).toMatch(/allowed/);
    fireEvent.click(screen.getByTestId("raise-drill"));
    await waitFor(() => expect(screen.getByTestId("drill-payment").textContent).toMatch(/refused/));
    expect(posted[0]!.signatureHex).toMatch(/^[0-9a-f]{128}$/);
    expect(screen.getByTestId("alarm-drill").textContent).toMatch(/Quiet again in ledger 125/);
  });
});
