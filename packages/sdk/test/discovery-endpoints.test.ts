import { describe, expect, it } from "vitest";
import {
  MCP_HTTP_PROTOCOL_VERSIONS,
  PARSEC_API_ENDPOINTS,
  PARSEC_MCP_TOOLS,
  WEBHOOK_SIGNATURE_HEADER,
  mcpToolJsonSchema,
} from "../src/index.js";

describe("remote MCP catalog helpers", () => {
  it("builds an object JSON Schema for every catalog tool", () => {
    for (const spec of PARSEC_MCP_TOOLS) {
      const schema = mcpToolJsonSchema(spec);
      expect(schema.type).toBe("object");
      expect(schema.additionalProperties).toBe(false);
      expect(Object.keys(schema.properties)).toEqual(spec.inputs.map((i) => i.name));
      expect(schema.required).toEqual(spec.inputs.filter((i) => i.required).map((i) => i.name));
    }
  });

  it("maps numeric bounds, enums and defaults", () => {
    const stream = mcpToolJsonSchema(PARSEC_MCP_TOOLS.find((t) => t.name === "parsec_stream_mpp_call")!);
    expect(stream.properties.maxTokens).toMatchObject({ type: "integer", minimum: 1, maximum: 120 });
    expect(stream.properties.maxUsd).toMatchObject({ type: "number", exclusiveMinimum: 0 });
    expect(stream.properties.prompt).toMatchObject({ type: "string", minLength: 1 });
    const redteam = mcpToolJsonSchema(PARSEC_MCP_TOOLS.find((t) => t.name === "parsec_simulate_agent_spend")!);
    expect(redteam.properties.attack).toMatchObject({ type: "string", default: "over_usd_cap" });
    expect(redteam.properties.attack!.enum).toHaveLength(5);
    const price = mcpToolJsonSchema(PARSEC_MCP_TOOLS.find((t) => t.name === "parsec_check_price_guard")!);
    expect(price.properties.assetSymbol!.default).toBe("XLM");
    expect(price.required).toEqual([]);
  });

  it("advertises the remote MCP and webhook endpoints", () => {
    const keys = PARSEC_API_ENDPOINTS.map((e) => `${e.method} ${e.path}`);
    expect(keys).toEqual(
      expect.arrayContaining(["POST /mcp", "GET /mcp", "GET /api/webhooks/events", "POST /api/webhooks/verify", "POST /api/webhooks/test"])
    );
    expect(MCP_HTTP_PROTOCOL_VERSIONS[0]).toBe("2025-06-18");
    expect(WEBHOOK_SIGNATURE_HEADER).toBe("X-Parsec-Signature-256");
  });
});
