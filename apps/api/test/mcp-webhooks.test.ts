import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { PARSEC_MCP_TOOLS, encodeSubAccountAddress } from "@parsec/sdk";
import { createApp } from "../src/app.js";
import type { ApiConfig, DeploymentInfo } from "../src/config.js";
import {
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  handleMcpBody,
  handleMcpMessage,
  mcpToolList,
  parseToolArguments,
  summarizeMppStream,
} from "../src/mcp-http.js";
import type { ParsecRelay } from "../src/relay.js";
import {
  MAX_WEBHOOK_EVENTS,
  WEBHOOK_SIGNATURE_HEADER,
  WebhookLog,
  WebhookSigner,
  classifyBlockedSpend,
  shortErrorCode,
} from "../src/webhooks.js";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const DEPLOYMENT = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/testnet.json"), "utf8")) as DeploymentInfo;
const VAULT_ALPHA = DEPLOYMENT.contracts.treasuryVaults[0]!;
const TEST_SECRET = "parsec-unit-test-webhook-secret-0123456789";

const CONFIG: ApiConfig = {
  port: 0,
  rpcUrl: DEPLOYMENT.rpcUrl,
  networkPassphrase: DEPLOYMENT.networkPassphrase,
  feePayerSecret: "",
  mppEd25519SeedHex: "11".repeat(32),
  recoveryHtmlPath: "/nonexistent/parsec-recovery.html",
  deployment: DEPLOYMENT,
  docsDir: ROOT,
  webhookSecret: TEST_SECRET,
};

function relay(overrides: Partial<ParsecRelay> = {}): ParsecRelay {
  return {
    getState: vi.fn(async () => ({
      protocolVersion: 30,
      latestLedger: 6390000,
      fleet: { lockdownActive: false, tag: "parsec-fleet-v1" },
      vaults: [{ name: "Vault Alpha", contractId: VAULT_ALPHA, isLockdownImage: false }],
      priceGuard: { priceUsd: 0.1111, priceE7: "1111000", timestampMedian: "1", sourcesUsed: 1, spreadBps: 0 },
      usdcPriceGuard: { priceUsd: 0.9999, priceE7: "9999000", timestampMedian: "1", sourcesUsed: 1, spreadBps: 0 },
    })),
    getChannelCursor: vi.fn(async () => null),
    getXlmPriceUsd: vi.fn(async () => ({ priceUsd: 0.1111, priceE7: "1111000", timestampMedian: "1" })),
    settleVoucher: vi.fn(),
    depositMuxed: vi.fn(),
    runRedteam: vi.fn(async (attack) => ({
      attack,
      rejected: true,
      errorCode: attack === "unlisted_recipient" ? "ContractError #10" : "ContractError #13",
      errorName: attack === "unlisted_recipient" ? "TreasuryError::RecipientNotAllowlisted" : "TreasuryError::PerTxCapExceeded",
      diagnostic: "HostError",
      explanation: "blocked",
    })),
    simulateSpend: vi.fn(async ({ amountXlm, recipient }) => {
      const allowed = amountXlm <= 5;
      return {
        allowed,
        amountXlm,
        stroops: String(Math.round(amountXlm * 1e7)),
        recipient: recipient ?? DEPLOYMENT.sponsorPublicKey!,
        usdE7: allowed ? "2231230" : null,
        estimatedUsd: amountXlm * 0.1111,
        capUsd: 1,
        errorCode: allowed ? "NONE" : "ContractError #13",
        errorName: allowed ? "NONE" : "TreasuryError::PerTxCapExceeded",
        diagnostic: "sim",
        cpuInstructions: 512000,
      };
    }),
    executeAgentSpend: vi.fn(async ({ amountXlm, recipient }) => {
      const allowed = amountXlm <= 5;
      const txHash = allowed ? "a5".repeat(32) : null;
      return {
        allowed,
        executed: allowed,
        amountXlm,
        stroops: String(Math.round(amountXlm * 1e7)),
        recipient: recipient ?? DEPLOYMENT.sponsorPublicKey!,
        usdE7: allowed ? "55780" : null,
        estimatedUsd: allowed ? 0.005578 : amountXlm * 0.1111,
        capUsd: 1,
        errorCode: allowed ? "NONE" : "ContractError #13",
        errorName: allowed ? "NONE" : "TreasuryError::PerTxCapExceeded",
        diagnostic: allowed ? "Submitted" : "sim",
        cpuInstructions: 512000,
        txHash,
        explorerUrl: txHash ? `https://stellar.expert/explorer/testnet/tx/${txHash}` : null,
      };
    }),
    qdayLockdown: vi.fn(async (p) => ({
      txHash: "ef".repeat(32),
      explorerUrl: "https://stellar.expert/explorer/testnet/tx/" + "ef".repeat(32),
      cpuInstructions: 3952671,
      ed25519BaselineCpu: 820000,
      fleetVaultsLocked: p.restore ? 0 : 3,
      lockdownActive: !p.restore,
    })),
    getRecentContractEvents: vi.fn(async () => ({ startLedger: 1, latestLedger: 2, events: [] })),
    verifyP30Auth: vi.fn(async () => ({
      txHash: "ae".repeat(32),
      ledger: 6382312,
      txStatus: "SUCCESS",
      txVerifiedVia: "soroban-rpc" as const,
      vaultId: VAULT_ALPHA,
      guardianParamSet: 65,
      guardianPkHashHex: "d3".repeat(32),
      guardianCommitmentMatches: true,
      enforcingCpuInstructions: 3971434,
      liveEnforcingCpuInstructions: 3971434,
      liveEnforcingSimulation: "SUCCESS" as const,
      liveEnforcingError: null,
      recordingModeBugConfirmed: true,
      recordingModeError: "try_borrow_mut",
      liveRpcVerified: true,
      submitted: false as const,
      xlmSpent: "0" as const,
      latestLedger: 6390000,
      elapsedMs: 10,
    })),
    getGuardedPrice: vi.fn(async (symbol: string) => ({
      assetSymbol: symbol,
      priceUsd: symbol === "USDC" ? 0.9999 : 0.1111,
      priceE7: symbol === "USDC" ? "9999000" : "1111000",
      timestampMedian: "1",
      sourcesUsed: 1,
      spreadBps: 0,
    })),
    ...overrides,
  } as ParsecRelay;
}

