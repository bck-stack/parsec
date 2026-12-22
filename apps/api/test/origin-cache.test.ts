import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import type { ApiConfig, DeploymentInfo } from "../src/config.js";
import { LOCAL_DOC_ORIGIN, TELEGRAM_BOT_URL, resolveRequestOrigin, rewriteDocOrigin } from "../src/origin.js";
import type { ParsecRelay } from "../src/relay.js";
import { SwrCache } from "../src/swr-cache.js";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const DEPLOYMENT = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/testnet.json"), "utf8")) as DeploymentInfo;
const LIVE_HOST = "parsec-treasury.onrender.com";
const LIVE_ORIGIN = `https://${LIVE_HOST}`;

const CONFIG: ApiConfig = {
  port: 0,
  rpcUrl: DEPLOYMENT.rpcUrl,
  networkPassphrase: DEPLOYMENT.networkPassphrase,
  feePayerSecret: "",
  mppEd25519SeedHex: "11".repeat(32),
  recoveryHtmlPath: "/nonexistent/parsec-recovery.html",
  deployment: DEPLOYMENT,
  docsDir: ROOT,
};

const QDAY_BODY = { publicKeyHex: "ab".repeat(1952), signatureHex: "cd".repeat(3309), nonce: "7" };
const SETTLE_BODY = { channelId: "1", cumulativeStroops: "120000", seq: 12, signatureHex: "ef".repeat(64) };

function relay(overrides: Partial<ParsecRelay> = {}): ParsecRelay {
  let ledger = 6_400_000;
  return {
    getState: vi.fn(async () => ({ protocolVersion: 30, latestLedger: ++ledger })),
    getChannelCursor: vi.fn(async () => null),
    getXlmPriceUsd: vi.fn(async () => null),
    settleVoucher: vi.fn(async () => ({ txHash: "aa".repeat(32), subAccountW: "W1", deltaStroops: "10", settledStroops: "120000" })),
    depositMuxed: vi.fn(),
    runRedteam: vi.fn(),
    simulateSpend: vi.fn(),
    qdayLockdown: vi.fn(async () => ({
      txHash: "bb".repeat(32),
      explorerUrl: "",
      cpuInstructions: 1,
      ed25519BaselineCpu: 1,
      fleetVaultsLocked: 3,
      lockdownActive: true,
    })),
    getRecentContractEvents: vi.fn(async () => ({ startLedger: 1, latestLedger: 1, events: [] })),
    verifyP30Auth: vi.fn(),
    ...overrides,
  } as ParsecRelay;
}

