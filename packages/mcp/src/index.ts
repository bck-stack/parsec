#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PARSEC_MCP_TOOLS } from "@parsec/sdk";
import { createToolHandlers, dispatchTool, formatToolError, loadMcpConfig, toolInputShape } from "./tools.js";
import { createWalletTools, walletFromEnv } from "./wallet.js";

const server = new McpServer({
  name: "parsec-mcp",
  version: "0.1.0",
});

const handlers = createToolHandlers();

function jsonContent(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

// Every tool, description and input schema comes from the shared catalog in @parsec/sdk,
// which is also published at /.well-known/parsec.json.
for (const spec of PARSEC_MCP_TOOLS) {
  server.tool(spec.name, spec.description, toolInputShape(spec), async (args: Record<string, unknown>) => {
    try {
      return jsonContent(await dispatchTool(handlers, spec.name, args));
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: formatToolError(spec.name, err) }],
      };
    }
  });
}

// With a vault and an agent key of your own the agent can also look at its limits and buy things.
const wallet = walletFromEnv(process.env);
if (wallet) {
  for (const tool of createWalletTools(wallet, loadMcpConfig())) {
    server.tool(tool.name, tool.description, tool.inputs, async (args: Record<string, unknown>) => {
      try {
        return jsonContent(await tool.run(args));
      } catch (err) {
        return { isError: true, content: [{ type: "text" as const, text: formatToolError(tool.name, err) }] };
      }
    });
  }
}

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
