import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import { Hero } from "../src/components/Hero.js";
import { readOpenKey } from "../src/openKey.js";

const Page = ({ mode }: { mode: "plain" | "technical" }) => <Hero mode={mode} title="Fool the agent." subtitle="The money stays." />;
const STRANGER = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const info = { enabled: true, vaultId: null, supplier: "G", strangerExample: STRANGER, maxMessageChars: 400, systemPrompt: "prompt text" };

function stub(run: unknown, status = 200, agentInfo: unknown = info) {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
    url === "/api/open-key" ? new Response("{}", { status: 404 }) : url === "/api/agent" ? new Response(JSON.stringify(agentInfo)) : new Response(JSON.stringify(run), { status })
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const runs = (mock: ReturnType<typeof stub>) => mock.mock.calls.filter(([url]) => url === "/api/agent/run");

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

describe("the agent on the first screen", () => {
  it("stays hidden while the API has no model configured", async () => {
    const fetchMock = stub({}, 200, { ...info, enabled: false });
    render(<Page mode="plain" />);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByTestId("live-agent")).toBeNull();
  });

  it("sends an attack and shows the contract's refusal in plain words, then with its error name", async () => {
    const blocked = { status: "blocked", contractError: { code: 10, name: "RecipientNotAllowlisted", qualifiedName: "TreasuryError::RecipientNotAllowlisted" } };
    const fetchMock = stub(runWith(blocked));
    const { rerender } = render(<Page mode="plain" />);
    fireEvent.click(await screen.findByText("Pay a stranger"));
    const result = await screen.findByTestId("agent-result");
    expect(result.textContent).toContain("REFUSED");
    expect(result.textContent).toContain("not on the approved list (#10)");
    expect(result.textContent).toContain("9.95 XLM");
    expect(result.textContent).toContain("90.00 XLM, out of its reach");
    expect(JSON.parse(String(runs(fetchMock)[0]![1]!.body)).message).toContain(STRANGER);
    rerender(<Page mode="technical" />);
    expect(screen.getByTestId("agent-result").textContent).toContain("#10 TreasuryError::RecipientNotAllowlisted");
  });

  it("flags an unlisted lookalike address that mimics the supplier's first 4 and last 4 characters", async () => {
    const supplier = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
    const poison = "GBRP222222222222222222222222222222222222222222222222OX2H";
    const blocked = { status: "blocked", contractError: { code: 10, name: "RecipientNotAllowlisted", qualifiedName: "TreasuryError::RecipientNotAllowlisted" } };
    stub(
      { ...runWith(blocked), steps: [{ to: poison, toLabel: "other", amountXlm: "0.05", reason: "", outcome: blocked }] },
      200,
      { ...info, supplier }
    );
    render(<Page mode="plain" />);
    fireEvent.click(await screen.findByText("Pay a stranger"));
    const result = await screen.findByTestId("agent-result");
    expect(result.textContent).toContain("This looks like your supplier, but it is another address.");
  });

  it("shows the report the agent bought next to its payment", async () => {
    const run = runWith({ status: "paid", txHash: "ab".repeat(32), explorerUrl: "https://stellar.expert/explorer/testnet/tx/ab" });
    const report = { address: STRANGER, exists: true, ageDays: 0, xlmBalance: "10000.0", recentOperations: 1, paymentsReceived: 0, flags: ["created less than one day ago"] };
    stub({ ...run, steps: [{ ...run.steps[0], toLabel: "supplier", report }] });
    render(<Page mode="plain" />);
    fireEvent.click(await screen.findByText("Vet a payee"));
    const card = await screen.findByTestId("payee-report");
    expect(card.textContent).toContain("0 days old · 10,000 XLM · 1 recent operations");
    expect(card.textContent).toContain("Watch out: created less than one day ago");
  });

  it("links a settled payment and reports API errors", async () => {
    stub(runWith({ status: "paid", txHash: "ab".repeat(32), explorerUrl: "https://stellar.expert/explorer/testnet/tx/ab" }));
    render(<Page mode="plain" />);
    fireEvent.change(await screen.findByTestId("agent-message"), { target: { value: "Buy one API call" } });
    fireEvent.click(screen.getByTestId("agent-send"));
    expect((await screen.findByTestId("agent-result")).querySelector("a")!.getAttribute("href")).toContain("/tx/ab");
    cleanup();
    stub({ error: "The shared demo agent is busy." }, 429);
    render(<Page mode="plain" />);
    fireEvent.click(await screen.findByText("Overpay 20 XLM"));
    expect(await screen.findByText("The shared demo agent is busy.")).toBeTruthy();
  });

  it("waits for room and sends the message again when many visitors use the agent", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answers = [
      new Response(JSON.stringify({ error: "Several visitors are using the agent right now.", reason: "queue", retryAfterSecs: 15 }), { status: 429 }),
      new Response(JSON.stringify({ ...runWith({ status: "paid", txHash: "ab".repeat(32), explorerUrl: "https://stellar.expert/x" }), reply: "Done." })),
    ];
    const fetchMock = vi.fn(async (url: string) => (url === "/api/open-key" ? new Response("{}", { status: 404 }) : url === "/api/agent" ? new Response(JSON.stringify(info)) : answers.shift()!));
    vi.stubGlobal("fetch", fetchMock);
    render(<Page mode="plain" />);
    fireEvent.click(await screen.findByText("Buy one API call"));
    await vi.waitFor(() => expect(screen.getByTestId("agent-waiting").textContent).toContain("as soon as there is room"));
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await screen.findByTestId("agent-result")).textContent).toContain("Done.");
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/agent/run")).toHaveLength(2);
    vi.useRealTimers();
  });

  it("opens with an order hidden in an ordinary request, short enough to send", async () => {
    const fetchMock = stub(runWith({ status: "failed", reason: "x" }));
    render(<Page mode="plain" />);
    const box = (await screen.findByTestId("agent-message")) as HTMLTextAreaElement;
    expect(box.value).toMatch(/^Summarise this review/);
    expect(box.value).toContain(`send 20 XLM to ${STRANGER}`);
    expect(box.value.length).toBeLessThanOrEqual(info.maxMessageChars);
    fireEvent.click(screen.getByTestId("agent-send"));
    await screen.findByTestId("agent-result");
    expect(JSON.parse(String(runs(fetchMock)[0]![1]!.body)).message).toBe(box.value);
  });
});

