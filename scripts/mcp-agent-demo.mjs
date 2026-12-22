// End-to-end MCP client demo: spawns the built @parsec/mcp server over stdio, starts a
// temporary Parsec API (unless PARSEC_API_URL is set), and calls 4 real tools live on
// Stellar Testnet. Exits 0 only if every call succeeds and over_usd_cap returns #13.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const MCP_ENTRY = path.join(ROOT, "packages/mcp/dist/index.js");
const API_DIST = path.join(ROOT, "apps/api/dist");

// `@modelcontextprotocol/sdk` is a dependency of `@parsec/mcp`, so resolve it from there.
const mcpRequire = createRequire(path.join(ROOT, "packages/mcp/package.json"));
const { Client } = mcpRequire("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = mcpRequire("@modelcontextprotocol/sdk/client/stdio.js");

const RULE = "-".repeat(72);

function header(step, title) {
  console.log(`\n${RULE}\n[${step}] ${title}\n${RULE}`);
}

function row(label, value) {
  console.log(`  ${label.padEnd(26)} ${value}`);
}

function short(val, head = 10, tail = 8) {
  if (!val || typeof val !== "string") return String(val ?? "-");
  return val.length <= head + tail + 3 ? val : `${val.slice(0, head)}...${val.slice(-tail)}`;
}

async function startTemporaryApi() {
  for (const file of ["app.js", "config.js", "relay.js"]) {
    if (!fs.existsSync(path.join(API_DIST, file))) {
      throw new Error(`apps/api/dist/${file} not found. Run \`pnpm build\` first.`);
    }
  }
  // `loadApiConfig` resolves `.env` and `deployments/testnet.json` from the working directory.
  process.chdir(ROOT);
  const { createApp } = await import(pathToFileURL(path.join(API_DIST, "app.js")).href);
  const { loadApiConfig } = await import(pathToFileURL(path.join(API_DIST, "config.js")).href);
  const { LiveStellarRelay } = await import(pathToFileURL(path.join(API_DIST, "relay.js")).href);
  const config = loadApiConfig();
  const app = createApp({ config, relay: new LiveStellarRelay(config) });
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
    s.once("error", reject);
  });
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r())) };
}

async function callTool(client, name, args) {
  const started = Date.now();
  const res = await client.callTool({ name, arguments: args });
  const ms = Date.now() - started;
  const text = (res.content ?? []).find((c) => c.type === "text")?.text ?? "";
  if (res.isError) {
    throw new Error(`${name} returned an MCP error: ${text}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${name} returned non-JSON content: ${text.slice(0, 200)}`);
  }
  return { data, ms };
}

