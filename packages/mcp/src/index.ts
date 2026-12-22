#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PARSEC_MCP_TOOLS } from "@parsec/sdk";
import { createToolHandlers, dispatchTool, formatToolError, toolInputShape } from "./tools.js";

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

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
