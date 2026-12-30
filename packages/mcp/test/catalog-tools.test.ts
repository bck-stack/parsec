import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { PARSEC_MCP_TOOLS } from "@parsec/sdk";
import {
  createToolHandlers,
  dispatchTool,
  formatToolError,
  missingToolHandlers,
  toText,
  toolInputShape,
  type McpRuntimeConfig,
} from "../src/tools.js";

const VAULT_ALPHA = "CAFKODK5FZF7OT4XCTRNP5SIZVPOXR2M22EZZ3D4Q26K2EJCVMGCSM2N";
const VAULT_BETA = "CAV3NZUQW2XNVW2X42XD64EU64GZHUGNONK53U5UODPATRAWHQE4WYX4";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const SAMPLE_W_4021 = "WAFKODK5FZF7OT4XCTRNP5SIZVPOXR2M22EZZ3D4Q26K2EJCVMGCSAAAAAAAAAAPWVKFG";

const CONFIG: McpRuntimeConfig = {
  rpcUrl: "http://127.0.0.1:1",
  networkPassphrase: "Test SDF Network ; September 2015",
  apiUrl: "http://127.0.0.1:8799",
  contracts: { priceGuardId: XLM_SAC, fleetManagerId: XLM_SAC, channelId: XLM_SAC, treasuryVaults: [VAULT_ALPHA, VAULT_BETA] },
};