/** Every string value in a JSON document, depth first. */
function allStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => allStrings(v, out));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => allStrings(v, out));
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("request origin behind a TLS proxy", () => {
  it("trusts exactly one proxy hop", () => {
    expect(createApp({ config: CONFIG, relay: relay() }).get("trust proxy")).toBe(1);
  });

  it("resolves https from X-Forwarded-Proto, req.protocol or a Render host", () => {
    const req = (headers: Record<string, string>, protocol = "http") => ({
      protocol,
      get: (name: string) => headers[name.toLowerCase()],
    });
    expect(resolveRequestOrigin(req({ host: "api.example", "x-forwarded-proto": "https" }))).toBe("https://api.example");
    expect(resolveRequestOrigin(req({ host: "api.example", "x-forwarded-proto": "http, https" }))).toBe("https://api.example");
    expect(resolveRequestOrigin(req({ host: "api.example" }, "https"))).toBe("https://api.example");
    expect(resolveRequestOrigin(req({ host: LIVE_HOST }))).toBe(LIVE_ORIGIN);
    expect(resolveRequestOrigin(req({ host: "127.0.0.1:8787" }))).toBe("http://127.0.0.1:8787");
    expect(resolveRequestOrigin(req({ host: "[::1]:8787" }))).toBe("http://[::1]:8787");
    expect(resolveRequestOrigin(req({ host: "evil.example/<script>" }))).toBe("http://127.0.0.1");
    expect(resolveRequestOrigin(req({}))).toBe("http://127.0.0.1");
  });

  it("serves /.well-known/parsec.json with https URLs only (X-Forwarded-Proto: https)", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() }))
      .get("/.well-known/parsec.json")
      .set("Host", LIVE_HOST)
      .set("X-Forwarded-Proto", "https");
    expect(res.status).toBe(200);
    expect(res.body.mpp.challenge.url).toBe(`${LIVE_ORIGIN}/api/mpp/inference`);
    expect(res.body.mpp.stream.url).toBe(`${LIVE_ORIGIN}/api/mpp/stream`);
    expect(res.body.mpp.settle.url).toBe(`${LIVE_ORIGIN}/api/mpp/settle`);
    expect(res.body.mcp.env.PARSEC_API_URL).toBe(LIVE_ORIGIN);
    expect(res.body.mcp.remote.url).toBe(`${LIVE_ORIGIN}/mcp`);
    expect(res.body.mcp.remote.clientConfig).toEqual({ mcpServers: { parsec: { type: "http", url: `${LIVE_ORIGIN}/mcp` } } });
    expect(res.headers.vary).toContain("X-Forwarded-Proto");
    const urls = allStrings(res.body).filter((s) => /^https?:\/\//.test(s));
    expect(urls.filter((u) => u.startsWith(LIVE_ORIGIN)).length).toBeGreaterThan(10);
    expect(res.text).not.toContain("127.0.0.1");
    expect(res.text).not.toContain(`http://${LIVE_HOST}`);
  });

  it("uses https for a Render host even without X-Forwarded-Proto", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() })).get("/.well-known/parsec.json").set("Host", LIVE_HOST);
    expect(res.body.mcp.remote.url).toBe(`${LIVE_ORIGIN}/mcp`);
  });

  it("rewrites /llms.txt and /skill.md example URLs to the live https origin", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    for (const doc of ["/llms.txt", "/skill.md"]) {
      const res = await request(app).get(doc).set("Host", LIVE_HOST).set("X-Forwarded-Proto", "https");
      expect(res.status).toBe(200);
      expect(res.text).not.toContain("127.0.0.1");
      expect(res.text).not.toContain(`http://${LIVE_HOST}`);
      expect(res.text).toContain(`${LIVE_ORIGIN}/mcp`);
      expect(res.text).toContain(TELEGRAM_BOT_URL);
      expect(res.text).toContain("@parsec_treasury_bot");
      expect(res.text).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it("keeps the on-disk local examples when served from the local default origin", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() })).get("/llms.txt").set("Host", "127.0.0.1:8787");
    expect(res.text).toBe(fs.readFileSync(path.join(ROOT, "llms.txt"), "utf8"));
    expect(res.text).toContain(`${LOCAL_DOC_ORIGIN}/mcp`);
  });

  it("rewrites every occurrence of the local origin", () => {
    expect(rewriteDocOrigin(`a ${LOCAL_DOC_ORIGIN}/x b ${LOCAL_DOC_ORIGIN}`, LIVE_ORIGIN)).toBe(`a ${LIVE_ORIGIN}/x b ${LIVE_ORIGIN}`);
  });

  it("advertises the https remote MCP endpoint on GET /mcp", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() }))
      .get("/mcp")
      .set("Host", LIVE_HOST)
      .set("X-Forwarded-Proto", "https")
      .set("Accept", "application/json");
    expect(res.body.endpoint).toBe(`${LIVE_ORIGIN}/mcp`);
    expect(res.body.clientConfig.mcpServers.parsec.url).toBe(`${LIVE_ORIGIN}/mcp`);
  });
});

