import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { ErrorReporter, clientErrors, logRequests, reportFailedResponses, reporterFromEnv } from "../src/monitoring.js";
import { deriveServerKeypair } from "../src/server-keys.js";
import worker from "../../../services/model/worker.mjs";

const DSN = "https://publickey@o1.ingest.example.test/42";

function setup(env: NodeJS.ProcessEnv = {}) {
  const events: Array<{ url: string; event: any }> = [];
  let clock = 1_800_000_000_000;
  const reporter = new ErrorReporter({
    target: DSN,
    env,
    release: "abc",
    environment: "production",
    now: () => clock,
    fetchImpl: (async (url: string, init: RequestInit) => {
      events.push({ url, event: JSON.parse(String(init.body).split("\n")[2]!) });
      return new Response("{}");
    }) as unknown as typeof fetch,
  });
  return { reporter, events, advance: (ms: number) => (clock += ms) };
}

describe("error reporting", () => {
  it("sends an envelope to the project of the DSN", async () => {
    const { reporter, events } = setup();
    expect(reporter.report({ level: "error", message: "boom", error: new Error("boom"), where: "GET /x" })).toBe(true);
    await reporter.flush();
    expect(events[0]!.url).toBe("https://o1.ingest.example.test/api/42/envelope/?sentry_version=7&sentry_key=publickey");
    const { event } = events[0]!;
    expect(event).toMatchObject({ level: "error", release: "abc", environment: "production", transaction: "GET /x" });
    expect(event.exception.values[0]).toMatchObject({ type: "Error", value: "boom" });
    expect(event.exception.values[0].stacktrace.frames.at(-1).filename).toContain("monitoring.test");
  });

  it("reaches Sentry through the signed gateway on the hosted server, and is off elsewhere", async () => {
    const feePayerSecret = Keypair.random().secret();
    const config = { modelGatewayUrl: "https://gateway.test/v1", feePayerSecret };
    expect(reporterFromEnv({}, config)).toBeUndefined();
    const reporter = reporterFromEnv({ RENDER: "true" }, config)!;
    const env = {
      CALLER_PK_HEX: Buffer.from(deriveServerKeypair(feePayerSecret, "model-caller").rawPublicKey()).toString("hex"),
      LIMIT: { limit: async () => ({ success: true }) },
      SENTRY_DSN: DSN,
    };
    const forwarded: string[] = [];
    const statuses: number[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      if (String(url).startsWith("https://gateway.test/")) {
        const res = await worker.fetch(new Request(url, init), env as never);
        statuses.push(res.status);
        return res;
      }
      forwarded.push(String(url), String(init.body));
      return new Response("{}");
    }) as unknown as typeof fetch;
    try {
      reporter.report({ level: "error", message: "boom" });
      await reporter.flush();
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(statuses).toEqual([202]);
    expect(forwarded[0]).toBe("https://o1.ingest.example.test/api/42/envelope/?sentry_version=7&sentry_key=publickey");
    expect(forwarded[1]).toContain('"formatted":"boom"');
  });

  it("masks secrets by value and by shape", () => {
    const { reporter, events } = setup({ APP_WEBHOOK_SECRET: "correct-horse-battery" });
    const seed = `S${"A".repeat(55)}`;
    reporter.report({ level: "error", message: `failed with correct-horse-battery and ${seed} at /bot12345:abc-DEF/sendMessage` });
    expect(events[0]!.event.message.formatted).toBe("failed with [secret] and [secret] at /bot[secret]/sendMessage");
  });

  it("sends a repeated problem once per window and then says how often it repeated", () => {
    const { reporter, events, advance } = setup();
    reporter.report({ level: "warning", message: "timeout after 501 ms" });
    expect(reporter.report({ level: "warning", message: "timeout after 733 ms" })).toBe(false);
    reporter.report({ level: "warning", message: "something else" });
    expect(events).toHaveLength(2);
    advance(10 * 60_000);
    reporter.report({ level: "warning", message: "timeout after 900 ms" });
    expect(events[2]!.event.extra).toEqual({ repeatsSinceLastEvent: 1 });
  });

  it("reports failed answers by route, unpaid price quotes excepted, and browser errors", async () => {
    const { reporter, events } = setup();
    const app = express();
    app.use(reportFailedResponses(reporter));
    app.use(express.json());
    app.get("/api/invoices/:id", (_req, res) => void res.status(502).json({ error: "ledger is down", code: "UpstreamError" }));
    app.get("/api/paid", (_req, res) => void res.status(402).json({ error: "payment required" }));
    app.get("/api/ok", (_req, res) => void res.json({ ok: true }));
    app.post("/api/client-errors", clientErrors(reporter));
    const server = createServer(app).listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await fetch(`${base}/api/invoices/1001?token=private`);
      await fetch(`${base}/api/ok`);
      await fetch(`${base}/api/paid`);
      expect(events).toHaveLength(1);
      expect(events[0]!.event).toMatchObject({ level: "error", transaction: "GET /api/invoices/:id", message: { formatted: "HTTP 502: ledger is down" }, tags: { status: "502", code: "UpstreamError" } });
      expect(JSON.stringify(events)).not.toContain("private");
      await fetch(`${base}/api/paid`, { headers: { "payment-signature": "x" } });
      expect(events[1]!.event).toMatchObject({ level: "warning", transaction: "GET /api/paid" });
      const res = await fetch(`${base}/api/client-errors`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "error", name: "TypeError", message: "x is undefined", stack: "TypeError: x is undefined\n    at pay (https://app.test/assets/i.js:1:2)", page: "/pay/1001?a=b" }),
      });
      expect(res.status).toBe(204);
      expect(events[2]!.event).toMatchObject({ transaction: "browser /pay/1001", tags: { source: "browser.error" }, exception: { values: [{ type: "TypeError", value: "x is undefined" }] } });
    } finally {
      server.close();
    }
  });
});

