import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import { keyIn } from "../src/openKey.js";
import { AgentChat } from "../src/components/AgentChat.js";
import { SignatureAlarm } from "../src/components/SignatureAlarm.js";
import type { OwnVault } from "../src/ownVault.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const VAULT_1 = "CD3YOOBTLFJINXCEBS6ASXGLGCU4HTQ7GF3SBT6C5W4E26S26QD4LCHI";
const VAULT_2 = "CAFR7XJTVJJK25DIC3HAR3ZVYTR6MUVIUAYC5DRE7TSVOJJCFGKZCNTX";
const OTHER_C = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const AGENT_KP = Keypair.random();
const SUPPLIER = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";

describe("small things on the page", () => {
  it("keyIn prefers PARSEC_VAULT_ID and PARSEC_AGENT_SECRET even when other C... addresses appear earlier in MCP settings", () => {
    const mcp = JSON.stringify({
      mcpServers: {
        other: { env: { CONTRACT: OTHER_C } },
        parsec: {
          env: {
            PARSEC_HIDDEN_LIMITS: JSON.stringify({ payees: [OTHER_C], perTxUsd: 0.05, dailyUsd: 0.1, saltHex: "aa" }),
            PARSEC_VAULT_ID: VAULT_1,
            PARSEC_AGENT_SECRET: AGENT_KP.secret(),
          },
        },
      },
    });
    expect(keyIn(mcp)).toEqual({ vaultId: VAULT_1, agentSecret: AGENT_KP.secret() });
  });

  it("keeps each wallet's AgentChat result when switching Wallet 1 -> Wallet 2 -> Wallet 1", async () => {
    const info = { enabled: true, vaultId: VAULT_1, supplier: SUPPLIER, strangerExample: SUPPLIER, maxMessageChars: 400, systemPrompt: "p" };
    const mkVault = (contractId: string): OwnVault => ({
      contractId,
      agent: AGENT_KP.publicKey(),
      payees: [SUPPLIER],
      perTxUsd: 0.05,
      dailyUsd: 0.1,
      nonce: "0",
      frozen: false,
      buckets: { cold_pq: "140000000", tax_reserve: "40000000", agent_hot: "20000000", total_tracked: "200000000" },
      usdcBuckets: null,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            model: "test/model",
            message: "Pay",
            reply: "Wallet 1 payment settled cleanly.",
            steps: [],
            buckets: { before: null, after: null },
          }),
          { status: 200 }
        )
      )
    );
    const v1 = mkVault(VAULT_1);
    const v2 = mkVault(VAULT_2);
    const { rerender } = render(<AgentChat key={v1.contractId} mode="plain" info={info} vault={v1} opening="Pay 1" />);
    fireEvent.click(screen.getByTestId("agent-send"));
    expect((await screen.findByTestId("agent-result")).textContent).toContain("Wallet 1 payment settled cleanly.");

    rerender(<AgentChat key={v2.contractId} mode="plain" info={info} vault={v2} opening="Pay 2" />);
    expect(screen.queryByTestId("agent-result")).toBeNull();

    rerender(<AgentChat key={v1.contractId} mode="plain" info={info} vault={v1} opening="Pay 1" />);
    expect(screen.getByTestId("agent-result").textContent).toContain("Wallet 1 payment settled cleanly.");
  });

  it("hides raw contract error names in Plain mode on /?view=alarm and shows step progress during the drill", async () => {
    let resolveDrill!: (r: Response) => void;
    const alarmData = {
      contractId: VAULT_1,
      ed25519Hex: "00".repeat(32),
      p256Hex: "00".repeat(65),
      raisedAt: null,
      latestLedger: 100,
      reward: [],
      drill: {
        contractId: VAULT_2,
        vaultId: VAULT_1,
        ed25519Hex: "00".repeat(32),
        p256Hex: "00".repeat(65),
        raisedAt: null,
        quietAt: null,
        latestLedger: 100,
        drillLedgers: 60,
        trialXlm: 0.05,
        reward: [],
        payment: { allowed: false, errorName: "TreasuryError::FleetLockedDown" },
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url === "/api/alarm/drill") return new Promise<Response>((r) => (resolveDrill = r));
        return Promise.resolve(new Response(JSON.stringify(alarmData), { status: 200 }));
      })
    );
    const { rerender } = render(<SignatureAlarm mode="plain" onBack={() => {}} />);
    const payment = await screen.findByTestId("drill-payment");
    expect(payment.textContent).not.toContain("TreasuryError::FleetLockedDown");
    expect(payment.textContent).toContain("because the alarm stopped the wallet");

    fireEvent.click(screen.getByTestId("raise-drill"));
    expect((await screen.findByTestId("drill-step")).textContent).toContain("2/3");
    resolveDrill(new Response(JSON.stringify({ txHash: "aa".repeat(32) }), { status: 200 }));
    await waitFor(() => expect(screen.queryByTestId("drill-step")).toBeNull());

    rerender(<SignatureAlarm mode="technical" onBack={() => {}} />);
    expect(screen.getByTestId("drill-payment").textContent).toContain("TreasuryError::FleetLockedDown");
  });
});