const rpc = (method: string, params?: unknown, id: number | string = 1) => ({
  jsonrpc: "2.0",
  id,
  method,
  ...(params === undefined ? {} : { params }),
});

function toolText(body: { result: { content: Array<{ text: string }> } }) {
  return JSON.parse(body.result.content[0]!.text) as Record<string, unknown>;
}

describe("remote Streamable HTTP MCP (POST /mcp)", () => {
  it("answers initialize with tools capability, server info and a negotiated protocol version", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const res = await request(app)
      .post("/mcp")
      .send(rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } }));
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.body.jsonrpc).toBe("2.0");
    expect(res.body.id).toBe(1);
    expect(res.body.result.protocolVersion).toBe("2025-03-26");
    expect(res.body.result.capabilities).toEqual({ tools: { listChanged: false } });
    expect(res.body.result.serverInfo.name).toBe("parsec-mcp-http");
  });

  it("falls back to the newest protocol version for an unknown client version", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() }))
      .post("/mcp")
      .send(rpc("initialize", { protocolVersion: "1999-01-01" }));
    expect(res.body.result.protocolVersion).toBe("2025-06-18");
  });

  it("accepts notifications/initialized with HTTP 202 and no body", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() }))
      .post("/mcp")
      .send({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(res.status).toBe(202);
    expect(res.text).toBe("");
  });

  it("answers ping with an empty result", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() })).post("/mcp").send(rpc("ping", undefined, "p-1"));
    expect(res.body).toEqual({ jsonrpc: "2.0", id: "p-1", result: {} });
  });

  it("lists all 11 shared-catalog tools with JSON Schemas", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() })).post("/mcp").send(rpc("tools/list"));
    const tools = res.body.result.tools as Array<{ name: string; inputSchema: { type: string; required: string[]; properties: Record<string, Record<string, unknown>> } }>;
    expect(tools.map((t) => t.name)).toEqual(PARSEC_MCP_TOOLS.map((t) => t.name));
    expect(tools).toHaveLength(11);
    const execute = res.body.result.tools.find((t: { name: string }) => t.name === "parsec_execute_agent_spend");
    expect(execute.annotations).toMatchObject({ readOnlyHint: false });
    expect(execute.inputSchema.properties.amountXlm).toMatchObject({ type: "number", minimum: 0.001, maximum: 50 });
    const spend = tools.find((t) => t.name === "parsec_simulate_spend")!;
    expect(spend.inputSchema.type).toBe("object");
    expect(spend.inputSchema.required).toEqual(["amountXlm"]);
    expect(spend.inputSchema.properties.amountXlm).toMatchObject({ type: "number", exclusiveMinimum: 0, maximum: 1_000_000 });
    const redteam = tools.find((t) => t.name === "parsec_simulate_agent_spend")!;
    expect(redteam.inputSchema.properties.attack!.enum).toContain("over_usd_cap");
  });

  it("decodes the sample W... address to Vault Alpha #4021 through tools/call", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() }))
      .post("/mcp")
      .send(rpc("tools/call", { name: "parsec_decode_muxed_address", arguments: { wAddress: DEPLOYMENT.sampleMuxedAddress } }));
    expect(res.status).toBe(200);
    expect(res.body.result.isError).toBe(false);
    const data = toolText(res.body);
    expect(data).toMatchObject({ contractId: VAULT_ALPHA, muxedId: "4021", vaultName: "Vault Alpha", isKnownVault: true });
    expect(res.body.result.structuredContent).toEqual(data);
  });

  it("creates a W... address that matches the SDK encoder", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() }))
      .post("/mcp")
      .send(rpc("tools/call", { name: "parsec_create_muxed_address", arguments: { contractId: VAULT_ALPHA, muxedId: "7001" } }));
    expect(toolText(res.body).wAddress).toBe(encodeSubAccountAddress(VAULT_ALPHA, 7001));
  });

  it("reports network status from the live relay state", async () => {
    const r = relay();
    const res = await request(createApp({ config: CONFIG, relay: r }))
      .post("/mcp")
      .send(rpc("tools/call", { name: "parsec_network_status", arguments: {} }));
    const data = toolText(res.body);
    expect(data).toMatchObject({ protocolVersion: 30, latestLedger: 6390000, fleetLockdownActive: false, transport: "streamable-http" });
    expect((data.contracts as { treasuryVaults: string[] }).treasuryVaults).toEqual(DEPLOYMENT.contracts.treasuryVaults);
    expect(r.getState).toHaveBeenCalledTimes(1);
  });

  it("reads USDC through the price guard and adds depegHealthy", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() }))
      .post("/mcp")
      .send(rpc("tools/call", { name: "parsec_check_price_guard", arguments: { assetSymbol: "usdc" } }));
    expect(toolText(res.body)).toMatchObject({ assetSymbol: "USDC", priceUsd: 0.9999, depegHealthy: true });
  });

  it("defaults assetSymbol to XLM and falls back to /api/state without getGuardedPrice", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay({ getGuardedPrice: undefined }) }))
      .post("/mcp")
      .send(rpc("tools/call", { name: "parsec_check_price_guard" }));
    const data = toolText(res.body);
    expect(data.assetSymbol).toBe("XLM");
    expect(data.priceUsd).toBe(0.1111);
    expect(data).not.toHaveProperty("depegHealthy");
  });

  it("runs parsec_simulate_spend through the same path as the REST route (audit + webhook)", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const res = await request(app)
      .post("/mcp")
      .send(rpc("tools/call", { name: "parsec_simulate_spend", arguments: { amountXlm: 20 } }));
    expect(toolText(res.body)).toMatchObject({ allowed: false, errorCode: "ContractError #13" });
    const log = await request(app).get("/api/audit-log");
    expect(log.body.session[0].kind).toBe("spend_simulation");
    const hooks = await request(app).get("/api/webhooks/events");
    expect(hooks.body.events[0]).toMatchObject({ eventType: "policy.cap_exceeded", source: "simulate-spend", errorCode: "#13" });
  });

  it("parsec_execute_agent_spend submits an allowed spend and returns its txHash", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r });
    const res = await request(app)
      .post("/mcp")
      .send(rpc("tools/call", { name: "parsec_execute_agent_spend", arguments: { amountXlm: 0.05 } }));
    expect(toolText(res.body)).toMatchObject({ executed: true, allowed: true, txHash: "a5".repeat(32), usdE7: "55780" });
    expect(r.executeAgentSpend).toHaveBeenCalledWith({ amountXlm: 0.05 });
    const log = await request(app).get("/api/audit-log");
    expect(log.body.session[0]).toMatchObject({ kind: "agent_spend", txHash: "a5".repeat(32) });
    const hooks = await request(app).get("/api/webhooks/events");
    expect(hooks.body.events).toHaveLength(0);
  });

  it("parsec_execute_agent_spend returns the on-chain block for an overspend and alerts", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const res = await request(app)
      .post("/mcp")
      .send(rpc("tools/call", { name: "parsec_execute_agent_spend", arguments: { amountXlm: 20 } }));
    expect(toolText(res.body)).toMatchObject({
      executed: false,
      allowed: false,
      txHash: null,
      errorCode: "ContractError #13",
      errorName: "TreasuryError::PerTxCapExceeded",
    });
    const log = await request(app).get("/api/audit-log");
    expect(log.body.session[0].kind).toBe("agent_spend_blocked");
    const hooks = await request(app).get("/api/webhooks/events");
    expect(hooks.body.events[0]).toMatchObject({ eventType: "policy.cap_exceeded", source: "agent-spend", errorCode: "#13" });
  });

  it("POST /api/demo/agent-spend validates bounds and reports a missing agent key as 503", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r });
    for (const body of [{ amountXlm: 0.0001 }, { amountXlm: 51 }, { amountXlm: "1" }, { amountXlm: 1, recipient: "nope" }]) {
      const res = await request(app).post("/api/demo/agent-spend").send(body);
      expect(res.status).toBe(400);
    }
    expect(r.executeAgentSpend).not.toHaveBeenCalled();
    const blocked = await request(app).post("/api/demo/agent-spend").send({ amountXlm: 20 });
    expect(blocked.status).toBe(200);
    expect(blocked.body).toMatchObject({ executed: false, errorCode: "ContractError #13", txHash: null });
    const ok = await request(app).post("/api/demo/agent-spend").send({ amountXlm: 0.05 });
    expect(ok.body).toMatchObject({ executed: true, txHash: "a5".repeat(32) });

    const noKey = createApp({ config: CONFIG, relay: relay({ executeAgentSpend: undefined }) });
    const res = await request(noKey).post("/api/demo/agent-spend").send({ amountXlm: 0.05 });
    expect(res.status).toBe(503);
    expect(res.body.error).toContain("PARSEC_FEE_PAYER_SECRET");
  });

  it("returns -32602 for invalid tool arguments without calling the relay", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r });
    for (const args of [{ amountXlm: 0 }, { amountXlm: -1 }, { amountXlm: 2_000_000 }, { amountXlm: "2" }, {}]) {
      const res = await request(app).post("/mcp").send(rpc("tools/call", { name: "parsec_simulate_spend", arguments: args }));
      expect(res.status).toBe(200);
      expect(res.body.error.code).toBe(JSONRPC_INVALID_PARAMS);
      expect(res.body.error.message).toContain("parsec_simulate_spend: invalid arguments");
    }
    expect(r.simulateSpend).not.toHaveBeenCalled();
  });

  it("returns -32602 for an unknown tool and lists the available tools", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() }))
      .post("/mcp")
      .send(rpc("tools/call", { name: "parsec_drain_vault", arguments: {} }));
    expect(res.body.error.code).toBe(JSONRPC_INVALID_PARAMS);
    expect(res.body.error.message).toBe("Unknown tool: parsec_drain_vault");
    expect(res.body.error.data.availableTools).toHaveLength(11);
  });

  it("returns an isError tool result when the tool itself fails", async () => {
    const app = createApp({
      config: CONFIG,
      relay: relay({ verifyP30Auth: vi.fn(async () => Promise.reject(new Error("RPC unreachable"))) }),
    });
    const res = await request(app).post("/mcp").send(rpc("tools/call", { name: "parsec_verify_p30_auth", arguments: {} }));
    expect(res.status).toBe(200);
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0].text).toBe("parsec_verify_p30_auth: RPC unreachable");
  });

  it("returns an isError result for a bad W... checksum", async () => {
    const bad = `${DEPLOYMENT.sampleMuxedAddress.slice(0, -1)}A`;
    const res = await request(createApp({ config: CONFIG, relay: relay() }))
      .post("/mcp")
      .send(rpc("tools/call", { name: "parsec_decode_muxed_address", arguments: { wAddress: bad } }));
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0].text).toContain("Invalid W... address");
  });

  it("returns -32601 for an unknown method", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() })).post("/mcp").send(rpc("resources/list"));
    expect(res.status).toBe(200);
    expect(res.body.error).toEqual({ code: JSONRPC_METHOD_NOT_FOUND, message: "Method not found: resources/list" });
  });

  it("returns -32600 with HTTP 400 for a message without jsonrpc 2.0 or method", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const noVersion = await request(app).post("/mcp").send({ id: 1, method: "ping" });
    expect(noVersion.status).toBe(400);
    expect(noVersion.body.error.code).toBe(JSONRPC_INVALID_REQUEST);
    const noMethod = await request(app).post("/mcp").send({ jsonrpc: "2.0", id: 2 });
    expect(noMethod.body.error.code).toBe(JSONRPC_INVALID_REQUEST);
    expect(noMethod.body.id).toBe(2);
  });

  it("returns -32700 with HTTP 400 for malformed JSON and for a missing JSON body", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const malformed = await request(app).post("/mcp").set("content-type", "application/json").send('{"jsonrpc": "2.0", "id": 1,');
    expect(malformed.status).toBe(400);
    expect(malformed.body).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: JSONRPC_PARSE_ERROR } });
    const textBody = await request(app).post("/mcp").set("content-type", "text/plain").send("ping");
    expect(textBody.status).toBe(400);
    expect(textBody.body.error.code).toBe(JSONRPC_PARSE_ERROR);
  });

  it("keeps a JSON 400 (not HTML) for malformed JSON on REST routes", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() }))
      .post("/api/demo/simulate-spend")
      .set("content-type", "application/json")
      .send("{bad");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Request body is not valid JSON");
  });

  it("handles a JSON-RPC batch and skips notifications in the reply", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() }))
      .post("/mcp")
      .send([rpc("ping", undefined, 1), { jsonrpc: "2.0", method: "notifications/initialized" }, rpc("nope", undefined, 2)]);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    expect(res.body[0]).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(res.body[1].error.code).toBe(JSONRPC_METHOD_NOT_FOUND);
  });

  it("serves GET /mcp metadata and 405 for an SSE-only GET", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const meta = await request(app).get("/mcp").set("Host", "parsec.example:8799");
    expect(meta.status).toBe(200);
    expect(meta.body.transport).toBe("streamable-http");
    expect(meta.body.endpoint).toBe("http://parsec.example:8799/mcp");
    expect(meta.body.tools).toHaveLength(11);
    expect(meta.body.quickTest).toContain("curl -s -X POST http://parsec.example:8799/mcp");
    expect(meta.body.clientConfig.mcpServers.parsec).toEqual({ type: "http", url: "http://parsec.example:8799/mcp" });
    const sse = await request(app).get("/mcp").set("accept", "text/event-stream");
    expect(sse.status).toBe(405);
    expect(sse.headers.allow).toBe("POST");
  });

  it("streams a paid MPP call over HTTP MCP against its own 402 and SSE routes", async () => {
    const app = createApp({ config: CONFIG, relay: relay(), streamIntervalMs: 1 });
    const res = await request(app)
      .post("/mcp")
      .send(rpc("tools/call", { name: "parsec_stream_mpp_call", arguments: { prompt: "hi", maxUsd: 0.5, maxTokens: 3 } }));
    expect(res.body.result.isError).toBe(false);
    const data = toolText(res.body);
    expect(data.tokensReceived).toBe(3);
    expect(data.startSeq).toBe(0);
    expect(data.finalSeq).toBe(3);
    expect(data.streamedStroops).toBe("30000");
    expect(String(data.lastVoucherSigHex)).toMatch(/^[0-9a-f]{128}$/);
  });

  it("is listed in /.well-known/parsec.json with the remote URL and webhook metadata", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() })).get("/.well-known/parsec.json").set("Host", "h:1");
    expect(res.body.mcp.remote).toMatchObject({ transport: "streamable-http", url: "http://h:1/mcp", method: "POST" });
    expect(res.body.mcp.transport).toBe("stdio");
    expect(res.body.webhooks).toMatchObject({ algorithm: "HMAC-SHA256", header: "X-Parsec-Signature-256", verify: "http://h:1/api/webhooks/verify" });
    const keys = res.body.endpoints.map((e: { method: string; path: string }) => `${e.method} ${e.path}`);
    expect(keys).toEqual(expect.arrayContaining(["POST /mcp", "GET /mcp", "GET /api/webhooks/events", "POST /api/webhooks/verify", "POST /api/webhooks/test"]));
  });
});

