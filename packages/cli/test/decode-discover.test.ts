import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PARSEC_CLI_COMMANDS } from "@parsec/sdk";
import { cliHelpText, normalizeOrigin, parseMaxTokens, parseMaxUsd, runCliCommand } from "../src/cli.js";

const DEPLOYMENT = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../../deployments/testnet.json"), "utf8"));
const VAULT_ALPHA: string = DEPLOYMENT.contracts.treasuryVaults[0];
const SAMPLE_W_4021: string = DEPLOYMENT.sampleMuxedAddress;
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

async function run(argv: string[], fetchImpl?: typeof fetch) {
  const logs: string[] = [];
  const code = await runCliCommand(argv, { log: (s) => logs.push(s), fetchImpl });
  return { code, out: logs.join("\n") };
}

describe("@parsec/cli decode, discover, and flag validation", () => {
  it("decodes the sample W... address to Vault Alpha #4021", async () => {
    const { code, out } = await run(["decode", SAMPLE_W_4021]);
    expect(code).toBe(0);
    const decoded = JSON.parse(out) as { contractId: string; muxedId: string; vaultName: string | null; isKnownVault: boolean };
    expect(decoded.contractId).toBe(VAULT_ALPHA);
    expect(decoded.muxedId).toBe("4021");
    expect(decoded.vaultName).toBe("Vault Alpha");
    expect(decoded.isKnownVault).toBe(true);
  });

  it("decodes a W... address on an external contract as not a known vault", async () => {
    const encoded = JSON.parse((await run(["muxed", XLM_SAC, "18446744073709551615"])).out) as { wAddress: string };
    const decoded = JSON.parse((await run(["decode", encoded.wAddress])).out) as { isKnownVault: boolean; muxedId: string };
    expect(decoded.isKnownVault).toBe(false);
    expect(decoded.muxedId).toBe("18446744073709551615");
  });

  it("rejects decode without an address or with a corrupted checksum", async () => {
    await expect(run(["decode"])).rejects.toThrow("Usage: parsec decode <W...>");
    const corrupted = SAMPLE_W_4021.slice(0, -1) + "A";
    await expect(run(["decode", corrupted])).rejects.toThrow("Invalid W... address");
  });

  it("rejects out-of-range muxed IDs", async () => {
    await expect(run(["muxed", VAULT_ALPHA, "18446744073709551616"])).rejects.toThrow();
    await expect(run(["muxed", VAULT_ALPHA, "-1"])).rejects.toThrow();
  });

  it("summarizes /.well-known/parsec.json with parsec discover", async () => {
    const fetchImpl = vi.fn(async (url: string) => ({
      status: 200,
      json: async () => ({
        name: "Parsec",
        network: "testnet",
        protocolVersion: 30,
        contracts: { priceGuard: "CPG" },
        mcp: { tools: [{ name: "parsec_network_status" }, { name: "parsec_verify_p30_auth" }] },
        endpoints: [{ method: "GET", path: "/llms.txt" }],
        url,
      }),
    })) as unknown as typeof fetch;
    const { code, out } = await run(["discover", "http://127.0.0.1:8799/some/path"], fetchImpl);
    expect(code).toBe(0);
    expect(fetchImpl).toHaveBeenCalledWith("http://127.0.0.1:8799/.well-known/parsec.json", expect.anything());
    const summary = JSON.parse(out) as { origin: string; mcpTools: string[]; endpoints: string[] };
    expect(summary.origin).toBe("http://127.0.0.1:8799");
    expect(summary.mcpTools).toEqual(["parsec_network_status", "parsec_verify_p30_auth"]);
    expect(summary.endpoints).toEqual(["GET /llms.txt"]);
  });

  it("fails discover on HTTP errors, wrong protocol versions and bad origins", async () => {
    const notFound = vi.fn(async () => ({ status: 404, json: async () => ({}) })) as unknown as typeof fetch;
    await expect(run(["discover", "http://127.0.0.1:8799"], notFound)).rejects.toThrow("returned HTTP 404");
    const wrong = vi.fn(async () => ({ status: 200, json: async () => ({ protocolVersion: 22 }) })) as unknown as typeof fetch;
    await expect(run(["discover", "http://127.0.0.1:8799"], wrong)).rejects.toThrow("protocolVersion 22");
    await expect(run(["discover"])).rejects.toThrow("Usage: parsec discover <origin>");
    await expect(run(["discover", "ftp://example.com"])).rejects.toThrow("http or https");
    await expect(run(["discover", "not a url"])).rejects.toThrow("Invalid origin URL");
  });

  it("validates --max-usd and --max-tokens", () => {
    expect(parseMaxUsd(undefined)).toBe(0.5);
    expect(parseMaxUsd("0.25")).toBe(0.25);
    for (const bad of ["0", "-1", "abc", "Infinity", true] as const) {
      expect(() => parseMaxUsd(bad), String(bad)).toThrow("--max-usd");
    }
    expect(parseMaxTokens(undefined)).toBeUndefined();
    expect(parseMaxTokens("120")).toBe(120);
    for (const bad of ["0", "121", "1.5", "abc", true] as const) {
      expect(() => parseMaxTokens(bad), String(bad)).toThrow("--max-tokens");
    }
  });

  it("rejects pay with an invalid --max-usd before any network call", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    await expect(run(["pay", "http://127.0.0.1:8799/api/mpp/inference", "--max-usd", "-2"], fetchImpl)).rejects.toThrow(
      "--max-usd must be a number greater than 0"
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects malformed asset symbols for price", async () => {
    await expect(run(["price", "--asset", "XLM;DROP"])).rejects.toThrow("--asset must be 1 to 12 letters or digits");
  });

  it("normalizes origins to scheme, host and port", () => {
    expect(normalizeOrigin("https://parsec.example/api/state?x=1")).toBe("https://parsec.example");
    expect(normalizeOrigin("http://127.0.0.1:8799/")).toBe("http://127.0.0.1:8799");
  });

  it("prints help for every catalog command", async () => {
    const { out } = await run([]);
    expect(out).toBe(cliHelpText());
    for (const cmd of PARSEC_CLI_COMMANDS) expect(out).toContain(cmd.usage);
    expect(out).not.toMatch(/[\u2013\u2014]/);
  });
});
