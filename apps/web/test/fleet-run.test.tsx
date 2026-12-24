import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FleetRun, type FleetView } from "../src/components/FleetRun.js";

const agents = ["A", "B"].map((n) => ({ vaultId: `C${n}`, agent: `G${n}` }));
const idle: FleetView = { enabled: true, paymentXlm: 0.01, fleetSize: 25, agents, run: null, lastOrder: null };
const paying: FleetView = {
  ...idle,
  run: { running: true, startedAt: "2026-12-24T10:00:00.000Z", payments: 5, agents: agents.map((a, i) => ({ ...a, paid: 3 - i, lastTxHash: "ab".repeat(32), lastLedger: 100 + i, refusal: null })) },
};
const refused: FleetView = {
  ...paying,
  run: { ...paying.run!, running: false, agents: paying.run!.agents.map((a) => ({ ...a, refusal: { code: 100, name: "FleetEmergencyLockdown", txHash: "cd".repeat(32) } })) },
  lastOrder: { type: "freeze", txHash: "ef".repeat(32), ledger: 102, at: "2026-12-24T10:00:20.000Z" },
};

function show(view: FleetView, over: Partial<Parameters<typeof FleetRun>[0]> = {}, start: () => Response = () => new Response(JSON.stringify(paying))) {
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "POST" ? start() : new Response(JSON.stringify(view)))));
  const onFreeze = vi.fn();
  render(<FleetRun mode="plain" frozen={false} freezing={false} freezeError={null} onFreeze={onFreeze} onUnfreeze={vi.fn()} {...over} />);
  return { onFreeze };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("FleetRun", () => {
  it("starts the agents, counts their payments and hands the freeze to the page", async () => {
    const { onFreeze } = show(idle);
    fireEvent.click(await screen.findByTestId("fleet-start"));
    fireEvent.click(await screen.findByTestId("fleet-freeze"));
    expect(onFreeze).toHaveBeenCalledOnce();
    expect(screen.getAllByTestId("fleet-agent").map((t) => t.textContent)).toEqual([expect.stringContaining("3payments"), expect.stringContaining("2payments")]);
    expect(screen.getByTestId("fleet-status").textContent).toContain("5 payments on Stellar Testnet");
  });

  it("shows the ledger of the order next to the ledger of the last payment", async () => {
    show(refused, { frozen: true });
    expect((await screen.findByTestId("fleet-status")).textContent).toContain("2 of 2 payments refused by their own wallet contract. The order is in ledger 102, the last payment in 101.");
    expect(screen.getAllByText("Refused #100")).toHaveLength(2);
    expect(screen.getByTestId("fleet-unfreeze")).toBeTruthy();
  });

  it("does not credit an order that is older than the run", async () => {
    show({ ...refused, lastOrder: { ...refused.lastOrder!, at: "2026-12-24T09:59:00.000Z" } });
    expect((await screen.findByTestId("fleet-status")).textContent).not.toContain("ledger 102");
  });

  it("says why the agents could not start, and stays away on an API without their keys", async () => {
    show(idle, {}, () => new Response(JSON.stringify({ error: "The fleet is frozen" }), { status: 409 }));
    fireEvent.click(await screen.findByTestId("fleet-start"));
    expect(await screen.findByText("The fleet is frozen")).toBeTruthy();
    cleanup();
    show({ ...idle, enabled: false });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("fleet-run")).toBeNull();
    cleanup();
    const recorded = { txHash: "ab".repeat(32), explorerUrl: "https://stellar.expert/explorer/testnet/tx/ab", paymentsBefore: 15, agents: Array(8).fill({}) } as never;
    show({ ...idle, enabled: false }, { recorded });
    expect((await screen.findByTestId("fleet-recorded")).textContent).toContain("One signature stopped 8 paying wallets");
  });
});