describe("JSON-RPC dispatcher units", () => {
  it("ignores client responses and empty batches are invalid", async () => {
    expect(await handleMcpMessage({ jsonrpc: "2.0", id: 5, result: {} }, {})).toBeNull();
    const empty = await handleMcpBody([], {});
    expect(empty).toMatchObject({ error: { code: JSONRPC_INVALID_REQUEST } });
    const primitive = await handleMcpMessage(42, {});
    expect(primitive).toMatchObject({ id: null, error: { code: JSONRPC_INVALID_REQUEST } });
  });

  it("rejects non-object arguments and applies catalog defaults", () => {
    const redteam = PARSEC_MCP_TOOLS.find((t) => t.name === "parsec_simulate_agent_spend")!;
    expect(parseToolArguments(redteam, [1, 2])).toEqual({ ok: false, message: "arguments must be a JSON object" });
    expect(parseToolArguments(redteam, undefined)).toEqual({ ok: true, args: { attack: "over_usd_cap" } });
    const stream = PARSEC_MCP_TOOLS.find((t) => t.name === "parsec_stream_mpp_call")!;
    expect(parseToolArguments(stream, { prompt: "x", maxUsd: 1, maxTokens: 121 }).ok).toBe(false);
    expect(parseToolArguments(stream, { prompt: "x", maxUsd: 1, maxTokens: 2.5 }).ok).toBe(false);
    expect(parseToolArguments(stream, { prompt: "x", maxUsd: 1, maxTokens: 120 }).ok).toBe(true);
  });

  it("marks every catalog tool read-only except the live agent-spend tool", () => {
    for (const t of mcpToolList()) {
      expect(t.annotations.readOnlyHint).toBe(t.name !== "parsec_execute_agent_spend");
    }
  });

  it("summarizes an MPP SSE body", () => {
    const body = [
      'event: session\ndata: {"startSeq":7}',
      'data: {"token":"a ","seq":8,"cumulativeStroops":"80000","voucherSigHex":"aa"}',
      'event: done\ndata: {"finalSeq":8,"cumulativeStroops":"80000","streamedStroops":"10000","usdCost":"0.001","xlmPriceUsd":0.1,"voucherSigHex":"bb"}',
    ].join("\n\n");
    expect(summarizeMppStream(body)).toEqual({
      tokensReceived: 1,
      text: "a",
      startSeq: 7,
      finalSeq: 8,
      cumulativeStroops: "80000",
      streamedStroops: "10000",
      usdCost: "0.001",
      xlmPriceUsd: 0.1,
      lastVoucherSigHex: "bb",
    });
  });
});