describe("GET /api/state stale-while-revalidate cache", () => {
  it("serves MISS first, then HIT from memory without another RPC aggregation", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r });
    const first = await request(app).get("/api/state");
    expect(first.status).toBe(200);
    expect(first.headers["x-parsec-cache"]).toBe("MISS");
    const second = await request(app).get("/api/state");
    const third = await request(app).get("/api/state");
    expect(second.headers["x-parsec-cache"]).toBe("HIT");
    expect(third.headers["x-parsec-cache"]).toBe("HIT");
    expect(second.body).toEqual(first.body);
    expect(r.getState).toHaveBeenCalledTimes(1);
  });

  it("bypasses the cache with ?fresh=1 and caches the fresh value", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r });
    const first = await request(app).get("/api/state");
    const fresh = await request(app).get("/api/state?fresh=1");
    expect(fresh.headers["x-parsec-cache"]).toBe("MISS");
    expect(fresh.body.latestLedger).toBe(first.body.latestLedger + 1);
    const after = await request(app).get("/api/state");
    expect(after.headers["x-parsec-cache"]).toBe("HIT");
    expect(after.body.latestLedger).toBe(fresh.body.latestLedger);
    expect(r.getState).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["/api/demo/qday-lockdown", QDAY_BODY],
    ["/api/demo/qday-restore", QDAY_BODY],
    ["/api/mpp/settle", SETTLE_BODY],
  ])("invalidates after POST %s", async (route, body) => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r });
    await request(app).get("/api/state");
    expect((await request(app).get("/api/state")).headers["x-parsec-cache"]).toBe("HIT");
    await request(app).post(route).send(body).expect(200);
    const after = await request(app).get("/api/state");
    expect(after.headers["x-parsec-cache"]).toBe("MISS");
    expect(r.getState).toHaveBeenCalledTimes(2);
  });

  it("also invalidates when a mutation fails after reaching the relay", async () => {
    const r = relay({ qdayLockdown: vi.fn(async () => Promise.reject(new Error("tx failed"))) });
    const app = createApp({ config: CONFIG, relay: r });
    await request(app).get("/api/state");
    await request(app).post("/api/demo/qday-lockdown").send(QDAY_BODY).expect(502);
    expect((await request(app).get("/api/state")).headers["x-parsec-cache"]).toBe("MISS");
  });

  it("does not invalidate on rejected (400) mutation payloads", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    await request(app).get("/api/state");
    await request(app).post("/api/demo/qday-lockdown").send({}).expect(400);
    expect((await request(app).get("/api/state")).headers["x-parsec-cache"]).toBe("HIT");
  });

  it("serves STALE after the TTL while one background load refreshes the value", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r, stateCacheTtlMs: 5 });
    const first = await request(app).get("/api/state");
    await sleep(20);
    const stale = await request(app).get("/api/state");
    expect(stale.headers["x-parsec-cache"]).toBe("STALE");
    expect(stale.body).toEqual(first.body);
    await vi.waitFor(() => expect(r.getState).toHaveBeenCalledTimes(2));
    await sleep(1);
    const refreshed = await request(app).get("/api/state");
    expect(refreshed.body.latestLedger).toBe(first.body.latestLedger + 1);
  });

  it("does not cache RPC failures", async () => {
    const r = relay();
    (r.getState as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("RPC down"));
    const app = createApp({ config: CONFIG, relay: r });
    const failed = await request(app).get("/api/state");
    expect(failed.status).toBe(502);
    expect(failed.body.error).toBe("RPC down");
    const ok = await request(app).get("/api/state");
    expect(ok.status).toBe(200);
    expect(ok.headers["x-parsec-cache"]).toBe("MISS");
  });

  it("warms the cache on startup only when asked", async () => {
    const cold = relay();
    createApp({ config: CONFIG, relay: cold });
    expect(cold.getState).not.toHaveBeenCalled();

    const warm = relay();
    const app = createApp({ config: CONFIG, relay: warm, warmStateCache: true });
    expect(warm.getState).toHaveBeenCalledTimes(1);
    await sleep(0);
    const res = await request(app).get("/api/state");
    expect(res.headers["x-parsec-cache"]).toBe("HIT");
    expect(warm.getState).toHaveBeenCalledTimes(1);
  });
});

describe("SwrCache", () => {
  function setup(ttlMs = 100, maxStaleMs = 1000) {
    let now = 0;
    let n = 0;
    const loader = vi.fn(async () => ++n);
    const cache = new SwrCache(loader, { ttlMs, maxStaleMs, now: () => now });
    return { cache, loader, advance: (ms: number) => (now += ms) };
  }

  it("shares one load between concurrent misses", async () => {
    const { cache, loader } = setup();
    const [a, b] = await Promise.all([cache.get(), cache.get()]);
    expect(a).toEqual({ value: 1, status: "MISS", ageMs: 0 });
    expect(b.value).toBe(1);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("moves from HIT to STALE to MISS as the value ages", async () => {
    const { cache, loader, advance } = setup();
    await cache.get();
    advance(50);
    expect(await cache.get()).toEqual({ value: 1, status: "HIT", ageMs: 50 });
    advance(100);
    expect(await cache.get()).toMatchObject({ value: 1, status: "STALE" });
    await sleep(0);
    expect(await cache.get()).toMatchObject({ value: 2, status: "HIT" });
    advance(5000);
    expect(await cache.get()).toMatchObject({ value: 3, status: "MISS" });
    expect(loader).toHaveBeenCalledTimes(3);
  });

  it("keeps the stale value when a background refresh fails", async () => {
    const { cache, loader, advance } = setup();
    await cache.get();
    advance(150);
    loader.mockRejectedValueOnce(new Error("boom"));
    expect(await cache.get()).toMatchObject({ value: 1, status: "STALE" });
    await sleep(0);
    expect(await cache.get()).toMatchObject({ value: 1, status: "STALE" });
  });

  it("never stores a load that started before invalidate()", async () => {
    let release: (v: string) => void = () => undefined;
    const loader = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(() => new Promise((r) => (release = r)))
      .mockResolvedValue("post-mutation");
    const cache = new SwrCache(loader, { ttlMs: 1000, maxStaleMs: 1000 });
    const pending = cache.get();
    cache.invalidate();
    release("pre-mutation");
    expect((await pending).value).toBe("pre-mutation");
    expect(await cache.get()).toEqual({ value: "post-mutation", status: "MISS", ageMs: 0 });
  });
});
