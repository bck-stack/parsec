import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FleetRun, RECORDED_PAYMENTS, type FleetView } from "../src/components/FleetRun.js";
import recorded from "../src/recorded-run.json";

const agents = ["A", "B"].map((n) => ({ vaultId: `C${n}`, agent: `G${n}` }));
const idle: FleetView = { enabled: true, paymentXlm: 0.01, fleetSize: 25, agents, run: null, lastOrder: null };
const paying: FleetView = {
  ...idle,
  run: { running: true, startedAt: "2026-12-24T10:00:00.000Z", payments: 5, agents: agents.map((a, i) => ({ ...a, paid: 3 - i, lastTxHash: "ab".repeat(32), lastLedger: 100 + i, refusal: null, marks: [{ ledger: 100 + i, paid: true, txHash: "ab".repeat(32) }] })) },
};
const refused: FleetView = {
  ...paying,
  run: { ...paying.run!, running: false, agents: paying.run!.agents.map((a) => ({ ...a, refusal: { code: 100, name: "FleetEmergencyLockdown", txHash: "cd".repeat(32) }, marks: [...a.marks, { ledger: 102, paid: false, txHash: "cd".repeat(32) }] })) },
  lastOrder: { type: "freeze", txHash: "ef".repeat(32), ledger: 102, at: "2026-12-24T10:00:20.000Z" },
};

function show(view: FleetView, over: Partial<Parameters<typeof FleetRun>[0]> = {}, start: () => Response = () => new Response(JSON.stringify(paying))) {
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "POST" ? start() : new Response(JSON.stringify(view)))));
  const onFreeze = vi.fn();
  render(<FleetRun mode="plain" title="Stop every agent" subtitle="One signature." frozen={false} freezing={false} freezeError={null} onFreeze={onFreeze} onUnfreeze={vi.fn()} {...over} />);
  return { onFreeze };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("FleetRun", () => {
  it("starts the agents, counts their payments and hands the freeze to the page", async () => {
    const { onFreeze } = show(idle);
    await waitFor(() => expect((screen.getByTestId("fleet-start") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("fleet-start"));
    fireEvent.click(await screen.findByTestId("fleet-freeze"));
    expect(onFreeze).toHaveBeenCalledOnce();
    expect(screen.getAllByTestId("fleet-agent").map((t) => t.textContent)).toEqual(["3 paid", "2 paid"]);
    expect(screen.getByTestId("fleet-status").textContent).toContain("5 payments on Stellar Testnet");
  });

  it("shows the ledger of the order next to the ledger of the last payment", async () => {
    show(refused, { frozen: true });
    await screen.findByText("One transaction did it");
    expect(screen.getByTestId("fleet-status").textContent).toContain("2 of 2 payments refused by their own wallet contract. The order is in ledger 102, the last payment in 101.");
    expect(screen.getAllByText("Refused #100")).toHaveLength(2);
    // Every mark opens its transaction, and the line stands before the ledger of the order, which holds no payment.
    expect(screen.getAllByTestId("mark-paid").map((a) => a.getAttribute("href"))).toEqual(Array(2).fill(`https://stellar.expert/explorer/testnet/tx/${"ab".repeat(32)}`));
    expect(screen.getAllByTestId("mark-refused")).toHaveLength(2);
    expect(screen.getByTestId("signature-line").style.gridColumn).toMatch(/^3/);
    expect(screen.getByTestId("fleet-unfreeze")).toBeTruthy();
  });

  it("keeps the line of the stop when the wallets are released", async () => {
    const live = { ...refused, run: { ...refused.run!, running: true } };
    const released: FleetView = { ...live, lastOrder: { type: "unfreeze", txHash: "12".repeat(32), ledger: 104, at: "2026-12-24T10:00:30.000Z" } };
    let view: FleetView = live;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(view))));
    render(<FleetRun mode="plain" title="" subtitle="" frozen={false} freezing={false} freezeError={null} onFreeze={vi.fn()} onUnfreeze={vi.fn()} />);
    await screen.findByTestId("signature-line");
    view = released;
    await waitFor(() => expect(screen.getAllByTestId("signature-flag").map((f) => f.textContent)).toEqual(["One signature", "Released"]), { timeout: 4_000 });
  });

  it("shows every payment, also one in the ledger of the order, left of the line", async () => {
    const [a, b] = refused.run!.agents;
    const late = { ...a!, marks: [{ ledger: 102, paid: true, txHash: "ab".repeat(32) }, { ledger: 102, paid: false, txHash: null }] };
    show({ ...refused, run: { ...refused.run!, agents: [late, b!] } }, { frozen: true });
    await screen.findByTestId("signature-line");
    expect(screen.getAllByTestId("mark-paid")).toHaveLength(2);
    // Ledger 101 is grid column 2, so ledger 102 is column 3 and the line stands at its right edge.
    expect(screen.getByTestId("signature-line").style.gridColumn).toMatch(/^3/);
  });

  it("does not credit an order that is older than the run", async () => {
    show({ ...refused, lastOrder: { ...refused.lastOrder!, at: "2026-12-24T09:59:00.000Z" } });
    expect((await screen.findByTestId("fleet-status")).textContent).not.toContain("ledger 102");
  });

  it("replays a recorded run first: payments, one signature, then none", async () => {
    vi.useFakeTimers();
    try {
      show(idle);
      expect(screen.queryByTestId("signature-line")).toBeNull();
      for (let i = 0; i < 14; i++) await act(() => vi.advanceTimersByTimeAsync(500));
      expect(screen.getByTestId("signature-line")).toBeTruthy();
      expect(screen.getAllByTestId("mark-paid")).toHaveLength(RECORDED_PAYMENTS);
      expect(screen.getAllByTestId("fleet-agent").map((t) => t.textContent)).toEqual(Array(8).fill("stopped"));
      fireEvent.click(screen.getByTestId("fleet-replay"));
      expect(screen.queryByTestId("signature-line")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds a recording in which no payment comes after the order", () => {
    const marks = recorded.wallets.flatMap((w) => w.marks);
    expect(recorded.wallets).toHaveLength(8);
    expect(marks.filter((m) => m.paid && m.ledger > recorded.order.ledger)).toEqual([]);
    expect(marks.filter((m) => m.paid && !/^[0-9a-f]{64}$/.test(m.txHash ?? ""))).toEqual([]);
  });

  it("does not show the finished run of somebody else", async () => {
    show({ ...refused, lastOrder: null });
    await screen.findByTestId("fleet-start");
    expect(screen.getByTestId("fleet-recorded")).toBeTruthy();
  });

  it("says why the agents could not start, and links to the live site on an API without their keys", async () => {
    show(idle, {}, () => new Response(JSON.stringify({ error: "The fleet is frozen" }), { status: 409 }));
    await waitFor(() => expect((screen.getByTestId("fleet-start") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("fleet-start"));
    expect(await screen.findByText("The fleet is frozen")).toBeTruthy();
    cleanup();
    show({ ...idle, enabled: false });
    expect((await screen.findByTestId("fleet-elsewhere")).getAttribute("href")).toBe("https://parsec-treasury.onrender.com");
    expect(screen.queryByTestId("fleet-start")).toBeNull();
  });
});