describe("HMAC-SHA256 webhook signer", () => {
  it("signs with sha256=<hex> that matches an independent HMAC computation", () => {
    const signer = new WebhookSigner(TEST_SECRET);
    const payload = '{"hello":"world"}';
    const expected = crypto.createHmac("sha256", TEST_SECRET).update(payload).digest("hex");
    expect(signer.sign(payload)).toBe(`sha256=${expected}`);
    expect(signer.keySource).toBe("env");
    expect(signer.keyFingerprint).toMatch(/^sha256:[0-9a-f]{32}$/);
    expect(signer.keyFingerprint).not.toContain(expected.slice(0, 16));
  });

  it("verifies valid signatures (case-insensitive hex) and rejects tampering", () => {
    const signer = new WebhookSigner(TEST_SECRET);
    const payload = '{"amount":20}';
    const header = signer.sign(payload);
    expect(signer.verify(payload, header).valid).toBe(true);
    expect(signer.verify(payload, header.toUpperCase().replace("SHA256=", "sha256=")).valid).toBe(true);
    expect(signer.verify('{"amount":21}', header).valid).toBe(false);
    expect(signer.verify(payload, `sha256=${"0".repeat(64)}`).valid).toBe(false);
    expect(signer.verify(payload, "md5=abc").reason).toContain("sha256=<64 hex chars>");
    expect(signer.verify(payload, `sha256=${"a".repeat(63)}`).valid).toBe(false);
  });

  it("uses an ephemeral random key when the env secret is missing or too short", () => {
    const a = new WebhookSigner();
    const b = new WebhookSigner("short");
    expect(a.keySource).toBe("ephemeral");
    expect(b.keySource).toBe("ephemeral");
    expect(a.keyFingerprint).not.toBe(b.keyFingerprint);
    expect(b.verify("x", a.sign("x")).valid).toBe(false);
  });

  it("caps the event log at 50, newest first", () => {
    const log = new WebhookLog(new WebhookSigner(TEST_SECRET), "testnet");
    for (let i = 0; i < 60; i++) {
      log.emit({ eventType: "policy.spend_blocked", source: "test", vault: "C", vaultName: "V", errorCode: "#1", errorName: "E", summary: `n${i}`, data: {} });
    }
    const events = log.list();
    expect(events).toHaveLength(MAX_WEBHOOK_EVENTS);
    expect(events[0]!.summary).toBe("n59");
    expect(JSON.parse(events[0]!.payloadJson)).toMatchObject({ summary: "n59", network: "testnet", test: false });
  });

  it("classifies contract errors into event types", () => {
    expect(classifyBlockedSpend("TreasuryError::PerTxCapExceeded")).toBe("policy.cap_exceeded");
    expect(classifyBlockedSpend("TreasuryError::DailyCapExceeded")).toBe("policy.cap_exceeded");
    expect(classifyBlockedSpend("TreasuryError::RecipientNotAllowlisted")).toBe("policy.recipient_not_allowlisted");
    expect(classifyBlockedSpend("GuardError::InsufficientQuorum")).toBe("oracle.guard_tripped");
    expect(classifyBlockedSpend("LockdownError::FleetEmergencyLockdown")).toBe("fleet.lockdown_blocked");
    expect(classifyBlockedSpend("SorobanHostError")).toBe("policy.spend_blocked");
    expect(shortErrorCode("ContractError #13")).toBe("#13");
    expect(shortErrorCode("SorobanHostError")).toBe("SorobanHostError");
  });
});

