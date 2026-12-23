import { z } from "zod";
import {
  MCP_HTTP_PROTOCOL_VERSIONS,
  PARSEC_MCP_TOOLS,
  mcpToolJsonSchema,
  type McpToolInputSpec,
  type McpToolSpec,
} from "@parsec/sdk";

/** JSON-RPC 2.0 error codes used by the remote MCP endpoint. */
export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;

export const MCP_SERVER_INFO = { name: "parsec-mcp-http", title: "Parsec (Stellar Protocol 30)", version: "0.1.0" } as const;
export const MCP_INSTRUCTIONS =
  "Parsec on Stellar Testnet (protocol 30). Call parsec_network_status first and continue only when fleetLockdownActive is false. Simulate with parsec_simulate_spend before any real spend. Only parsec_execute_agent_spend submits a transaction (a bounded Vault Alpha agent_spend on Testnet, and only when the on-chain guard allows it); every other tool is read-only or simulation-only.";

export type JsonRpcId = string | number | null;

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: { code: number; message: string; data?: unknown };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

export type McpToolHandler = (args: Record<string, unknown>) => Promise<unknown>;
export type McpToolHandlers = Record<string, McpToolHandler>;

export function jsonRpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcFailure {
  return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } };
}

function inputSchema(input: McpToolInputSpec): z.ZodTypeAny {
  let schema: z.ZodTypeAny;
  if (input.type === "enum") {
    schema = z.enum((input.enumValues ?? []) as [string, ...string[]]);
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
  return schema;
}

/** Validates tool arguments against the shared catalog (same bounds as the stdio server). */
export function parseToolArguments(
  spec: McpToolSpec,
  raw: unknown
): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw))) {
    return { ok: false, message: "arguments must be a JSON object" };
  }
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const input of spec.inputs) shape[input.name] = inputSchema(input);
  const parsed = z.object(shape).safeParse(raw ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; ");
    return { ok: false, message: `${spec.name}: invalid arguments (${issues})` };
  }
  return { ok: true, args: parsed.data as Record<string, unknown> };
}

/** The `tools/list` payload, generated from the shared `@parsec/sdk` catalog. */
export function mcpToolList() {
  return PARSEC_MCP_TOOLS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    inputSchema: mcpToolJsonSchema(spec),
    annotations: { readOnlyHint: !spec.mutating, openWorldHint: true },
  }));
}

function negotiateProtocolVersion(requested: unknown): string {
  return typeof requested === "string" && (MCP_HTTP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : MCP_HTTP_PROTOCOL_VERSIONS[0];
}

function toJsonSafe(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)) ?? "null");
}

