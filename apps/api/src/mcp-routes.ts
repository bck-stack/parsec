import type { Express } from "express";
import { Account, Contract, StrKey, TransactionBuilder, rpc, scValToNative } from "@stellar/stellar-sdk";
import { PREPAID_SHOP_CHANNEL_COMMIT, PREPAID_SHOP_CHANNEL_LICENSE, PREPAID_SHOP_CHANNEL_WASM_HASH } from "@parsec/sdk";
import { MCP_HTTP_PROTOCOL_VERSIONS, decodeSubAccountAddress, encodeSubAccountAddress, parseSubAccountAddress } from "@parsec/sdk";
import type { ServerContext } from "./context.js";
import type { DemoActions } from "./demo-routes.js";
import { VAULT_NAMES } from "./discovery.js";
import { JSONRPC_PARSE_ERROR, MCP_SERVER_INFO, type McpToolHandlers, handleMcpBody, jsonRpcError, mcpToolList, summarizeMppStream } from "./mcp-http.js";
import type { RedteamAttack } from "./relay.js";

export function registerMcpRoutes(app: Express, ctx: ServerContext, actions: DemoActions): void {
  const { config, relay, rateLimit, requestOrigin } = ctx;
  const { runSimulateSpend, runExecuteAgentSpend, runRedteam, runVerifyP30Auth } = actions;

  // Remote Streamable HTTP MCP (stateless JSON-RPC 2.0). Tools run against this process's
  // relay, so they behave exactly like the REST routes (session audit trail and webhooks included).
  function mcpTools(selfOrigin: string): McpToolHandlers {
    const { contracts } = config.deployment;
    const knownVaults = contracts.treasuryVaults.map((contractId, i) => ({
      name: VAULT_NAMES[i] ?? `Vault ${i + 1}`,
      contractId,
    }));
    const publicContracts = {
      priceGuardId: contracts.priceGuardId,
      fleetManagerId: contracts.fleetManagerId,
      channelId: contracts.channelId,
      treasuryVaults: contracts.treasuryVaults,
    };
    return {
      async parsec_network_status() {
        const state = await relay.getState();
        const fleet = state.fleet as { lockdownActive?: boolean } | null | undefined;
        return {
          protocolVersion: 30,
          network: "Stellar Testnet",
          rpcUrl: config.rpcUrl,
          latestLedger: (state.latestLedger as number | null | undefined) ?? null,
          contracts: publicContracts,
          fleetLockdownActive: fleet?.lockdownActive ?? null,
          transport: "streamable-http",
        };
      },
      async parsec_create_muxed_address(args) {
        const wAddress = encodeSubAccountAddress(String(args.contractId), String(args.muxedId));
        const parsed = parseSubAccountAddress(wAddress);
        return { wAddress, contractId: parsed.contractId, muxedId: parsed.muxedId };
      },
      async parsec_decode_muxed_address(args) {
        return decodeSubAccountAddress(String(args.wAddress), knownVaults);
      },
      async parsec_check_price_guard(args) {
        const symbol = String(args.assetSymbol ?? "XLM").toUpperCase();
        let quote: { priceUsd: number; priceE7: string; timestampMedian: string; sourcesUsed: number; spreadBps: number } | null =
          null;
        if (relay.getGuardedPrice) {
          quote = await relay.getGuardedPrice(symbol);
        } else if (symbol === "XLM" || symbol === "USDC") {
          const state = await relay.getState();
          quote = (symbol === "XLM" ? state.priceGuard : state.usdcPriceGuard) as typeof quote;
        }
        if (!quote) throw new Error(`No guarded price available for ${symbol}`);
        return {
          assetSymbol: symbol,
          priceUsd: quote.priceUsd,
          priceE7: quote.priceE7,
          timestampMedian: quote.timestampMedian,
          sourcesUsed: quote.sourcesUsed,
          spreadBps: quote.spreadBps,
          ...(symbol === "USDC" ? { depegHealthy: Math.abs(quote.priceUsd - 1) <= 0.02 } : {}),
        };
      },
      async parsec_stream_mpp_call(args) {
        const prompt = String(args.prompt);
        const maxUsd = Number(args.maxUsd);
        const tokens = typeof args.maxTokens === "number" ? args.maxTokens : 16;
        const challengeRes = await fetch(`${selfOrigin}/api/mpp/inference`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt }),
          signal: AbortSignal.timeout(30_000),
        });
        if (challengeRes.status !== 402) {
          throw new Error(`Expected HTTP 402 challenge, got ${challengeRes.status}`);
        }
        const challenge = (await challengeRes.json()) as { estimatedUsd?: number | null };
        if (challenge.estimatedUsd === null || challenge.estimatedUsd === undefined) {
          throw new Error("The 402 challenge has no live USD estimate; refusing to stream");
        }
        if (challenge.estimatedUsd > maxUsd) {
          throw new Error(`Estimated USD ${challenge.estimatedUsd} exceeds maxUsd ${maxUsd}`);
        }
        const streamRes = await fetch(
          `${selfOrigin}/api/mpp/stream?prompt=${encodeURIComponent(prompt)}&maxTokens=${tokens}`,
          { signal: AbortSignal.timeout(60_000) }
        );
        if (!streamRes.ok) throw new Error(`MPP stream failed with HTTP ${streamRes.status}`);
        const text = await streamRes.text();
        return { challenge, streamedEventsBytes: text.length, maxUsd, ...summarizeMppStream(text) };
      },
      async parsec_simulate_agent_spend(args) {
        return runRedteam((args.attack ?? "over_usd_cap") as RedteamAttack);
      },
      async parsec_simulate_spend(args) {
        const recipient = typeof args.recipient === "string" ? args.recipient : undefined;
        if (recipient && !StrKey.isValidEd25519PublicKey(recipient) && !StrKey.isValidContract(recipient)) {
          throw new Error("recipient must be a valid G... account or C... contract address");
        }
        return runSimulateSpend({ amountXlm: Number(args.amountXlm), ...(recipient ? { recipient } : {}) });
      },
      async parsec_execute_agent_spend(args) {
        const recipient = typeof args.recipient === "string" ? args.recipient : undefined;
        if (recipient && !StrKey.isValidEd25519PublicKey(recipient) && !StrKey.isValidContract(recipient)) {
          throw new Error("recipient must be a valid G... account or C... contract address");
        }
        return runExecuteAgentSpend({ amountXlm: Number(args.amountXlm), ...(recipient ? { recipient } : {}) });
      },
      async parsec_verify_p30_auth() {
        return runVerifyP30Auth();
      },
      async parsec_fleet_status() {
        const state = await relay.getState();
        const vaults = (state.vaults as Array<{ name: string; contractId: string; isLockdownImage: boolean | null }> | undefined) ?? [];
        return {
          status: state.fleet ?? null,
          vaults: vaults.map((v) => ({ name: v.name, contractId: v.contractId, isLockdownImage: v.isLockdownImage })),
        };
      },
      async parsec_prepaid_shop_status(args) {
        const channelId = String(args.channelId ?? "").trim();
        if (!StrKey.isValidContract(channelId)) {
          throw new Error("channelId must be a valid Soroban contract ID (C...)");
        }
        const server = new rpc.Server(config.rpcUrl);
        const dummy = new Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0");
        const contract = new Contract(channelId);
        const readField = async (fn: string) => {
          const tx = new TransactionBuilder(dummy, { fee: "100", networkPassphrase: config.networkPassphrase })
            .addOperation(contract.call(fn))
            .setTimeout(30)
            .build();
          const sim = await server.simulateTransaction(tx);
          if (rpc.Api.isSimulationError(sim) || !sim.result?.retval) {
            throw new Error(`Channel ${channelId} getter ${fn} failed: ${rpc.Api.isSimulationError(sim) ? sim.error : "empty"}`);
          }
          return scValToNative(sim.result.retval);
        };
        const [from, to, token, balance, withdrawn, refundWaitingPeriod] = await Promise.all([
          readField("from"),
          readField("to"),
          readField("token"),
          readField("balance"),
          readField("withdrawn"),
          readField("refund_waiting_period"),
        ]);
        return {
          channelId,
          from: String(from),
          to: String(to),
          token: String(token),
          balanceStroops: String(balance),
          withdrawnStroops: String(withdrawn),
          refundWaitingPeriodLedgers: Number(refundWaitingPeriod),
          pinnedChannelCommit: PREPAID_SHOP_CHANNEL_COMMIT,
          pinnedChannelWasmHash: PREPAID_SHOP_CHANNEL_WASM_HASH,
          channelLicense: PREPAID_SHOP_CHANNEL_LICENSE,
          reconciliationNote:
            "On close(), unspent tokens return to the funder vault as untracked balance; call reconcile_direct_muxed_deposit to credit them back into the vault buckets.",
        };
      },
    };
  }

  app.get("/mcp", (req, res) => {
    const accept = req.get("accept") ?? "";
    // Streamable HTTP clients open a GET SSE stream only for server-initiated messages; this
    // server is stateless, so those requests get 405 as the specification allows.
    if (/text\/event-stream/i.test(accept) && !/(application\/json|text\/html|\*\/\*)/i.test(accept)) {
      res.setHeader("Allow", "POST");
      return res.status(405).json({ error: "No server-initiated SSE stream. Send JSON-RPC 2.0 requests with POST /mcp." });
    }
    const origin = requestOrigin(req);
    return res.status(200).json({
      server: MCP_SERVER_INFO,
      transport: "streamable-http",
      endpoint: `${origin}/mcp`,
      method: "POST",
      protocolVersions: MCP_HTTP_PROTOCOL_VERSIONS,
      stateless: true,
      capabilities: { tools: { listChanged: false } },
      methods: ["initialize", "notifications/initialized", "ping", "tools/list", "tools/call"],
      tools: mcpToolList(),
      quickTest: `curl -s -X POST ${origin}/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
      clientConfig: { mcpServers: { parsec: { type: "http", url: `${origin}/mcp` } } },
      localStdio: { package: "@parsec/mcp", command: "node packages/mcp/dist/index.js", env: { PARSEC_API_URL: origin } },
    });
  });

  app.post("/mcp", rateLimit, async (req, res) => {
    if (req.body === undefined) {
      return res
        .status(400)
        .json(jsonRpcError(null, JSONRPC_PARSE_ERROR, "Parse error: send a JSON-RPC 2.0 body with Content-Type: application/json"));
    }
    const selfOrigin = `http://127.0.0.1:${req.socket.localPort ?? config.port}`;
    const response = await handleMcpBody(req.body, mcpTools(selfOrigin));
    if (response === null) return res.status(202).end();
    const singleInvalid = !Array.isArray(response) && "error" in response && response.error.code === -32600;
    return res.status(singleInvalid ? 400 : 200).json(response);
  });

  app.delete("/mcp", (_req, res) => {
    res.setHeader("Allow", "GET, POST");
    res.status(405).json({ error: "Stateless MCP server: there is no session to delete." });
  });
}
