import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  PARSEC_MCP_TOOLS,
  ParsecRpcClient,
  type McpToolInputSpec,
  type McpToolSpec,
  decodeSubAccountAddress,
  encodeSubAccountAddress,
  parseSubAccountAddress,
} from "@parsec/sdk";

/** Maximum deviation from $1.00 for USDC to be reported as depeg-healthy. */
const USDC_DEPEG_TOLERANCE = 0.02;

const VAULT_NAMES = ["Vault Alpha", "Vault Beta", "Vault Gamma"] as const;

/** Builds the zod input shape for one catalog tool, so MCP schemas never drift from the catalog. */
export function toolInputShape(spec: McpToolSpec): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const input of spec.inputs) {
    shape[input.name] = inputSchema(input);
  }
  return shape;
}

function inputSchema(input: McpToolInputSpec): z.ZodTypeAny {
  let schema: z.ZodTypeAny;
  if (input.type === "enum") {
    const values = input.enumValues ?? [];
    if (values.length === 0) {
      throw new Error(`Enum input ${input.name} has no values`);
    }
    schema = z.enum(values as [string, ...string[]]);
  } else if (input.type === "string") {
    schema = z.string().trim().min(1);
  } else {
    let num = z.number().finite();
    if (input.type === "integer") num = num.int();
    if (input.minimum !== undefined) num = num.gte(input.minimum);
    if (input.exclusiveMinimum !== undefined) num = num.gt(input.exclusiveMinimum);
    if (input.maximum !== undefined) num = num.lte(input.maximum);
    schema = num;
  }
  if (!input.required) {
    schema = input.defaultValue === undefined ? schema.optional() : schema.default(input.defaultValue);
  }
  // Last, because a schema made from another one does not keep its description.
  return schema.describe(input.description);
}

/** Formats a thrown value as a single readable line for an MCP error result. */
export function formatToolError(toolName: string, err: unknown): string {
  if (err instanceof z.ZodError) {
    const issues = err.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
    return `${toolName}: invalid input (${issues})`;
  }
  const message = err instanceof Error ? err.message : String(err);
  return `${toolName}: ${message || "unknown error"}`;
}