function isValidId(id: unknown): id is string | number {
  return typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

/**
 * Handles one JSON-RPC 2.0 message. Returns `null` for notifications (no `id`), which get no
 * response body. Tool execution failures are reported as `isError` results, while protocol
 * problems (unknown method, unknown tool, invalid arguments) are JSON-RPC errors.
 */
export async function handleMcpMessage(message: unknown, tools: McpToolHandlers): Promise<JsonRpcResponse | null> {
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    return jsonRpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request: expected a JSON-RPC 2.0 object");
  }
  const msg = message as Record<string, unknown>;
  const hasId = "id" in msg && msg.id !== undefined;
  const id: JsonRpcId = isValidId(msg.id) ? msg.id : null;
  if (msg.jsonrpc !== "2.0") {
    return jsonRpcError(id, JSONRPC_INVALID_REQUEST, 'Invalid Request: "jsonrpc" must be "2.0"');
  }
  if (typeof msg.method !== "string" || msg.method.length === 0) {
    // A response object sent by the client (result/error, no method) needs no reply.
    if (!("method" in msg) && ("result" in msg || "error" in msg)) return null;
    return jsonRpcError(id, JSONRPC_INVALID_REQUEST, 'Invalid Request: "method" must be a non-empty string');
  }
  if (hasId && !isValidId(msg.id) && msg.id !== null) {
    return jsonRpcError(null, JSONRPC_INVALID_REQUEST, 'Invalid Request: "id" must be a string or a number');
  }
  if (msg.params !== undefined && (typeof msg.params !== "object" || msg.params === null)) {
    return hasId ? jsonRpcError(id, JSONRPC_INVALID_PARAMS, 'Invalid params: "params" must be an object') : null;
  }
  const params = (msg.params ?? {}) as Record<string, unknown>;
  const isNotification = !hasId;

  // Notifications never get a response, even when unknown.
  if (isNotification) return null;

  const ok = (result: unknown): JsonRpcSuccess => ({ jsonrpc: "2.0", id, result });

  switch (msg.method) {
    case "initialize":
      return ok({
        protocolVersion: negotiateProtocolVersion(params.protocolVersion),
        capabilities: { tools: { listChanged: false } },
        serverInfo: MCP_SERVER_INFO,
        instructions: MCP_INSTRUCTIONS,
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: mcpToolList() });
    case "tools/call": {
      if (typeof params.name !== "string" || params.name.length === 0) {
        return jsonRpcError(id, JSONRPC_INVALID_PARAMS, 'Invalid params: "name" must be a tool name string');
      }
      const spec = PARSEC_MCP_TOOLS.find((t) => t.name === params.name);
      const handler = tools[params.name];
      if (!spec || !handler) {
        return jsonRpcError(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${params.name}`, {
          availableTools: PARSEC_MCP_TOOLS.map((t) => t.name),
        });
      }
      const parsed = parseToolArguments(spec, params.arguments);
      if (!parsed.ok) return jsonRpcError(id, JSONRPC_INVALID_PARAMS, parsed.message);
      try {
        const data = toJsonSafe(await handler(parsed.args));
        return ok({
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          ...(data && typeof data === "object" && !Array.isArray(data) ? { structuredContent: data } : {}),
          isError: false,
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return ok({ content: [{ type: "text", text: `${spec.name}: ${detail || "unknown error"}` }], isError: true });
      }
    }
    default:
      return jsonRpcError(id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
  }
}

/** Handles a single message or a batch. Returns `null` when nothing needs a response body. */
export async function handleMcpBody(body: unknown, tools: McpToolHandlers): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (Array.isArray(body)) {
    if (body.length === 0) return jsonRpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request: empty batch");
    if (body.length > 20) return jsonRpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request: batch larger than 20 messages");
    const responses: JsonRpcResponse[] = [];
    for (const item of body) {
      const r = await handleMcpMessage(item, tools);
      if (r) responses.push(r);
    }
    return responses.length > 0 ? responses : null;
  }
  return handleMcpMessage(body, tools);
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

/** Parses a Parsec MPP SSE body (`session`, token `data`, `done`) into a summary. */
export function summarizeMppStream(body: string): SseStreamSummary {
  const s: SseStreamSummary = {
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
      s.startSeq = typeof data.startSeq === "number" ? data.startSeq : null;
    } else if (event === "done") {
      if (typeof data.finalSeq === "number") s.finalSeq = data.finalSeq;
      if (data.cumulativeStroops !== undefined) s.cumulativeStroops = String(data.cumulativeStroops);
      if (data.streamedStroops !== undefined) s.streamedStroops = String(data.streamedStroops);
      s.usdCost = data.usdCost === null || data.usdCost === undefined ? null : String(data.usdCost);
      s.xlmPriceUsd = typeof data.xlmPriceUsd === "number" ? data.xlmPriceUsd : null;
      if (typeof data.voucherSigHex === "string") s.lastVoucherSigHex = data.voucherSigHex;
    } else {
      s.tokensReceived += 1;
      if (typeof data.token === "string") s.text += data.token;
      if (typeof data.seq === "number") s.finalSeq = data.seq;
      if (data.cumulativeStroops !== undefined) s.cumulativeStroops = String(data.cumulativeStroops);
      if (typeof data.voucherSigHex === "string") s.lastVoucherSigHex = data.voucherSigHex;
    }
  }
  s.text = s.text.trim();
  return s;
}