describe("webhook routes", () => {
  it("emits a signed test alert, lists it, and verifies it (valid, then tampered)", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const emitted = await request(app).post("/api/webhooks/test").send({});
    expect(emitted.status).toBe(201);
    const event = emitted.body.event;
    expect(event).toMatchObject({ eventType: "policy.cap_exceeded", test: true, errorCode: "#13", vault: VAULT_ALPHA });
    expect(event.signatureHeader).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(emitted.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()]).toBe(event.signatureHeader);
    expect(JSON.parse(event.payloadJson).data.estimatedUsd).toBeCloseTo(20 * 0.1111, 6);

    const list = await request(app).get("/api/webhooks/events");
    expect(list.body.count).toBe(1);
    expect(list.body.events[0].id).toBe(event.id);
    expect(list.body.verification).toMatchObject({ algorithm: "HMAC-SHA256", header: "X-Parsec-Signature-256", keySource: "env" });
    expect(JSON.stringify(list.body)).not.toContain(TEST_SECRET);

    const valid = await request(app).post("/api/webhooks/verify").send({ payloadJson: event.payloadJson, signatureHeader: event.signatureHeader });
    expect(valid.body).toMatchObject({ valid: true, algorithm: "HMAC-SHA256" });
    const tampered = await request(app)
      .post("/api/webhooks/verify")
      .send({ payloadJson: event.payloadJson.replace('"amountXlm":20', '"amountXlm":2'), signatureHeader: event.signatureHeader });
    expect(tampered.body.valid).toBe(false);
  });

  it("rejects malformed verify requests with HTTP 400", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    expect((await request(app).post("/api/webhooks/verify").send({})).status).toBe(400);
    expect((await request(app).post("/api/webhooks/verify").send({ payloadJson: 1, signatureHeader: "x" })).status).toBe(400);
    expect((await request(app).post("/api/webhooks/verify").send({ payloadJson: "x".repeat(70_000), signatureHeader: "sha256=" })).status).toBe(400);
  });

  it("alerts on blocked REST simulations and red-team blocks, but not on allowed spends", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    await request(app).post("/api/demo/simulate-spend").send({ amountXlm: 2 }).expect(200);
    await request(app).post("/api/demo/simulate-spend").send({ amountXlm: 20 }).expect(200);
    await request(app).post("/api/demo/redteam").send({ attack: "unlisted_recipient" }).expect(200);
    const list = await request(app).get("/api/webhooks/events");
    expect(list.body.events.map((e: { eventType: string }) => e.eventType)).toEqual([
      "policy.recipient_not_allowlisted",
      "policy.cap_exceeded",
    ]);
    expect(list.body.events[0]).toMatchObject({ source: "redteam", errorCode: "#10" });
  });

  it("alerts on fleet lockdown and restore with signed payloads", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const body = { publicKeyHex: "aa".repeat(1952), signatureHex: "bb".repeat(3309), nonce: "0" };
    await request(app).post("/api/demo/qday-lockdown").send(body).expect(200);
    await request(app).post("/api/demo/qday-restore").send({ ...body, nonce: "1" }).expect(200);
    const list = await request(app).get("/api/webhooks/events");
    expect(list.body.events.map((e: { eventType: string }) => e.eventType)).toEqual(["fleet.restored", "fleet.lockdown_activated"]);
    const lock = list.body.events[1];
    expect(JSON.parse(lock.payloadJson).data).toMatchObject({ txHash: "ef".repeat(32), fleetVaultsLocked: 3 });
    const check = await request(app).post("/api/webhooks/verify").send({ payloadJson: lock.payloadJson, signatureHeader: lock.signatureHeader });
    expect(check.body.valid).toBe(true);
  });

  it("does not verify a signature from another process key", async () => {
    const a = createApp({ config: { ...CONFIG, webhookSecret: undefined }, relay: relay() });
    const b = createApp({ config: { ...CONFIG, webhookSecret: undefined }, relay: relay() });
    const event = (await request(a).post("/api/webhooks/test").send({})).body.event;
    const res = await request(b).post("/api/webhooks/verify").send({ payloadJson: event.payloadJson, signatureHeader: event.signatureHeader });
    expect(res.body.valid).toBe(false);
  });
});