describe("request log", () => {
  it("says who called and what was answered, without the address, the query or the body", async () => {
    const lines: string[] = [];
    const { reporter, events } = setup();
    const app = express();
    app.use(logRequests((line) => lines.push(line)), reportFailedResponses(reporter), express.json());
    app.get("/api/health", (_req, res) => void res.json({ ok: true }));
    app.post("/api/pay", (_req, res) => void res.status(400).json({ error: "bad address" }));
    const server = createServer(app).listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await fetch(`${base}/api/health`);
    await fetch(`${base}/api/pay?code=private`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "shop-bot/1.0", "cf-ipcountry": "DE", referer: "https://shop.example.test/cart?id=7" },
      body: JSON.stringify({ address: "private" }),
    });
    await new Promise((done) => server.close(done));
    await reporter.flush();
    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0]!);
    expect(line).toMatchObject({ log: "request", method: "POST", path: "/api/pay", status: 400, client: "shop-bot/1.0", country: "DE", from: "https://shop.example.test" });
    expect(line.visitor).toMatch(/^[0-9a-f]{10}$/);
    expect(lines[0]).not.toMatch(/private|127\.0\.0\.1|cart/);
    expect(events[0]!.event.tags).toMatchObject({ visitor: line.visitor, client: "shop-bot/1.0", country: "DE" });
  });
});

describe("a visitor who leaves before the answer", () => {
  it("does not hide a slow request or its failure", async () => {
    const { reporter, events } = setup();
    const lines: string[] = [];
    const app = express();
    app.use(logRequests((line) => lines.push(line)), reportFailedResponses(reporter, 50));
    let answered = () => {};
    const done = new Promise<void>((r) => (answered = r));
    app.post("/api/slow", (_req, res) => {
      setTimeout(() => {
        res.status(502).json({ error: "Gateway Timeout" });
        answered();
      }, 200);
    });
    const server = createServer(app).listen(0);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/slow`;
    await expect(fetch(url, { method: "POST", signal: AbortSignal.timeout(100) })).rejects.toThrow();
    await done;
    await new Promise((r) => server.close(r));
    expect(events.map(({ event }) => event.message.formatted)).toEqual(["the visitor left after 0 s without an answer", "HTTP 502: Gateway Timeout"]);
    expect(JSON.parse(lines[0]!)).toMatchObject({ path: "/api/slow", status: 499 });
    expect(lines).toHaveLength(1);
  });
});