async function postApiJson(
  fetchImpl: typeof fetch,
  apiUrl: string,
  apiPath: string,
  body: unknown
): Promise<Record<string, unknown>> {
  const res = await fetchImpl(`${apiUrl}${apiPath}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const detail = typeof json.error === "string" ? json.error : "no error message";
    throw new Error(`API ${apiPath} returned HTTP ${res.status}: ${detail}`);
  }
  return json;
}

export interface SseStreamSummary {
  tokensReceived: number;
  text: string;
  startSeq: number | null;
  finalSeq: number | null;
  cumulativeStroops: string | null;
  streamedStroops: string | null;
  usdCost: string | null;
  xlmPriceUsd: number | null;
  lastVoucherSigHex: string | null;
}

/** Parses a Parsec MPP SSE body (`session`, token `data`, and `done` events) into a summary. */
export function summarizeSseStream(body: string): SseStreamSummary {
  const summary: SseStreamSummary = {
    tokensReceived: 0,
    text: "",
    startSeq: null,
    finalSeq: null,
    cumulativeStroops: null,
    streamedStroops: null,
    usdCost: null,
    xlmPriceUsd: null,
    lastVoucherSigHex: null,
  };
  for (const block of body.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const event = lines.find((l) => l.startsWith("event:"))?.slice(6).trim() ?? "message";
    const dataLine = lines.find((l) => l.startsWith("data:"));
    if (!dataLine) continue;
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(dataLine.slice(5)) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event === "session") {
      summary.startSeq = typeof data.startSeq === "number" ? data.startSeq : null;
    } else if (event === "done") {
      summary.finalSeq = typeof data.finalSeq === "number" ? data.finalSeq : summary.finalSeq;
      summary.cumulativeStroops = String(data.cumulativeStroops ?? summary.cumulativeStroops);
      summary.streamedStroops =
        data.streamedStroops === undefined ? null : String(data.streamedStroops);
      summary.usdCost = data.usdCost === null || data.usdCost === undefined ? null : String(data.usdCost);
      summary.xlmPriceUsd = typeof data.xlmPriceUsd === "number" ? data.xlmPriceUsd : null;
      summary.lastVoucherSigHex =
        typeof data.voucherSigHex === "string" ? data.voucherSigHex : summary.lastVoucherSigHex;
    } else {
      summary.tokensReceived += 1;
      if (typeof data.token === "string") summary.text += data.token;
      if (typeof data.seq === "number") summary.finalSeq = data.seq;
      if (data.cumulativeStroops !== undefined) {
        summary.cumulativeStroops = String(data.cumulativeStroops);
      }
      if (typeof data.voucherSigHex === "string") summary.lastVoucherSigHex = data.voucherSigHex;
    }
  }
  summary.text = summary.text.trim();
  return summary;
}

export interface McpRuntimeConfig {
  rpcUrl: string;
  networkPassphrase: string;
  apiUrl: string;
  contracts: {
    priceGuardId?: string;
    fleetManagerId?: string;
    channelId?: string;
    treasuryVaults?: string[];
    xlmSacId?: string;
  };
}

export function loadMcpConfig(): McpRuntimeConfig {
  const rpcUrl = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
  const networkPassphrase =
    process.env.STELLAR_NETWORK_PASSPHRASE || "Test SDF Network ; September 2015";
  const apiUrl = process.env.PARSEC_API_URL || "http://127.0.0.1:8787";

  const candidates = [
    path.resolve(process.cwd(), "deployments/testnet.json"),
    path.resolve(process.cwd(), "../../deployments/testnet.json"),
    // `packages/mcp/dist/tools.js` -> repository root, so MCP clients may launch from any cwd.
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../deployments/testnet.json"),
    // The same file next to the single-file package the web app serves (`/parsec-mcp.tgz`).
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../deployments/testnet.json"),
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as {
        rpcUrl?: string;
        networkPassphrase?: string;
        contracts?: McpRuntimeConfig["contracts"];
      };
      return {
        rpcUrl: raw.rpcUrl ?? rpcUrl,
        networkPassphrase: raw.networkPassphrase ?? networkPassphrase,
        apiUrl,
        contracts: {
          priceGuardId: process.env.PARSEC_PRICE_GUARD_ID || raw.contracts?.priceGuardId,
          fleetManagerId:
            process.env.PARSEC_FLEET_MANAGER_ID || raw.contracts?.fleetManagerId,
          channelId: process.env.PARSEC_CHANNEL_ID || raw.contracts?.channelId,
          treasuryVaults: raw.contracts?.treasuryVaults ?? [],
          xlmSacId: raw.contracts?.xlmSacId,
        },
      };
    }
  }

  return {
    rpcUrl,
    networkPassphrase,
    apiUrl,
    contracts: {
      priceGuardId: process.env.PARSEC_PRICE_GUARD_ID,
      fleetManagerId: process.env.PARSEC_FLEET_MANAGER_ID,
      channelId: process.env.PARSEC_CHANNEL_ID,
      treasuryVaults: [],
    },
  };
}

/** The ledger sends counters as `bigint` and hashes as bytes, which JSON does not know: they become text and hex. */
export const toText = (data: unknown): string =>
  JSON.stringify(
    data,
    function (this: Record<string, unknown>, key, v: unknown) {
      const raw = this[key];
      return typeof v === "bigint" ? v.toString() : raw instanceof Uint8Array ? Buffer.from(raw).toString("hex") : v;
    },
    2
  );

export function createToolHandlers(
  config: McpRuntimeConfig = loadMcpConfig(),
  fetchImpl: typeof fetch = fetch
) {
  const rpcClient = new ParsecRpcClient({
    rpcUrl: config.rpcUrl,
    networkPassphrase: config.networkPassphrase,
    priceGuardId: config.contracts.priceGuardId,
    fleetManagerId: config.contracts.fleetManagerId,
    channelId: config.contracts.channelId,
  });

  return {
    async parsec_network_status() {
      // Side by side: with the node down, both wait out the same few seconds of retries.
      const [latestLedger, fleet] = await Promise.all([
        rpcClient.server.getLatestLedger().catch(() => null),
        config.contracts.fleetManagerId ? rpcClient.getFleetStatus().catch(() => null) : null,
      ]);
      return {
        protocolVersion: 30,
        network: "Stellar Testnet",
        rpcUrl: config.rpcUrl,
        latestLedger: latestLedger?.sequence ?? null,
        contracts: config.contracts,
        fleetLockdownActive:
          (fleet as { lockdown_active?: boolean } | null)?.lockdown_active ?? null,
      };
    },

    async parsec_create_muxed_address(args: {
      contractId: string;
      muxedId: string;
    }) {
      const wAddress = encodeSubAccountAddress(args.contractId, args.muxedId);
      const parsed = parseSubAccountAddress(wAddress);
      return {
        wAddress,
        contractId: parsed.contractId,
        muxedId: parsed.muxedId,
      };
    },

    async parsec_check_price_guard(args: { assetSymbol: string }) {
      const guarded = await rpcClient.getGuardedPriceE7(args.assetSymbol);
      const priceUsd = Number(guarded.price_e7) / 1e7;
      return {
        assetSymbol: args.assetSymbol,
        priceUsd,
        priceE7: guarded.price_e7.toString(),
        timestampMedian: guarded.timestamp_median.toString(),
        sourcesUsed: guarded.sources_used,
        spreadBps: guarded.spread_bps,
        ...(args.assetSymbol.toUpperCase() === "USDC"
          ? { depegHealthy: Math.abs(priceUsd - 1) <= USDC_DEPEG_TOLERANCE }
          : {}),
      };
    },

    async parsec_stream_mpp_call(args: {
      prompt: string;
      maxUsd: number;
      maxTokens?: number;
    }) {
      const challengeRes = await fetchImpl(`${config.apiUrl}/api/mpp/inference`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: args.prompt }),
      });
      if (challengeRes.status !== 402) {
        throw new Error(`Expected HTTP 402 challenge, got ${challengeRes.status}`);
      }
      const challenge = (await challengeRes.json()) as {
        estimatedUsd?: number;
        channelId?: string;
        rateStroopsPerToken?: string;
      };
      if (Number(challenge.estimatedUsd ?? 0) > args.maxUsd) {
        throw new Error(
          `Estimated USD ${challenge.estimatedUsd} exceeds maxUsd ${args.maxUsd}`
        );
      }
      const tokens = args.maxTokens ?? 16;
      const streamRes = await fetchImpl(
        `${config.apiUrl}/api/mpp/stream?prompt=${encodeURIComponent(
          args.prompt
        )}&maxTokens=${tokens}`
      );
      if (!streamRes.ok) {
        throw new Error(`MPP stream failed with HTTP ${streamRes.status}`);
      }
      const text = await streamRes.text();
      const summary = summarizeSseStream(text);
      return {
        challenge,
        streamedEventsBytes: text.length,
        maxUsd: args.maxUsd,
        ...summary,
      };
    },

    async parsec_simulate_agent_spend(args: {
      attack?: "over_usd_cap" | "unlisted_recipient" | "stale_oracle" | "divergent_oracle" | "locked_vault_agent";
    }) {
      return postApiJson(fetchImpl, config.apiUrl, "/api/demo/redteam", {
        attack: args.attack ?? "over_usd_cap",
      });
    },

    async parsec_decode_muxed_address(args: { wAddress: string }) {
      const knownVaults = (config.contracts.treasuryVaults ?? []).map((contractId, i) => ({
        name: VAULT_NAMES[i] ?? `Vault ${i + 1}`,
        contractId,
      }));
      return decodeSubAccountAddress(args.wAddress, knownVaults);
    },

    async parsec_simulate_spend(args: { amountXlm: number; recipient?: string }) {
      if (typeof args.amountXlm !== "number" || !Number.isFinite(args.amountXlm)) {
        throw new Error("amountXlm must be a finite number");
      }
      if (args.amountXlm <= 0 || args.amountXlm > 1_000_000) {
        throw new Error("amountXlm must be greater than 0 and at most 1,000,000");
      }
      return postApiJson(fetchImpl, config.apiUrl, "/api/demo/simulate-spend", {
        amountXlm: args.amountXlm,
        ...(args.recipient ? { recipient: args.recipient } : {}),
      });
    },

    async parsec_execute_agent_spend(args: { amountXlm: number; recipient?: string }) {
      if (typeof args.amountXlm !== "number" || !Number.isFinite(args.amountXlm)) {
        throw new Error("amountXlm must be a finite number");
      }
      if (args.amountXlm < 0.001 || args.amountXlm > 50) {
        throw new Error("amountXlm must be between 0.001 and 50");
      }
      return postApiJson(fetchImpl, config.apiUrl, "/api/demo/agent-spend", {
        amountXlm: args.amountXlm,
        ...(args.recipient ? { recipient: args.recipient } : {}),
      });
    },

    async parsec_verify_p30_auth() {
      return postApiJson(fetchImpl, config.apiUrl, "/api/demo/verify-p30-auth", {});
    },

    async parsec_fleet_status() {
      const status = await rpcClient.getFleetStatus();
      const vaults = await rpcClient.listFleetVaults();
      return {
        status,
        vaults,
      };
    },

    async parsec_prepaid_shop_status(args: { channelId: string }) {
      const channelId = String(args.channelId ?? "").trim();
      if (!/^C[A-Z2-7]{55}$/.test(channelId)) {
        throw new Error("channelId must be a valid Soroban contract ID (C...)");
      }
      const res = await postApiJson(fetchImpl, config.apiUrl, "/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "parsec_prepaid_shop_status", arguments: { channelId } },
      }) as { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: { message?: string } };
      if (res.error) throw new Error(res.error.message ?? "parsec_prepaid_shop_status failed");
      const text = res.result?.content?.[0]?.text;
      if (res.result?.isError) throw new Error(text ?? "parsec_prepaid_shop_status failed");
      return text ? JSON.parse(text) : res.result;
    },
  };
}

export type ToolHandlers = ReturnType<typeof createToolHandlers>;
export type ToolName = keyof ToolHandlers;

/** Catalog tool names that have no handler (should always be empty). */
export function missingToolHandlers(handlers: ToolHandlers): string[] {
  return PARSEC_MCP_TOOLS.map((t) => t.name).filter((name) => !(name in handlers));
}

/**
 * Validates raw MCP arguments against the catalog schema, then runs the handler.
 * Throws a readable error for unknown tools and invalid input.
 */
export async function dispatchTool(
  handlers: ToolHandlers,
  name: string,
  rawArgs: unknown
): Promise<unknown> {
  const spec = PARSEC_MCP_TOOLS.find((t) => t.name === name);
  if (!spec || !(name in handlers)) {
    throw new Error(`Unknown Parsec tool: ${name}`);
  }
  const args = z.object(toolInputShape(spec)).parse(rawArgs ?? {});
  const handler = handlers[name as ToolName] as (input: Record<string, unknown>) => Promise<unknown>;
  return handler(args);
}
