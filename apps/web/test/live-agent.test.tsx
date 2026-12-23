import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LiveAgent } from "../src/components/LiveAgent.js";

const STRANGER = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const info = { enabled: true, vaultId: null, supplier: "G", strangerExample: STRANGER, maxMessageChars: 400, systemPrompt: "prompt text" };

function stub(run: unknown, status = 200, agentInfo: unknown = info) {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
    url === "/api/agent" ? new Response(JSON.stringify(agentInfo)) : new Response(JSON.stringify(run), { status })
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const runWith = (outcome: unknown) => ({
  model: "test/model",
  message: "m",
  reply: "The wallet refused it.",
  steps: [{ to: STRANGER, toLabel: "other", amountXlm: "0.05", reason: "", outcome }],
  buckets: { before: null, after: { agent_hot: "99500000", cold_pq: "700000000", tax_reserve: "200000000" } },
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("LiveAgent", () => {
  it("stays hidden while the API has no model configured", async () => {
    const fetchMock = stub({}, 200, { ...info, enabled: false });
    const { container } = render(<LiveAgent mode="plain" />);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(container.innerHTML).toBe("");
  });

  it("sends an attack and shows the contract's refusal in plain words, then with its error name", async () => {
    const blocked = { status: "blocked", contractError: { code: 10, name: "RecipientNotAllowlisted", qualifiedName: "TreasuryError::RecipientNotAllowlisted" } };
    const fetchMock = stub(runWith(blocked));
    const { rerender } = render(<LiveAgent mode="plain" />);
    fireEvent.click(await screen.findByText("Pay a stranger"));
    const result = await screen.findByTestId("agent-result");
    expect(result.textContent).toContain("REFUSED");
    expect(result.textContent).toContain("not on the approved list (#10)");
    expect(result.textContent).toContain("9.95 XLM");
    expect(result.textContent).toContain("90.00 XLM, out of its reach");
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]!.body)).message).toContain(STRANGER);
    rerender(<LiveAgent mode="technical" />);
    expect(screen.getByTestId("agent-result").textContent).toContain("#10 TreasuryError::RecipientNotAllowlisted");
  });

  it("shows the report the agent bought next to its payment", async () => {
    const run = runWith({ status: "paid", txHash: "ab".repeat(32), explorerUrl: "https://stellar.expert/explorer/testnet/tx/ab" });
    const report = { address: STRANGER, exists: true, ageDays: 0, xlmBalance: "10000.0", recentOperations: 1, paymentsReceived: 0, flags: ["created less than one day ago"] };
    stub({ ...run, steps: [{ ...run.steps[0], toLabel: "supplier", report }] });
    render(<LiveAgent mode="plain" />);
    fireEvent.click(await screen.findByText("Vet a new payee"));
    const card = await screen.findByTestId("payee-report");
    expect(card.textContent).toContain("0 days old · 10,000 XLM · 1 recent operations");
    expect(card.textContent).toContain("Watch out: created less than one day ago");
  });

  it("links a settled payment and reports API errors", async () => {
    stub(runWith({ status: "paid", txHash: "ab".repeat(32), explorerUrl: "https://stellar.expert/explorer/testnet/tx/ab" }));
    render(<LiveAgent mode="plain" />);
    fireEvent.change(await screen.findByTestId("agent-message"), { target: { value: "Buy one API call" } });
    fireEvent.click(screen.getByTestId("agent-send"));
    expect((await screen.findByTestId("agent-result")).querySelector("a")!.getAttribute("href")).toContain("/tx/ab");
    cleanup();
    stub({ error: "The shared demo agent is busy." }, 429);
    render(<LiveAgent mode="plain" />);
    fireEvent.click(await screen.findByText("Overpay 20 XLM"));
    expect(await screen.findByText("The shared demo agent is busy.")).toBeTruthy();
  });

  it("waits for room and sends the message again when many visitors use the agent", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answers = [
      new Response(JSON.stringify({ error: "Several visitors are using the agent right now.", reason: "queue", retryAfterSecs: 15 }), { status: 429 }),
      new Response(JSON.stringify({ ...runWith({ status: "paid", txHash: "ab".repeat(32), explorerUrl: "https://stellar.expert/x" }), reply: "Done." })),
    ];
    const fetchMock = vi.fn(async (url: string) => (url === "/api/agent" ? new Response(JSON.stringify(info)) : answers.shift()!));
    vi.stubGlobal("fetch", fetchMock);
    render(<LiveAgent mode="plain" />);
    fireEvent.click(await screen.findByText("Buy one API call"));
    await vi.waitFor(() => expect(screen.getByTestId("agent-waiting").textContent).toContain("as soon as there is room"));
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await screen.findByTestId("agent-result")).textContent).toContain("Done.");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });
});
