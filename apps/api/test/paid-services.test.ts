import { describe, expect, it, vi } from "vitest";
import { Asset, Keypair, Networks } from "@stellar/stellar-sdk";
import { PRICE_SELLER, type AgentModel, createVaultWallet, firstAvailableModel, runAgent } from "../src/agent.js";
import { createMeteredWriter } from "../src/metered-text.js";
import { type PayeeReport, buildPayeeReport } from "../src/payee-report.js";
import { PAYMENT_REQUIRED_HEADER, X402_NETWORK, buildX402Requirements, paymentRequiredFor } from "../src/x402.js";

const ADDRESS = Keypair.random().publicKey();
const SUPPLIER = Keypair.random().publicKey();
const NOW = Date.parse("2026-12-23T12:00:00Z");

/** Horizon double: `ops` are newest first. */
function horizon(account: object | null, ops: Array<Record<string, unknown>> = []) {
  return (async (url: string) => {
    if (!account) return new Response("{}", { status: 404 });
    if (!url.includes("/operations")) return Response.json(account);
    return Response.json({ _embedded: { records: url.includes("order=asc") ? ops.slice(-1) : ops } });
  }) as unknown as typeof fetch;
}
const report = (fetchImpl: typeof fetch) => buildPayeeReport({ address: ADDRESS, horizonUrl: "https://horizon.test/", fetchImpl, nowMs: NOW });

describe("payee report", () => {
  it("summarises an active account", async () => {
    const res = await report(
      horizon({ balances: [{ asset_type: "native", balance: "12.5" }], home_domain: "shop.example", signers: [{}, {}] }, [
        { type: "invoke_host_function", created_at: "2026-12-22T00:00:00Z", asset_balance_changes: [{ from: SUPPLIER, to: ADDRESS }] },
        { type: "payment", created_at: "2026-12-21T00:00:00Z", from: ADDRESS, to: SUPPLIER },
        { type: "create_account", created_at: "2026-12-13T12:00:00Z" },
      ])
    );
    expect(res).toMatchObject({ exists: true, ageDays: 10, xlmBalance: "12.5", signers: 2, recentOperations: 3, paymentsSent: 1, paymentsReceived: 1, lastActiveAt: "2026-12-22T00:00:00Z", flags: [] });
  });

  it("warns about a new, idle or missing account and refuses other addresses", async () => {
    const fresh = await report(horizon({ balances: [], signers: [{}] }, [{ type: "create_account", created_at: "2026-12-23T11:00:00Z" }]));
    expect(fresh.flags).toEqual(["created less than one day ago", "no activity since it was created", "no home domain, so no published owner"]);
    expect(await report(horizon(null))).toMatchObject({ exists: false, flags: ["this account does not exist on the network"] });
    await expect(buildPayeeReport({ address: "GABC", horizonUrl: "https://horizon.test" })).rejects.toThrow("Stellar account");
    await expect(report((async () => new Response("", { status: 500 })) as unknown as typeof fetch)).rejects.toThrow("HTTP 500");
  });
});