function okFetch(body: Record<string, unknown>) {
  return vi.fn(async () => ({ ok: true, status: 200, json: async () => body })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

describe("@parsec/mcp tool schema completeness", () => {
  it("sends the ledger's big numbers and hashes as text", () => {
    expect(JSON.parse(toText({ status: { count: 101n, a: new Uint8Array([1, 255]), b: Buffer.from([2]) }, vaults: ["C"] }))).toEqual({ status: { count: "101", a: "01ff", b: "02" }, vaults: ["C"] });
  });

  it("has a handler for every catalog tool and no extra tools", () => {
    const handlers = createToolHandlers(CONFIG);
    expect(missingToolHandlers(handlers)).toEqual([]);
    expect(Object.keys(handlers).sort()).toEqual(PARSEC_MCP_TOOLS.map((t) => t.name).sort());
  });

  it("builds a zod schema for every input of every tool", () => {
    for (const tool of PARSEC_MCP_TOOLS) {
      const shape = toolInputShape(tool);
      expect(Object.keys(shape)).toEqual(tool.inputs.map((i) => i.name));
      for (const input of tool.inputs) {
        expect(shape[input.name]!.description).toBe(input.description);
        expect(shape[input.name]!.isOptional()).toBe(!input.required);
      }
    }
  });

  it("enforces numeric bounds and enum values from the catalog", () => {
    const schema = (name: string) => z.object(toolInputShape(PARSEC_MCP_TOOLS.find((t) => t.name === name)!));
    const stream = schema("parsec_stream_mpp_call");
    expect(stream.safeParse({ prompt: "hi", maxUsd: 0.1, maxTokens: 120 }).success).toBe(true);
    expect(stream.safeParse({ prompt: "hi", maxUsd: 0 }).success).toBe(false);
    expect(stream.safeParse({ prompt: "hi", maxUsd: 0.1, maxTokens: 121 }).success).toBe(false);
    expect(stream.safeParse({ prompt: "hi", maxUsd: 0.1, maxTokens: 1.5 }).success).toBe(false);
    expect(stream.safeParse({ prompt: "   ", maxUsd: 0.1 }).success).toBe(false);
    const spend = schema("parsec_simulate_spend");
    expect(spend.safeParse({ amountXlm: 1_000_000 }).success).toBe(true);
    expect(spend.safeParse({ amountXlm: 1_000_001 }).success).toBe(false);
    expect(spend.safeParse({ amountXlm: "2" }).success).toBe(false);
    const redteam = schema("parsec_simulate_agent_spend");
    expect(redteam.parse({})).toEqual({ attack: "over_usd_cap" });
    expect(redteam.safeParse({ attack: "drain_everything" }).success).toBe(false);
    expect(schema("parsec_check_price_guard").parse({})).toEqual({ assetSymbol: "XLM" });
  });
});

describe("@parsec/mcp dispatch and new tools", () => {
  it("rejects unknown tools and invalid input with readable messages", async () => {
    const handlers = createToolHandlers(CONFIG, okFetch({}));
    await expect(dispatchTool(handlers, "parsec_drain", {})).rejects.toThrow("Unknown Parsec tool: parsec_drain");
    const err = await dispatchTool(handlers, "parsec_simulate_spend", { amountXlm: 0 }).catch((e: unknown) => e);
    expect(formatToolError("parsec_simulate_spend", err)).toMatch(/^parsec_simulate_spend: invalid input \(amountXlm: /);
    expect(formatToolError("x", new Error("boom"))).toBe("x: boom");
    expect(formatToolError("x", "plain")).toBe("x: plain");
  });

  it("decodes W... addresses against the configured vaults", async () => {
    const handlers = createToolHandlers(CONFIG);
    const alpha = await dispatchTool(handlers, "parsec_decode_muxed_address", { wAddress: SAMPLE_W_4021 });
    expect(alpha).toMatchObject({ contractId: VAULT_ALPHA, muxedId: "4021", vaultName: "Vault Alpha", isKnownVault: true });
    const external = await handlers.parsec_create_muxed_address({ contractId: XLM_SAC, muxedId: "7" });
    expect(await handlers.parsec_decode_muxed_address({ wAddress: external.wAddress })).toMatchObject({
      isKnownVault: false,
      vaultName: null,
    });
    await expect(handlers.parsec_decode_muxed_address({ wAddress: SAMPLE_W_4021.slice(0, -1) + "A" })).rejects.toThrow(
      "Invalid W... address"
    );
  });

  it("forwards parsec_simulate_spend to the API and omits an empty recipient", async () => {
    const fetchImpl = okFetch({ allowed: true, usdE7: "2231230" });
    const handlers = createToolHandlers(CONFIG, fetchImpl);
    const res = await dispatchTool(handlers, "parsec_simulate_spend", { amountXlm: 2 });
    expect(res).toEqual({ allowed: true, usdE7: "2231230" });
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8799/api/demo/simulate-spend");
    expect(JSON.parse(String(init.body))).toEqual({ amountXlm: 2 });
    await expect(handlers.parsec_simulate_spend({ amountXlm: Number.NaN })).rejects.toThrow("finite");
    await expect(handlers.parsec_simulate_spend({ amountXlm: -3 })).rejects.toThrow("greater than 0");
  });

  it("forwards parsec_execute_agent_spend to the live agent-spend route within 0.001..50 XLM", async () => {
    const fetchImpl = okFetch({ executed: true, txHash: "a5".repeat(32) });
    const handlers = createToolHandlers(CONFIG, fetchImpl);
    expect(await dispatchTool(handlers, "parsec_execute_agent_spend", { amountXlm: 0.05 })).toEqual({
      executed: true,
      txHash: "a5".repeat(32),
    });
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8799/api/demo/agent-spend");
    expect(JSON.parse(String(init.body))).toEqual({ amountXlm: 0.05 });
    await expect(dispatchTool(handlers, "parsec_execute_agent_spend", { amountXlm: 51 })).rejects.toThrow();
    await expect(dispatchTool(handlers, "parsec_execute_agent_spend", { amountXlm: 0.0001 })).rejects.toThrow();
    await expect(handlers.parsec_execute_agent_spend({ amountXlm: 60 })).rejects.toThrow("between 0.001 and 50");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("forwards parsec_verify_p30_auth and surfaces API failures", async () => {
    const fetchImpl = okFetch({ liveRpcVerified: true, xlmSpent: "0" });
    const handlers = createToolHandlers(CONFIG, fetchImpl);
    expect(await dispatchTool(handlers, "parsec_verify_p30_auth", {})).toEqual({ liveRpcVerified: true, xlmSpent: "0" });
    expect((fetchImpl.mock.calls[0] as [string])[0]).toBe("http://127.0.0.1:8799/api/demo/verify-p30-auth");

    const failing = vi.fn(async () => ({ ok: false, status: 502, json: async () => ({ error: "RPC unreachable" }) })) as unknown as typeof fetch;
    await expect(createToolHandlers(CONFIG, failing).parsec_verify_p30_auth()).rejects.toThrow(
      "API /api/demo/verify-p30-auth returned HTTP 502: RPC unreachable"
    );
  });

  it("surfaces red-team API errors instead of returning them as results", async () => {
    const failing = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: "Invalid attack type" }) })) as unknown as typeof fetch;
    await expect(createToolHandlers(CONFIG, failing).parsec_simulate_agent_spend({})).rejects.toThrow(
      "returned HTTP 400: Invalid attack type"
    );
  });
});