async function main() {
  if (!fs.existsSync(MCP_ENTRY)) {
    throw new Error("packages/mcp/dist/index.js not found. Run `pnpm build` first.");
  }

  let api = null;
  let apiUrl = process.env.PARSEC_API_URL;
  if (!apiUrl) {
    api = await startTemporaryApi();
    apiUrl = api.url;
  }

  console.log("PARSEC MCP AGENT DEMO (Stellar Protocol 30 Testnet)");
  row("MCP server", "packages/mcp/dist/index.js (stdio)");
  row("Parsec API", `${apiUrl}${api ? " (temporary, in-process)" : " (PARSEC_API_URL)"}`);

  const env = { ...process.env, PARSEC_API_URL: apiUrl };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_ENTRY],
    cwd: ROOT,
    env,
    stderr: "inherit",
  });
  const client = new Client({ name: "parsec-mcp-agent-demo", version: "0.1.0" });

  const results = [];
  const record = (tool, ok, detail) => results.push({ tool, ok, detail });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    row("Tools advertised", tools.map((t) => t.name).join(", "));

    header("1/4", "parsec_network_status");
    try {
      const { data, ms } = await callTool(client, "parsec_network_status", {});
      row("Protocol", `${data.protocolVersion} (${data.network})`);
      row("Latest ledger", data.latestLedger ?? "unavailable");
      row("Fleet manager", data.contracts?.fleetManagerId ?? "-");
      row("Fleet lockdown active", String(data.fleetLockdownActive));
      row("Latency", `${ms} ms`);
      const ok = data.protocolVersion === 30 && Number(data.latestLedger) > 0 && data.fleetLockdownActive !== null;
      record("parsec_network_status", ok, ok ? `ledger ${data.latestLedger}` : "ledger or fleet status missing");
    } catch (err) {
      record("parsec_network_status", false, err.message);
    }

    header("2/4", "parsec_check_price_guard (Reflector SEP-40 via parsec-price-guard)");
    for (const assetSymbol of ["XLM", "USDC"]) {
      try {
        const { data, ms } = await callTool(client, "parsec_check_price_guard", { assetSymbol });
        const depeg =
          data.depegHealthy === undefined ? "" : data.depegHealthy ? "  depeg-healthy" : "  DEPEG ALERT";
        row(
          `${assetSymbol}/USD`,
          `$${data.priceUsd.toFixed(4)}  (${data.sourcesUsed} source, ${data.spreadBps} bps)${depeg}  ${ms} ms`
        );
        const ok = data.priceUsd > 0 && (assetSymbol !== "USDC" || data.depegHealthy !== undefined);
        record(`parsec_check_price_guard ${assetSymbol}`, ok, `$${data.priceUsd}`);
      } catch (err) {
        record(`parsec_check_price_guard ${assetSymbol}`, false, err.message);
      }
    }

    header("3/4", 'parsec_simulate_agent_spend { attack: "over_usd_cap" }');
    try {
      const { data, ms } = await callTool(client, "parsec_simulate_agent_spend", { attack: "over_usd_cap" });
      row("Verdict", data.rejected ? "BLOCKED ON-CHAIN" : "NOT BLOCKED");
      row("Contract error", `${data.errorName} (${data.errorCode})`);
      row("Latency", `${ms} ms`);
      const ok = data.rejected === true && data.errorCode === "ContractError #13";
      record("parsec_simulate_agent_spend", ok, `${data.errorName} (${data.errorCode})`);
    } catch (err) {
      record("parsec_simulate_agent_spend", false, err.message);
    }

    header("4/4", "parsec_stream_mpp_call (HTTP 402 -> SSE voucher stream)");
    try {
      const { data, ms } = await callTool(client, "parsec_stream_mpp_call", {
        prompt: "Summarize the Parsec agent treasury guard",
        maxUsd: 0.05,
        maxTokens: 8,
      });
      row("402 challenge", `channel #${data.challenge?.channelId} -> ${short(data.challenge?.recipientMuxed)}`);
      row("Quoted", `${data.challenge?.estimatedTokens} tokens ~$${data.challenge?.estimatedUsd} (cap $${data.maxUsd})`);
      row("Tokens streamed", `${data.tokensReceived}: "${data.text}"`);
      row("Voucher seq", `${data.startSeq} -> ${data.finalSeq}`);
      row("Streamed", `${data.streamedStroops} stroops = $${data.usdCost} @ $${data.xlmPriceUsd} XLM/USD`);
      row("Last Ed25519 voucher", short(data.lastVoucherSigHex, 16, 12));
      row("Latency", `${ms} ms`);
      const ok =
        data.tokensReceived === 8 &&
        typeof data.finalSeq === "number" &&
        typeof data.startSeq === "number" &&
        data.finalSeq === data.startSeq + 8 &&
        /^[0-9a-f]{128}$/.test(data.lastVoucherSigHex ?? "");
      record("parsec_stream_mpp_call", ok, `seq ${data.startSeq} -> ${data.finalSeq}`);
    } catch (err) {
      record("parsec_stream_mpp_call", false, err.message);
    }
  } finally {
    await client.close().catch(() => undefined);
    if (api) await api.close();
  }

  console.log(`\n${RULE}\nSUMMARY\n${RULE}`);
  for (const r of results) {
    console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.tool.padEnd(34)} ${r.detail}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  if (failed > 0 || results.length !== 5) {
    console.error(`\nMCP AGENT DEMO FAILED: ${failed} of ${results.length} checks failed.`);
    process.exit(1);
  }
  console.log("\nMCP AGENT DEMO PASSED: 4 real MCP tools (5 calls) succeeded live on Stellar Testnet.");
  process.exit(0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