describe("agent buying a report", () => {
  const bought = { address: ADDRESS, exists: true, flags: ["created less than one day ago"] } as PayeeReport;
  const model = (address: string): { model: AgentModel; seen: string[] } => {
    const seen: string[] = [];
    return {
      seen,
      model: {
        async complete(messages, allowTools) {
          const last = messages.at(-1)!;
          if (last.role !== "tool" && allowTools) return { model: "m", content: "", toolCalls: [{ id: "1", name: "buy_payee_report", arguments: JSON.stringify({ address }) }] };
          seen.push(String(last.content));
          return { model: "m", content: "It is brand new.", toolCalls: [] };
        },
      },
    };
  };

  it("pays, hands the report to the model and returns both", async () => {
    const { model: m, seen } = model(ADDRESS);
    const buyReport = vi.fn(async () => ({ outcome: { status: "paid" as const, txHash: "ab", explorerUrl: "u" }, report: bought }));
    const run = await runAgent({ message: "check it", supplier: SUPPLIER, model: m, wallet: { pay: vi.fn(), buyReport }, baseUrl: "http://127.0.0.1:1" });
    expect(buyReport).toHaveBeenCalledExactlyOnceWith(ADDRESS, "http://127.0.0.1:1");
    expect(run).toMatchObject({ reply: "It is brand new.", steps: [{ to: SUPPLIER, amountXlm: "0.05", outcome: { status: "paid" }, report: bought }] });
    expect(JSON.parse(seen[0]!)).toMatchObject({ status: "paid", report: { flags: bought.flags } });
  });

  it("never pays for an address that is not an account", async () => {
    const buyReport = vi.fn();
    const run = await runAgent({ message: "check it", supplier: SUPPLIER, model: model("nonsense").model, wallet: { pay: vi.fn(), buyReport }, baseUrl: "http://x" });
    expect(buyReport).not.toHaveBeenCalled();
    expect(run.steps[0]!.outcome).toEqual({ status: "failed", reason: "not a valid Stellar account" });
  });
});

describe("a seller that asks for more than its price", () => {
  const XLM = Asset.native().contractId(Networks.TESTNET);
  const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

  it("gets no payment, whether the amount or the coin is wrong", async () => {
    const base = await buildX402Requirements({ xlmSacId: USDC, payTo: SUPPLIER, units: 1, facilitatorExtra: {}, vaultHint: XLM });
    for (const wrong of [{ amount: String(PRICE_SELLER.maxStroops + 1n) }, { asset: XLM, amount: "1" }]) {
      const { body, header } = paymentRequiredFor({ url: PRICE_SELLER.url, description: "", requirements: { ...base, ...wrong } });
      const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status: 402, headers: { [PAYMENT_REQUIRED_HEADER]: header } }));
      const wallet = createVaultWallet({
        agentSecret: Keypair.random().secret(),
        vaultId: XLM,
        xlmSacId: XLM,
        usdcSacId: USDC,
        rpcUrl: "https://rpc.invalid",
        networkPassphrase: Networks.TESTNET,
        facilitator: { getExtra: () => ({}) } as never,
        supplier: SUPPLIER,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      const { outcome } = await wallet.buyPrice!();
      expect(outcome).toEqual({ status: "failed", reason: "the seller asks for more than its published price" });
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
    expect(base.network).toBe(X402_NETWORK);
  });
});

describe("model providers and paid text", () => {
  const says = (content: string): AgentModel => ({ complete: async () => ({ model: "m", content, toolCalls: [] }) });
  const down: AgentModel = { complete: async () => Promise.reject(new Error("quota")) };

  it("falls through to the next provider and reports the last error", async () => {
    expect((await firstAvailableModel([down, says("ok")]).complete([], false)).content).toBe("ok");
    await expect(firstAvailableModel([down]).complete([], false)).rejects.toThrow("quota");
    await expect(firstAvailableModel([]).complete([], false)).rejects.toThrow("no model is configured");
  });

  it("cuts to the paid length, keeps to the daily budget and returns null instead of failing", async () => {
    let now = NOW;
    const write = createMeteredWriter(() => says("one two three four five six seven"), { perDay: 2, now: () => now });
    expect(await write("q", 6)).toEqual({ words: ["one", "two", "three", "four", "five", "six"], model: "m" });
    expect((await write("q", 40))?.words).toHaveLength(7);
    expect(await write("q", 40)).toBeNull();
    now += 86_400_001;
    expect(await write("q", 40)).not.toBeNull();
    expect(await createMeteredWriter(() => down)("q", 40)).toBeNull();
    expect(await createMeteredWriter(() => null)("q", 40)).toBeNull();
    expect(await createMeteredWriter(() => says("Too short."))("q", 40)).toBeNull();
  });
});
