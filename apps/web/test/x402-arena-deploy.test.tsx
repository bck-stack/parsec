import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { X402Arena } from "../src/components/X402Arena.js";
import { DeployOwnVault } from "../src/components/DeployOwnVault.js";
import { FleetTopology } from "../src/components/FleetTopology.js";
import { COPY, MISSION_TABS } from "../src/copy.js";
import type { ParsecState } from "../src/types.js";

const MERCHANT = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const VAULT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

function state(extra: Partial<ParsecState> = {}): ParsecState {
  return {
    protocolVersion: 30,
    network: "Stellar Testnet",
    latestLedger: 1,
    activeChannelId: "1",
    contracts: { priceGuardId: "", fleetManagerId: "", channelId: "", treasuryVaults: [], xlmSacId: "", reflectorOracleId: "" },
    channel: null,
    priceGuard: null,
    merchantPublicKey: MERCHANT,
    ...extra,
  } as ParsecState;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Mission Control landing order", () => {
  it("leads with the agent spend firewall, then the fleet freeze, self-service and proofs", () => {
    expect(MISSION_TABS).toEqual(["redteam", "qday", "deploy", "stream"]);
    expect(COPY.plain.heroTitle).toBe("Cap what your AI agents spend. Stop them all at once.");
    expect(COPY.technical.heroTitle.startsWith("Cap what your AI agents spend")).toBe(true);
    expect(COPY.technical.tabs.qday[0]).toContain("25-Vault");
  });
});

describe("X402Arena", () => {
  it("decodes a live PAYMENT-REQUIRED challenge and shows the recorded Proof #14", async () => {
    const required = {
      x402Version: 2,
      accepts: [{ scheme: "exact", network: "stellar:testnet", asset: VAULT, amount: "500000", payTo: MERCHANT, maxTimeoutSeconds: 60 }],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": btoa(JSON.stringify(required)) } }))
    );
    render(
      <X402Arena
        mode="technical"
        state={state({
          proofs: {
            x402AgentPayment: {
              label: "Proof #14",
              txHash: "ab".repeat(32),
              explorerUrl: "https://stellar.expert/explorer/testnet/tx/" + "ab".repeat(32),
              payer: VAULT,
              payTo: MERCHANT,
              amountStroops: "500000",
              agentHotBeforeStroops: "10000000",
              agentHotAfterStroops: "9500000",
              coldPqStroops: "70000000",
              taxReserveStroops: "20000000",
              blocked: {
                overCap: { amountStroops: "200000000", contractError: "ContractError #13 (TreasuryError::PerTxCapExceeded)" },
                attackerPayTo: { amountStroops: "500000", payTo: MERCHANT, contractError: "ContractError #10 (TreasuryError::RecipientNotAllowlisted)" },
              },
            } as never,
          },
        })}
      />
    );
    expect(screen.getByText(/AgentHot -0.0500 XLM/)).toBeTruthy();
    expect(screen.getByText(/PerTxCapExceeded/)).toBeTruthy();
    expect(screen.getByText(/RecipientNotAllowlisted/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /0.05 XLM service/ }));
    await waitFor(() => expect(screen.getByText(/PAYMENT-REQUIRED \(x402 v2\)/)).toBeTruthy());
    expect(screen.getByText("exact / stellar:testnet")).toBeTruthy();
  });
});

describe("DeployOwnVault", () => {
  it("prefills the independent merchant and explains a disabled deploy", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            deployer: null,
            networkPassphrase: "Test SDF Network ; September 2015",
            priceGuardId: "",
            xlmSacId: "",
            limits: { maxPerTxUsd: 100, maxDailyUsd: 1000, maxAllowlist: 5, perIpPerHour: 3, globalPerDay: 40 },
            enabled: false,
          }),
          { status: 200 }
        )
      )
    );
    render(<DeployOwnVault state={state()} mode="plain" />);
    expect((screen.getByPlaceholderText("G... or C...") as HTMLInputElement).value).toBe(MERCHANT);
    await waitFor(() => expect(screen.getByText(/Self-service deploys are disabled/)).toBeTruthy());
    expect((screen.getByRole("button", { name: /Create my wallet/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("FleetTopology 25-vault proof", () => {
  it("surfaces 25 vaults frozen in 1 ledger with the live O(1) CPU numbers", () => {
    render(
      <FleetTopology
        mode="technical"
        state={state({
          fleet: { fleetSize: 25, lockdownActive: false } as never,
          fleetLockdownCpu: { vaults3: 3_960_000, vaults25: 3_961_000 },
        })}
      />
    );
    expect(screen.getByText(/25 vaults frozen in 1 ledger/, { selector: "span" })).toBeTruthy();
    expect(screen.getByText(/22 more on the same pointer/)).toBeTruthy();
    expect(screen.getByText(/3,960,000 @ 3 vaults/)).toBeTruthy();
  });
});
