import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import type { ApiConfig } from "../src/config.js";
import { LiveStellarRelay } from "../src/relay.js";

const BASE: ApiConfig = {
  port: 8787,
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: Networks.TESTNET,
  feePayerSecret: "",
  mppEd25519SeedHex: "",
  recoveryHtmlPath: "/nonexistent/parsec-recovery.html",
  friendbotUrl: "https://friendbot.example",
  deployment: {
    network: "testnet",
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: Networks.TESTNET,
    contracts: {
      priceGuardId: "",
      fleetManagerId: "",
      channelId: "",
      treasuryVaults: [],
      xlmSacId: "",
      usdcSacId: "",
      reflectorOracleId: "",
    },
    wasmHashes: { priceGuard: "", treasury: "", lockdown: "", channel: "", fleetManager: "" },
    sampleMuxedAddress: "",
    activeChannelId: "1",
    recentTxs: [],
  },
};

type Internals = {
  getSponsorKeypair(): Promise<Keypair>;
  rpcClient: { server: { getAccount: (id: string) => Promise<unknown> } };
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("fee payer submission queue", () => {
  it("runs one job at a time, in order, and survives a failed one", async () => {
    const relay = new LiveStellarRelay(BASE);
    const log: string[] = [];
    const job = (name: string, fail = false) => () =>
      new Promise<string>((resolve, reject) => {
        log.push(`${name} starts`);
        setTimeout(() => {
          log.push(`${name} ends`);
          if (fail) reject(new Error(name));
          else resolve(name);
        }, 5);
      });
    const results = await Promise.allSettled([relay.withFeePayer(job("x402 settlement", true)), relay.withFeePayer(job("voucher settlement"))]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
    expect(log).toEqual(["x402 settlement starts", "x402 settlement ends", "voucher settlement starts", "voucher settlement ends"]);
  });
});

describe("zero-secret local startup (ephemeral fee payer)", () => {
  it("generates one in-memory Testnet key, funds it once via Friendbot and logs only the public key", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const relay = new LiveStellarRelay(BASE) as unknown as Internals;
    relay.rpcClient.server.getAccount = vi.fn(async () => ({}));

    const a = await relay.getSponsorKeypair();
    const b = await relay.getSponsorKeypair();
    expect(b.publicKey()).toBe(a.publicKey());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe(`https://friendbot.example/?addr=${a.publicKey()}`);
    const logged = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain(a.publicKey());
    expect(logged).not.toContain(a.secret());
  });

  it("uses PARSEC_FEE_PAYER_SECRET when set and never calls Friendbot", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const kp = Keypair.random();
    const relay = new LiveStellarRelay({ ...BASE, feePayerSecret: kp.secret() }) as unknown as Internals;
    expect((await relay.getSponsorKeypair()).publicKey()).toBe(kp.publicKey());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses an ephemeral fee payer outside Testnet", async () => {
    const relay = new LiveStellarRelay({ ...BASE, networkPassphrase: Networks.PUBLIC }) as unknown as Internals;
    await expect(relay.getSponsorKeypair()).rejects.toThrow("outside Stellar Testnet");
  });

  it("retries Friendbot on the next write after a failed funding attempt", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("down", { status: 503 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const relay = new LiveStellarRelay(BASE) as unknown as Internals;
    relay.rpcClient.server.getAccount = vi.fn(async () => ({}));
    await expect(relay.getSponsorKeypair()).rejects.toThrow("HTTP 503");
    await expect(relay.getSponsorKeypair()).resolves.toBeInstanceOf(Keypair);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