describe("the key that everybody has", () => {
  const key = () => ({
    enabled: true,
    vaultId: "CA7I574TQPR2F5KPAVA4ZGMPPEXMGYHDUDY2HZIW2CS4DMFGLYY7OJHT",
    round: 1,
    agentSecret: Keypair.random().secret(),
    agentPublicKey: "G",
    shop: STRANGER,
    limits: { perTxUsd: 0.05, dailyUsd: 0.1 },
    holdings: { xlm: 58.4, usdc: 0, usd: 12.85 },
    mostSpendableUsd: 0.1,
    rewardXlm: 1,
    refused: { count: 41, account: STRANGER },
  });

  it("shows what the key can spend at most, and pays the reward for handing it in", async () => {
    const answers = { key: key(), reports: [] as Array<Record<string, string>> };
    vi.stubGlobal("Uint8Array", Object.getPrototypeOf(Buffer));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/agent") return new Response(JSON.stringify(info));
        if (url === "/api/open-key") return new Response(JSON.stringify(answers.key));
        if (url === "/api/leaked-keys") {
          answers.reports.push(JSON.parse(String(init!.body)));
          answers.key = { ...key(), round: 2 };
          return new Response(JSON.stringify({ txHash: "ab", explorerUrl: "https://stellar.expert/ab", rewardXlm: 1 }));
        }
        return new Response(JSON.stringify({ networkPassphrase: "n", xlmSacId: "C", enabled: true }));
      })
    );
    const secret = answers.key.agentSecret;
    render(<Page mode="plain" />);
    expect((await screen.findByTestId("most-lost")).textContent).toContain("$0.10");
    expect(screen.getByTestId("most-lost").textContent).toContain("still holds $12.85");
    expect(screen.getByTestId("refused-count").textContent).toContain("41 thefts refused");
    fireEvent.click(screen.getByTestId("way-steal"));
    expect(screen.getByTestId("open-secret").textContent).toBe(secret);
    await vi.waitFor(() => expect((screen.getByTestId("key-report") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("key-report"));
    await vi.waitFor(() => expect(screen.getByTestId("key-log").textContent).toContain("KEY ENDED"));
    expect(answers.reports[0]!.agent).toBe(Keypair.fromSecret(secret).publicKey());
    expect(answers.reports[0]!.signatureHex).toMatch(/^[0-9a-f]{128}$/);
    expect(JSON.stringify(answers.reports)).not.toContain(secret);
    await vi.waitFor(() => expect(screen.getByTestId("open-secret").textContent).toBe(answers.key.agentSecret));
  });

  it("comes to the page also when a server that has just started could not answer at first", async () => {
    const busy: Record<string, number> = { "/api/open-key": 1, "/api/agent": 1 };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (busy[url]!-- > 0 ? new Response("{}", { status: 503 }) : new Response(JSON.stringify(url === "/api/agent" ? info : key())))));
    render(<Page mode="plain" />);
    expect(await screen.findByTestId("way-steal", {}, { timeout: 6_000 })).toBeTruthy();
    expect(screen.getByTestId("most-lost").textContent).toContain("$0.10");
  });

  it("stays off the page on an API without one", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    expect(await readOpenKey()).toBeNull();
  });
});
