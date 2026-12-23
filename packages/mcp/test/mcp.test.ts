import { describe, expect, it, vi } from "vitest";
import { createToolHandlers, summarizeSseStream, type McpRuntimeConfig } from "../src/tools.js";

const SAMPLE_CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

const TEST_CONFIG: McpRuntimeConfig = {
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
  apiUrl: "http://127.0.0.1:8787",
  contracts: {
    priceGuardId: SAMPLE_CONTRACT,
    fleetManagerId: SAMPLE_CONTRACT,
    channelId: SAMPLE_CONTRACT,
    treasuryVaults: [SAMPLE_CONTRACT],
  },
};

describe("@parsec/mcp tool handlers", () => {
  it("creates and parses a W... muxed address", async () => {
    const handlers = createToolHandlers(TEST_CONFIG);
    const out = await handlers.parsec_create_muxed_address({
      contractId: SAMPLE_CONTRACT,
      muxedId: "4021",
    });
    expect(out.wAddress.startsWith("W")).toBe(true);
    expect(out.contractId).toBe(SAMPLE_CONTRACT);
    expect(out.muxedId).toBe("4021");
  });

  it("rejects invalid contract ID in parsec_create_muxed_address", async () => {
    const handlers = createToolHandlers(TEST_CONFIG);
    await expect(
      handlers.parsec_create_muxed_address({ contractId: "BAD", muxedId: "1" })
    ).rejects.toThrow();
  });

  it("handles HTTP 402 challenge and stream in parsec_stream_mpp_call", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        status: 402,
        json: async () => ({ estimatedUsd: 0.01, channelId: "1" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => "data: {\"seq\":1}\n\n",
      }) as unknown as typeof fetch;

    const handlers = createToolHandlers(TEST_CONFIG, mockFetch);
    const res = await handlers.parsec_stream_mpp_call({
      prompt: "hello",
      maxUsd: 0.25,
      maxTokens: 8,
    });
    expect(res.maxUsd).toBe(0.25);
    expect(res.streamedEventsBytes).toBeGreaterThan(0);
  });

  it("summarizes the SSE voucher stream returned by parsec_stream_mpp_call", async () => {
    const sse = [
      'event: session\ndata: {"startSeq":10,"cursorSource":"on-chain"}',
      'data: {"token":"Parsec ","seq":11,"cumulativeStroops":"110000","voucherSigHex":"aa"}',
      'data: {"token":"enforces ","seq":12,"cumulativeStroops":"120000","voucherSigHex":"bb"}',
      'event: done\ndata: {"totalTokens":2,"finalSeq":12,"cumulativeStroops":"120000","streamedStroops":"20000","usdCost":"0.000222","xlmPriceUsd":0.111,"voucherSigHex":"bb"}',
      "",
    ].join("\n\n");
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({ status: 402, json: async () => ({ estimatedUsd: 0.004 }) })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => sse }) as unknown as typeof fetch;
    const handlers = createToolHandlers(TEST_CONFIG, mockFetch);
    const res = await handlers.parsec_stream_mpp_call({ prompt: "hi", maxUsd: 0.05, maxTokens: 2 });
    expect(res.tokensReceived).toBe(2);
    expect(res.text).toBe("Parsec enforces");
    expect(res.startSeq).toBe(10);
    expect(res.finalSeq).toBe(12);
    expect(res.streamedStroops).toBe("20000");
    expect(res.usdCost).toBe("0.000222");
    expect(res.lastVoucherSigHex).toBe("bb");
  });

  it("parses a bare SSE body without a done event", () => {
    const out = summarizeSseStream('data: {"token":"x ","seq":1,"cumulativeStroops":"10000"}\n\n');
    expect(out.tokensReceived).toBe(1);
    expect(out.finalSeq).toBe(1);
    expect(out.cumulativeStroops).toBe("10000");
    expect(out.usdCost).toBeNull();
  });

  it("rejects parsec_stream_mpp_call when estimatedUsd exceeds maxUsd", async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      status: 402,
      json: async () => ({ estimatedUsd: 2.0 }),
    }) as unknown as typeof fetch;

    const handlers = createToolHandlers(TEST_CONFIG, mockFetch);
    await expect(
      handlers.parsec_stream_mpp_call({ prompt: "hello", maxUsd: 0.25 })
    ).rejects.toThrow("exceeds maxUsd");
  });

  it("rejects parsec_stream_mpp_call when server does not return 402", async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      status: 500,
      json: async () => ({}),
    }) as unknown as typeof fetch;

    const handlers = createToolHandlers(TEST_CONFIG, mockFetch);
    await expect(
      handlers.parsec_stream_mpp_call({ prompt: "hello", maxUsd: 0.25 })
    ).rejects.toThrow("Expected HTTP 402");
  });

  it("forwards redteam simulation to API in parsec_simulate_agent_spend", async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ rejected: true, errorCode: "PerTxCapExceeded" }),
    }) as unknown as typeof fetch;

    const handlers = createToolHandlers(TEST_CONFIG, mockFetch);
    const res = await handlers.parsec_simulate_agent_spend({ attack: "over_usd_cap" });
    expect(res.rejected).toBe(true);
    expect(res.errorCode).toBe("PerTxCapExceeded");
  });

  it("returns network status structure even if RPC is unreachable", async () => {
    const handlers = createToolHandlers({
      ...TEST_CONFIG,
      rpcUrl: "http://127.0.0.1:1",
    });
    const status = await handlers.parsec_network_status();
    expect(status.protocolVersion).toBe(30);
    expect(status.network).toBe("Stellar Testnet");
    expect(status.contracts.priceGuardId).toBe(SAMPLE_CONTRACT);
    // The reads keep trying for about 5.5 s (6.9 s with jitter) before they give up, both at once.
  }, 9_000);

  it("rejects stream call if stream endpoint returns non-200", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        status: 402,
        json: async () => ({ estimatedUsd: 0.01 }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
      }) as unknown as typeof fetch;
    const handlers = createToolHandlers(TEST_CONFIG, mockFetch);
    await expect(
      handlers.parsec_stream_mpp_call({ prompt: "hi", maxUsd: 0.5 })
    ).rejects.toThrow("MPP stream failed with HTTP 503");
  });

  it("defaults redteam simulation attack to over_usd_cap", async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ attack: "over_usd_cap", rejected: true }),
    }) as unknown as typeof fetch;
    const handlers = createToolHandlers(TEST_CONFIG, mockFetch);
    const res = await handlers.parsec_simulate_agent_spend({});
    expect(res.attack).toBe("over_usd_cap");
  });
});
