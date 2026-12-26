import { describe, expect, it, vi } from "vitest";
import {
  ParsecRpcClient,
  bytesToHex,
  checkStreamVoucher,
  ed25519PublicKeyFromSeed,
  hexToBytes,
  type SignedVoucher,
} from "@parsec/sdk";
import { parseCliArgs, parseSseEvents, runCliCommand, runMppPay } from "../src/cli.js";

const SAMPLE_CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
// Test-only channel signer seed (stands in for an operator's private channel key).
const CHANNEL_SEED_HEX = "7e".repeat(32);
const CHANNEL_PK_HEX = bytesToHex(ed25519PublicKeyFromSeed(hexToBytes(CHANNEL_SEED_HEX)));

function session(commitmentPkHex: string | null) {
  return {
    networkPassphrase: "Test SDF Network ; September 2015",
    channelContract: SAMPLE_CONTRACT,
    channelId: "1",
    startSeq: 20,
    startStroops: "200000",
    rateStroopsPerToken: "10000",
    xlmPriceUsd: 0.5,
    maxTokens: 120,
    commitmentPkHex,
  };
}

describe("@parsec/cli client-signed MPP pay", () => {
  function sseFor(vouchers: SignedVoucher[]) {
    const last = vouchers[vouchers.length - 1]!;
    return [
      ...vouchers.map((v) => `data: ${JSON.stringify({ token: "t ", seq: v.seq, verified: true })}`),
      `event: done\ndata: ${JSON.stringify({
        finalSeq: last.seq,
        cumulativeStroops: last.cumulativeStroops,
        voucherSigHex: last.signatureHex,
        usdCost: "0.002000",
        xlmPriceUsd: 0.5,
      })}`,
      "",
    ].join("\n\n");
  }

  it("generates an ephemeral session key, registers it, and signs every voucher with it", async () => {
    let posted: { vouchers: SignedVoucher[]; startSeq: number; startStroops: string; sessionId?: string } | null = null;
    let registeredPk = "";
    let settleBody: Record<string, unknown> | null = null;
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/mpp/inference")) {
        return {
          status: 402,
          json: async () => ({ estimatedUsd: 0.02, channelId: "1", sessionPath: "/api/mpp/session", voucherSigner: "client" }),
        };
      }
      if (url.endsWith("/api/mpp/session")) {
        if (init?.method === "POST") {
          registeredPk = JSON.parse(String(init.body)).sessionPkHex;
          return { status: 201, json: async () => ({ ...session(CHANNEL_PK_HEX), sessionId: "11111111-1111-4111-8111-111111111111" }) };
        }
        return { status: 200, json: async () => session(CHANNEL_PK_HEX) };
      }
      if (url.endsWith("/api/mpp/settle")) {
        settleBody = JSON.parse(String(init?.body));
        return { status: 200, json: async () => ({ txHash: "ab".repeat(32), explorerUrl: "x" }) };
      }
      expect(init?.method).toBe("POST");
      posted = JSON.parse(String(init?.body));
      return { status: 200, text: async () => sseFor(posted!.vouchers) };
    }) as unknown as typeof fetch;

    const res = await runMppPay("http://localhost:8787/api/mpp/inference", 0.5, mockFetch, { maxTokens: 4, settle: true });
    expect(res.stream?.voucherSigner).toBe("client");
    expect(res.stream?.voucherKey).toBe("session");
    expect(res.stream?.seq).toBe(24);
    expect(posted!.sessionId).toBe("11111111-1111-4111-8111-111111111111");
    expect(registeredPk).toMatch(/^[0-9a-f]{64}$/);
    expect(registeredPk).not.toBe(CHANNEL_PK_HEX);
    expect(settleBody).toMatchObject({ sessionId: "11111111-1111-4111-8111-111111111111", seq: 24 });
    // The posted vouchers are genuine signatures by the registered ephemeral key.
    const pk = hexToBytes(registeredPk);
    posted!.vouchers.forEach((v, i) => {
      expect(
        checkStreamVoucher(
          {
            networkPassphrase: "Test SDF Network ; September 2015",
            contractId: SAMPLE_CONTRACT,
            channelId: "1",
            rateStroopsPerToken: 10_000n,
            startSeq: 20,
            startStroops: "200000",
            commitmentPublicKey32: pk,
          },
          i,
          v
        )
      ).toEqual({ ok: true });
    });
  });

  it("uses an operator channel key when it matches the on-chain commitment", async () => {
    let posted: { vouchers: SignedVoucher[]; sessionId?: string } | null = null;
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/mpp/inference")) {
        return { status: 402, json: async () => ({ estimatedUsd: 0.02, channelId: "1", sessionPath: "/api/mpp/session" }) };
      }
      if (url.endsWith("/api/mpp/session")) return { status: 200, json: async () => session(CHANNEL_PK_HEX) };
      posted = JSON.parse(String(init?.body));
      return { status: 200, text: async () => sseFor(posted!.vouchers) };
    }) as unknown as typeof fetch;
    const res = await runMppPay("http://localhost:8787/api/mpp/inference", 0.5, mockFetch, {
      maxTokens: 2,
      signerSeedHex: CHANNEL_SEED_HEX,
    });
    expect(res.stream?.voucherKey).toBe("channel");
    expect(posted!.sessionId).toBeUndefined();
  });

  it("refuses to sign a batch whose committed cost exceeds --max-usd", async () => {
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) =>
      url.endsWith("/api/mpp/session")
        ? init?.method === "POST"
          ? { status: 201, json: async () => ({ ...session(CHANNEL_PK_HEX), xlmPriceUsd: 100, sessionId: "22222222-2222-4222-8222-222222222222" }) }
          : { status: 200, json: async () => ({ ...session(CHANNEL_PK_HEX), xlmPriceUsd: 100 }) }
        : { status: 402, json: async () => ({ estimatedUsd: 0.01, channelId: "1", sessionPath: "/api/mpp/session" }) }
    ) as unknown as typeof fetch;
    await expect(
      runMppPay("http://localhost:8787/api/mpp/inference", 0.05, mockFetch, { maxTokens: 12 })
    ).rejects.toThrow("commits $");
  });

  it("falls back to the legacy server-signed stream when no session can be registered", async () => {
    const calls: string[] = [];
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/api/mpp/inference")) {
        return { status: 402, json: async () => ({ estimatedUsd: 0.01, channelId: "1", sessionPath: "/api/mpp/session" }) };
      }
      if (url.endsWith("/api/mpp/session")) {
        return init?.method === "POST"
          ? { status: 404, json: async () => ({}) }
          : { status: 200, json: async () => session("ab".repeat(32)) };
      }
      return {
        status: 200,
        text: async () =>
          `event: done\ndata: ${JSON.stringify({ finalSeq: 1, cumulativeStroops: "10000", voucherSigHex: "11".repeat(64), usdCost: null })}\n\n`,
      };
    }) as unknown as typeof fetch;
    const res = await runMppPay("http://localhost:8787/api/mpp/inference", 0.5, mockFetch);
    expect(res.stream?.voucherSigner).toBe("server");
    expect(res.stream?.signerNote).toContain("no client-signed session");
    expect(calls[3]).toContain("GET http://localhost:8787/api/mpp/stream?");
  });
});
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

  it("warns on lookalike unlisted recipient via shared SDK helper in parsec check", async () => {
    const supplier = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
    const poison = "GBRP222222222222222222222222222222222222222222222222OX2H";
    const out: string[] = [];
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          allowed: false,
          recipient: poison,
          errorCode: "ContractError #10",
          errorName: "TreasuryError::RecipientNotAllowlisted",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as unknown as typeof fetch;
    const code = await runCliCommand(
      ["check", "2", "--to", poison, "--supplier", supplier, "--api", "http://127.0.0.1:8787"],
      { log: (s) => out.push(s), error: () => undefined, fetchImpl }
    );
    expect(code).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({
      warning: "This looks like your supplier, but it is another address.",
    });
  });

  it("serializes BigInt fields in parsec fleet status and reports full fleet_size in parsec demo", async () => {
    const statusSpy = vi.spyOn(ParsecRpcClient.prototype, "getFleetStatus").mockResolvedValue({
      lockdown_active: false,
      pq_nonce: 12n,
      timelock_secs: 1209600n,
      fleet_size: 101,
    });
    const listSpy = vi.spyOn(ParsecRpcClient.prototype, "listFleetVaults").mockResolvedValue(
      Array.from({ length: 50 }, (_, i) => `VAULT_${i}`)
    );
    const priceSpy = vi.spyOn(ParsecRpcClient.prototype, "getGuardedPriceE7").mockResolvedValue({
      price_e7: 1150000n,
      sources_used: 3,
      spread_bps: 20,
      timestamp: 1700000000n,
    });
    try {
      const fleetLogs: string[] = [];
      const fleetCode = await runCliCommand(["fleet", "status"], { log: (s) => fleetLogs.push(s) });
      expect(fleetCode).toBe(0);
      expect(JSON.parse(fleetLogs.join(""))).toMatchObject({
        status: { lockdown_active: false, pq_nonce: "12", timelock_secs: "1209600", fleet_size: 101 },
      });

      const demoLogs: string[] = [];
      const demoCode = await runCliCommand(["demo"], { log: (s) => demoLogs.push(s) });
      expect(demoCode).toBe(0);
      expect(JSON.parse(demoLogs.join(""))).toMatchObject({ vaultCount: 101 });
    } finally {
      statusSpy.mockRestore();
      listSpy.mockRestore();
      priceSpy.mockRestore();
    }
  });
});
