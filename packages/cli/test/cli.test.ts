import { describe, expect, it, vi } from "vitest";
import { parseCliArgs, parseSseEvents, runCliCommand, runMppPay } from "../src/cli.js";

const SAMPLE_CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

describe("@parsec/cli argument parsing and commands", () => {
  it("parses positional and flag arguments", () => {
    const parsed = parseCliArgs(["keygen", "--alg", "ml-dsa-87", "--json"]);
    expect(parsed.command).toBe("keygen");
    expect(parsed.flags.alg).toBe("ml-dsa-87");
    expect(parsed.flags.json).toBe(true);
  });

  it("parses fleet subcommand and seed flag", () => {
    const parsed = parseCliArgs(["fleet", "lockdown", "--seed", "aa".repeat(32)]);
    expect(parsed.command).toBe("fleet");
    expect(parsed.subcommand).toBe("lockdown");
    expect(parsed.flags.seed).toBe("aa".repeat(32));
  });

  it("generates ML-DSA-65 key metadata via keygen", async () => {
    const logs: string[] = [];
    const code = await runCliCommand(["keygen", "--alg", "ml-dsa-65"], {
      log: (s) => logs.push(s),
    });
    expect(code).toBe(0);
    const out = JSON.parse(logs[0] ?? "{}") as { alg: string; publicKeyBytes: number };
    expect(out.alg).toBe("ml-dsa-65");
    expect(out.publicKeyBytes).toBe(1952);
  });

  it("rejects unsupported algorithm in keygen", async () => {
    await expect(
      runCliCommand(["keygen", "--alg", "rsa-2048"], { log: () => {} })
    ).rejects.toThrow("Unsupported algorithm");
  });

  it("encodes W... muxed address via muxed command", async () => {
    const logs: string[] = [];
    const code = await runCliCommand(["muxed", SAMPLE_CONTRACT, "4021"], {
      log: (s) => logs.push(s),
    });
    expect(code).toBe(0);
    const out = JSON.parse(logs[0] ?? "{}") as { wAddress: string };
    expect(out.wAddress.startsWith("W")).toBe(true);
  });

  it("throws usage error when muxed missing args", async () => {
    await expect(
      runCliCommand(["muxed", SAMPLE_CONTRACT], { log: () => {} })
    ).rejects.toThrow("Usage: parsec muxed");
  });

  it("handles HTTP 402 MPP challenge within max-usd cap", async () => {
    const mockFetch = vi.fn(async () => ({
      status: 402,
      json: async () => ({ estimatedUsd: 0.02, channelId: "1" }),
    })) as unknown as typeof fetch;

    const res = await runMppPay("http://localhost:8787/api/mpp/inference", 0.5, mockFetch);
    expect(res.status).toBe(402);
    expect((res.challenge as { channelId: string }).channelId).toBe("1");
  });

  it("blocks HTTP 402 MPP challenge exceeding max-usd cap", async () => {
    const mockFetch = vi.fn(async () => ({
      status: 402,
      json: async () => ({ estimatedUsd: 1.25 }),
    })) as unknown as typeof fetch;

    await expect(
      runMppPay("http://localhost:8787/api/mpp/inference", 0.5, mockFetch)
    ).rejects.toThrow("exceeds --max-usd");
  });

  it("prints help on unknown command", async () => {
    const logs: string[] = [];
    const code = await runCliCommand(["help"], { log: (s) => logs.push(s) });
    expect(code).toBe(0);
    expect(logs[0]).toContain("Parsec CLI");
  });

  it("generates ML-DSA-44 and ML-DSA-87 key metadata via keygen", async () => {
    const logs44: string[] = [];
    await runCliCommand(["keygen", "--alg", "ml-dsa-44"], { log: (s) => logs44.push(s) });
    expect(JSON.parse(logs44[0] ?? "{}").publicKeyBytes).toBe(1312);

    const logs87: string[] = [];
    await runCliCommand(["keygen", "--alg", "ml-dsa-87"], { log: (s) => logs87.push(s) });
    expect(JSON.parse(logs87[0] ?? "{}").publicKeyBytes).toBe(2592);
  });

  it("supports deterministic seed in keygen", async () => {
    const seed = "07".repeat(32);
    const l1: string[] = [];
    const l2: string[] = [];
    await runCliCommand(["keygen", "--alg", "ml-dsa-65", "--seed", seed], { log: (s) => l1.push(s) });
    await runCliCommand(["keygen", "--alg", "ml-dsa-65", "--seed", seed], { log: (s) => l2.push(s) });
    expect(JSON.parse(l1[0] ?? "{}").pkHashHex).toBe(JSON.parse(l2[0] ?? "{}").pkHashHex);
  });

  it("throws usage error on pay without url", async () => {
    await expect(runCliCommand(["pay"], { log: () => {} })).rejects.toThrow("Usage: parsec pay");
  });

  it("passes non-402 response through in runMppPay", async () => {
    const mockFetch = vi.fn(async () => ({
      status: 200,
      json: async () => ({ ok: true }),
    })) as unknown as typeof fetch;
    const res = await runMppPay("http://localhost:8787/api/mpp/inference", 0.5, mockFetch);
    expect(res.status).toBe(200);
    expect((res.paid as { ok: boolean }).ok).toBe(true);
  });

  it("runs the full HTTP 402 -> SSE stream -> on-chain settle flow", async () => {
    const sse = [
      `event: session\ndata: ${JSON.stringify({ startSeq: 10, cursorSource: "on-chain" })}`,
      `data: ${JSON.stringify({ token: "Parsec ", seq: 11, cumulativeStroops: "110000", usdCost: "0.000500" })}`,
      `data: ${JSON.stringify({ token: "streams ", seq: 12, cumulativeStroops: "120000", usdCost: "0.001000" })}`,
      `event: done\ndata: ${JSON.stringify({
        totalTokens: 2,
        finalSeq: 12,
        cumulativeStroops: "120000",
        voucherSigHex: "ab".repeat(64),
        usdCost: "0.001000",
        xlmPriceUsd: 0.5,
      })}`,
      "",
    ].join("\n\n");
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes("/api/mpp/inference")) {
        return {
          status: 402,
          json: async () => ({ estimatedUsd: 0.02, channelId: "1", streamPath: "/api/mpp/stream" }),
        };
      }
      if (url.includes("/api/mpp/stream")) {
        return { status: 200, text: async () => sse };
      }
      return {
        status: 200,
        json: async () => ({
          txHash: "cd".repeat(32),
          explorerUrl: "https://stellar.expert/explorer/testnet/tx/" + "cd".repeat(32),
          reconcileTxHash: "ef".repeat(32),
        }),
      };
    }) as unknown as typeof fetch;

    const res = await runMppPay("http://localhost:8787/api/mpp/inference", 0.5, mockFetch, {
      settle: true,
      prompt: "hello",
    });
    expect(res.status).toBe(200);
    expect(res.stream?.text).toBe("Parsec streams");
    expect(res.stream?.seq).toBe(12);
    expect(res.stream?.cumulativeStroops).toBe("120000");
    expect(res.settlement?.txHash).toBe("cd".repeat(32));

    expect(calls[1]?.url).toContain("http://localhost:8787/api/mpp/stream?");
    expect(calls[1]?.url).toContain("maxTokens=12");
    expect(calls[2]?.url).toBe("http://localhost:8787/api/mpp/settle");
    const settleBody = JSON.parse(String(calls[2]?.init?.body)) as Record<string, unknown>;
    expect(settleBody).toEqual({
      channelId: "1",
      cumulativeStroops: "120000",
      seq: 12,
      signatureHex: "ab".repeat(64),
    });
  });

  it("streams without settling when --settle is absent and parses SSE blocks", async () => {
    const sse = `data: ${JSON.stringify({ token: "a " })}\n\nevent: done\ndata: ${JSON.stringify({
      finalSeq: 1,
      cumulativeStroops: "10000",
      voucherSigHex: "11".repeat(64),
      usdCost: null,
    })}\n\n`;
    expect(parseSseEvents(sse).map((e) => e.event)).toEqual(["message", "done"]);
    const mockFetch = vi.fn(async (url: string) =>
      url.includes("inference")
        ? { status: 402, json: async () => ({ estimatedUsd: 0.01, channelId: "1" }) }
        : { status: 200, text: async () => sse }
    ) as unknown as typeof fetch;
    const res = await runMppPay("http://localhost:8787/api/mpp/inference", 0.5, mockFetch);
    expect(res.status).toBe(402);
    expect(res.stream?.seq).toBe(1);
    expect(res.settlement).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("refuses to pay when the challenge carries no live USD estimate", async () => {
    const mockFetch = vi.fn(async () => ({
      status: 402,
      json: async () => ({ estimatedUsd: null, channelId: "1" }),
    })) as unknown as typeof fetch;
    await expect(
      runMppPay("http://localhost:8787/api/mpp/inference", 0.5, mockFetch)
    ).rejects.toThrow("no live USD estimate");
  });
});
