import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { type LiveGuardObservation, type LiveGuardRun, canonicalJson, fingerprint, verifyStatsPayload } from "@parsec/sdk";
import { createApp } from "../src/app.js";
import { type ApiConfig, type DeploymentInfo, telegramWebhookSecret } from "../src/config.js";
import type { LiveTelemetry, ParsecRelay } from "../src/relay.js";
import { LiveRunsFileCache, SnapshotStore, buildStatsPayload } from "../src/stats.js";
import {
  TELEGRAM_COMMANDS,
  TELEGRAM_MAX_MESSAGE_CHARS,
  TELEGRAM_SECRET_HEADER,
  TelegramBotClient,
  type TelegramBotDeps,
  type TelegramSendOptions,
  type TelegramSender,
  buildTelegramReply,
  escapeHtml,
  extractTelegramMessage,
  parseCheckAmount,
  parseTelegramCommand,
  telegramSecretMatches,
  truncateTelegramText,
} from "../src/telegram.js";
import { type TtlStatus, buildTtlTargets, isDeployed } from "../src/ttl.js";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const DEPLOYMENT = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/testnet.json"), "utf8")) as DeploymentInfo;
const INSTANCES = buildTtlTargets(DEPLOYMENT).filter(isDeployed).length;
const LIVE_RUNS_PATH = path.join(ROOT, "deployments/live-runs.json");
const RECORDED_RUNS = (JSON.parse(fs.readFileSync(LIVE_RUNS_PATH, "utf8")) as { runs: LiveGuardRun[] }).runs;
const VAULT_ALPHA = DEPLOYMENT.contracts.treasuryVaults[0]!;
const PROOF_COUNT = Object.keys(DEPLOYMENT.proofs ?? {}).length;
const TMP_DIRS: string[] = [];

afterAll(() => {
  for (const dir of TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

const CONFIG: ApiConfig = {
  port: 0,
  rpcUrl: DEPLOYMENT.rpcUrl,
  networkPassphrase: DEPLOYMENT.networkPassphrase,
  feePayerSecret: "",
  mppEd25519SeedHex: "11".repeat(32),
  recoveryHtmlPath: "/nonexistent/parsec-recovery.html",
  deployment: DEPLOYMENT,
  docsDir: ROOT,
  webhookSecret: "parsec-unit-test-webhook-secret-0123456789",
  liveRunsPath: LIVE_RUNS_PATH,
};

const TELEMETRY: LiveTelemetry = {
  protocolVersion: 30,
  latestLedger: 6390000,
  xlm: { priceUsd: 0.1111, priceE7: "1111000", timestampMedian: "1797963900", sourcesUsed: 1, spreadBps: 0 },
  usdc: { priceUsd: 0.9999, priceE7: "9999000", timestampMedian: "1797963900", sourcesUsed: 1, spreadBps: 0, depegHealthy: true },
};

const TTL: TtlStatus = {
  status: "21/21",
  latestLedger: 6390000,
  total: 21,
  healthy: 21,
  requiredEntries: 11,
  requiredLive: 11,
  dataCandidates: 29,
  dataLive: 10,
  floorLedgers: 120960,
  minRemainingLedgers: 535000,
  minRemainingDays: 30.9,
  low: [],
};

function observation(latestLedger = 6390001): LiveGuardObservation {
  const base = RECORDED_RUNS[RECORDED_RUNS.length - 1]!;
  return {
    source: "api-session",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    elapsedMs: 900,
    network: base.network,
    protocolVersion: 30,
    latestLedger,
    prices: base.prices,
    vaultAlpha: base.vaultAlpha,
    simulations: base.simulations,
    fleet: base.fleet,
  };
}

function relay(overrides: Partial<ParsecRelay> = {}): ParsecRelay {
  return {
    getState: vi.fn(async () => ({
      protocolVersion: 30,
      latestLedger: 6390000,
      fleet: { lockdownActive: false, pqNonce: "4", fleetSize: 3 },
      vaults: [
        { name: "Vault Alpha", contractId: VAULT_ALPHA, buckets: { cold_pq: "187280000", tax_reserve: "54080000", agent_hot: "26940000", total_tracked: "268300000" } },
        { name: "Vault Beta", contractId: DEPLOYMENT.contracts.treasuryVaults[1], buckets: null },
      ],
      priceGuard: { priceUsd: 0.1111 },
    })),
    getChannelCursor: vi.fn(async () => ({ lastSeq: 40, settledStroops: "4000000", depositStroops: "100000000" })),
    getXlmPriceUsd: vi.fn(async () => ({ priceUsd: 0.1111, priceE7: "1111000", timestampMedian: "1" })),
    settleVoucher: vi.fn(),
    depositMuxed: vi.fn(),
    runRedteam: vi.fn(),
    simulateSpend: vi.fn(async ({ amountXlm }) => {
      const allowed = amountXlm <= 5;
      return {
        allowed,
        amountXlm,
        stroops: String(Math.round(amountXlm * 1e7)),
        recipient: DEPLOYMENT.sponsorPublicKey!,
        usdE7: allowed ? String(Math.round(amountXlm * 1111000)) : null,
        estimatedUsd: amountXlm * 0.1111,
        capUsd: 1,
        errorCode: allowed ? "NONE" : "ContractError #13",
        errorName: allowed ? "NONE" : "TreasuryError::PerTxCapExceeded",
        diagnostic: "sim",
        cpuInstructions: 512000,
      };
    }),
    qdayLockdown: vi.fn(),
    getRecentContractEvents: vi.fn(async () => ({ startLedger: 1, latestLedger: 2, events: [] })),
    verifyP30Auth: vi.fn(async () => ({
      txHash: "ae".repeat(32),
      ledger: 6382312,
      txStatus: "SUCCESS",
      txVerifiedVia: "soroban-rpc" as const,
      vaultId: VAULT_ALPHA,
      guardianParamSet: 65,
      guardianPkHashHex: "d3".repeat(32),
      guardianCommitmentMatches: true,
      enforcingCpuInstructions: 3971434,
      liveEnforcingCpuInstructions: 3971434,
      liveEnforcingSimulation: "SUCCESS" as const,
      liveEnforcingError: null,
      recordingModeBugConfirmed: true,
      recordingModeError: "try_borrow_mut",
      liveRpcVerified: true,
      submitted: false as const,
      xlmSpent: "0" as const,
      latestLedger: 6390000,
      elapsedMs: 10,
    })),
    observeGuard: vi.fn(async () => observation()),
    getLiveTelemetry: vi.fn(async () => TELEMETRY),
    getTtlStatus: vi.fn(async () => TTL),
    ...overrides,
  } as ParsecRelay;
}

/** Recomputes the payload hash the same way the browser does (canonical JSON without `sha256`). */
function recompute(payload: Record<string, unknown>): string {
  const { sha256: _omit, ...rest } = payload;
  void _omit;
  return fingerprint(rest);
}

describe("GET /api/stats", () => {
  it("returns live counters sealed with a SHA-256 of the canonical payload", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const res = await request(app).get("/api/stats");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const s = res.body;
    expect(s.schema).toBe("parsec-stats/v1");
    expect(s.protocolVersion).toBe(30);
    expect(s.latestLedger).toBe(6390000);
    expect(s.contracts.deployed).toBe(INSTANCES);
    expect(s.proofs.count).toBe(PROOF_COUNT);
    expect(PROOF_COUNT).toBe(27);
    expect(s.heartbeat.recordedRuns).toBe(RECORDED_RUNS.length);
    expect(s.heartbeat.recordedRuns).toBeGreaterThanOrEqual(15);
    expect(s.heartbeat.recordedValidFingerprints).toBe(RECORDED_RUNS.length);
    expect(s.heartbeat.sessionRuns).toBe(0);
    expect(s.heartbeat.runLog[0].id).toBe(`#${RECORDED_RUNS.length}`);
    expect(s.heartbeat.runLog.every((r: { fingerprintValid: boolean }) => r.fingerprintValid)).toBe(true);
    expect(s.prices.XLM.priceUsd).toBe(0.1111);
    expect(s.prices.USDC.depegHealthy).toBe(true);
    expect(s.prices.fingerprint).toBe(fingerprint({ XLM: TELEMETRY.xlm, USDC: TELEMETRY.usdc }));
    expect(s.mpp).toMatchObject({ lastSeq: 40, settledStroops: "4000000", depositStroops: "100000000" });
    expect(s.blocked.heartbeatCapBlocks).toBe(RECORDED_RUNS.length);
    expect(s.ttl.status).toBe("21/21");
    expect(s.liveErrors).toEqual([]);
    expect(s.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(recompute(s)).toBe(s.sha256);
    expect(verifyStatsPayload(s).valid).toBe(true);
  });

  it("detects any tampered field in the served payload", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const s = (await request(app).get("/api/stats")).body;
    expect(verifyStatsPayload({ ...s, proofs: { ...s.proofs, count: PROOF_COUNT + 1 } }).valid).toBe(false);
    expect(canonicalJson({ ...s, sha256: undefined })).not.toContain('"sha256"');
  });

  it("degrades cleanly when live sources fail", async () => {
    const app = createApp({
      config: { ...CONFIG, liveRunsPath: path.join(os.tmpdir(), "parsec-missing-live-runs.json") },
      relay: relay({
        getLiveTelemetry: vi.fn(async () => {
          throw new Error("rpc down");
        }),
        getTtlStatus: vi.fn(async () => {
          throw new Error("ttl down");
        }),
        getChannelCursor: vi.fn(async () => {
          throw new Error("channel down");
        }),
      }),
    });
    const res = await request(app).get("/api/stats");
    expect(res.status).toBe(200);
    expect(res.body.latestLedger).toBeNull();
    expect(res.body.prices.fingerprint).toBeNull();
    expect(res.body.ttl).toEqual({ status: "unavailable" });
    expect(res.body.heartbeat.recordedRuns).toBe(0);
    expect(res.body.heartbeat.fileError).toMatch(/not found/);
    expect(res.body.liveErrors).toEqual(["telemetry: rpc down", "ttl: ttl down", "channel: channel down"]);
    expect(verifyStatsPayload(res.body).valid).toBe(true);
  });

  it("falls back to /api/state when the relay has no telemetry method", async () => {
    const r = relay({
      getLiveTelemetry: undefined,
      getState: vi.fn(async () => ({
        protocolVersion: 30,
        latestLedger: 6390123,
        priceGuard: TELEMETRY.xlm,
        usdcPriceGuard: TELEMETRY.usdc,
      })),
    });
    const res = await request(createApp({ config: CONFIG, relay: r })).get("/api/stats");
    expect(res.body.latestLedger).toBe(6390123);
    expect(res.body.prices.USDC.depegHealthy).toBe(true);
  });
});

describe("POST /api/stats/check", () => {
  it("runs a live guard check, appends it to the session history and updates /api/stats", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r });
    const res = await request(app).post("/api/stats/check").send({});
    expect(res.status).toBe(201);
    expect(r.observeGuard).toHaveBeenCalledWith("api-session");
    expect(res.body.run).toMatchObject({ run: 1, source: "api-session", passed: 7, total: 7, verified: true, submitted: false, xlmSpent: "0" });
    expect(res.body.run.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(res.body.totals).toEqual({ recordedRuns: RECORDED_RUNS.length, sessionRuns: 1, totalRuns: RECORDED_RUNS.length + 1 });

    const second = await request(app).post("/api/stats/check").send({});
    expect(second.body.run.run).toBe(2);
    const stats = (await request(app).get("/api/stats")).body;
    expect(stats.heartbeat.sessionRuns).toBe(2);
    expect(stats.heartbeat.totalRuns).toBe(RECORDED_RUNS.length + 2);
    expect(stats.heartbeat.runLog[0]).toMatchObject({ id: "S2", source: "api-session", fingerprintValid: true });
    expect(stats.heartbeat.runLog[1].id).toBe("S1");
    expect(verifyStatsPayload(stats).valid).toBe(true);

    const audit = (await request(app).get("/api/audit-log")).body;
    const json = JSON.stringify(audit);
    expect(json).toContain("live guard check S1: 7/7 VERIFIED");
  });

  it("returns 502 on relay failure and 501 when the relay cannot observe", async () => {
    const failing = createApp({
      config: CONFIG,
      relay: relay({
        observeGuard: vi.fn(async () => {
          throw new Error("rpc timeout");
        }),
      }),
    });
    const res = await request(failing).post("/api/stats/check").send({});
    expect(res.status).toBe(502);
    expect(res.body.error).toBe("rpc timeout");
    const unsupported = createApp({ config: CONFIG, relay: relay({ observeGuard: undefined }) });
    expect((await request(unsupported).post("/api/stats/check").send({})).status).toBe(501);
  });

  it("marks a lockdown observation as a failed run", async () => {
    const obs = observation();
    const app = createApp({
      config: CONFIG,
      relay: relay({ observeGuard: vi.fn(async () => ({ ...obs, fleet: { ...obs.fleet, mode: "LOCKDOWN" as const, lockdownActive: true } })) }),
    });
    const res = await request(app).post("/api/stats/check").send({});
    expect(res.body.run.verified).toBe(false);
    expect(res.body.run.passed).toBe(6);
  });
});

describe("GET /api/snapshot", () => {
  it("freezes the stats payload, serves it by SHA-256 and rejects bad hashes", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const res = await request(app).get("/api/snapshot").set("host", "parsec.test");
    expect(res.status).toBe(200);
    expect(res.body.sha256).toBe(res.body.snapshot.sha256);
    expect(recompute(res.body.snapshot)).toBe(res.body.sha256);
    expect(res.body.link).toBe(`http://parsec.test/?view=stats&snapshot=${res.body.sha256}`);
    const got = await request(app).get(`/api/snapshot/${res.body.sha256.toUpperCase()}`);
    expect(got.status).toBe(200);
    expect(got.headers["cache-control"]).toContain("immutable");
    expect(got.body.snapshot).toEqual(res.body.snapshot);
    expect((await request(app).get("/api/snapshot/abc")).status).toBe(400);
    expect((await request(app).get(`/api/snapshot/${"0".repeat(64)}`)).status).toBe(404);
  });

  it("keeps at most 50 content-addressed snapshots", () => {
    const store = new SnapshotStore();
    const stats = (n: number) =>
      buildStatsPayload({
        generatedAt: `2026-12-22T00:00:${String(n % 60).padStart(2, "0")}.${n}Z`,
        network: "testnet",
        telemetry: TELEMETRY,
        contracts: { priceGuardId: "a", fleetManagerId: "b", channelId: "c", treasuryVaults: ["d"] },
        proofCount: 11,
        recorded: { path: null, runs: [], error: null },
        sessionRuns: [],
        channel: null,
        sessionSettlements: 0,
        sessionSpendBlocks: 0,
        sessionRedteamBlocks: 0,
        webhookEvents: 0,
        ttl: null,
        liveErrors: [],
      });
    const first = store.freeze(stats(0));
    expect(store.freeze(stats(0)).frozenAt).toBe(first.frozenAt);
    for (let i = 1; i <= 55; i++) store.freeze(stats(i));
    expect(store.size).toBe(50);
    expect(store.get(first.sha256)).toBeNull();
  });
});

describe("LiveRunsFileCache", () => {
  it("reports unreadable files instead of throwing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "parsec-runs-"));
    TMP_DIRS.push(dir);
    const file = path.join(dir, "live-runs.json");
    fs.writeFileSync(file, "{not json");
    const loaded = new LiveRunsFileCache(file).load();
    expect(loaded.runs).toEqual([]);
    expect(loaded.error).toMatch(/unreadable/);
    expect(new LiveRunsFileCache(undefined).load().error).toMatch(/not found/);
  });
});

/* ------------------------------------------------------------------------------------------ */
/* Telegram bot                                                                               */
/* ------------------------------------------------------------------------------------------ */

function update(text: string, extra: Record<string, unknown> = {}) {
  return { update_id: 1, message: { message_id: 7, chat: { id: 4242, type: "private" }, from: { id: 9, is_bot: false }, text, ...extra } };
}

class FakeSender implements TelegramSender {
  sent: Array<{ chatId: number | string; text: string; options?: TelegramSendOptions }> = [];
  answered: Array<{ id: string; text?: string }> = [];
  constructor(private readonly fail = false) {}
  async sendMessage(chatId: number | string, text: string, options?: TelegramSendOptions) {
    if (this.fail) throw new Error("network down");
    this.sent.push({ chatId, text, options });
  }
  async answerCallbackQuery(id: string, text?: string) {
    this.answered.push({ id, text });
  }
}

describe("Telegram command parsing", () => {
  it("parses commands, bot mentions and arguments", () => {
    expect(parseTelegramCommand("/start")).toEqual({ name: "start", args: [] });
    expect(parseTelegramCommand("  /CHECK@ParsecBot 2.5 xlm ")).toEqual({ name: "check", args: ["2.5", "xlm"] });
    expect(parseTelegramCommand("/check\n20")).toEqual({ name: "check", args: ["20"] });
    expect(parseTelegramCommand("hello /start")).toBeNull();
    expect(parseTelegramCommand("/")).toBeNull();
  });

  it("validates /check amounts", () => {
    expect(parseCheckAmount(["2"])).toEqual({ ok: true, amountXlm: 2 });
    expect(parseCheckAmount(["0.0000001"])).toEqual({ ok: true, amountXlm: 0.0000001 });
    expect(parseCheckAmount(["5", "XLM"])).toEqual({ ok: true, amountXlm: 5 });
    expect(parseCheckAmount(["5xlm"])).toEqual({ ok: true, amountXlm: 5 });
    expect(parseCheckAmount(["1000000"])).toEqual({ ok: true, amountXlm: 1_000_000 });
    for (const bad of [[], ["0"], ["-1"], ["abc"], ["1e3"], ["1000001"], ["1.12345678"], ["2", "USDC"]]) {
      expect(parseCheckAmount(bad).ok).toBe(false);
    }
  });

  it("extracts chat and text from message updates only", () => {
    expect(extractTelegramMessage(update("/help"))).toEqual({ chatId: 4242, text: "/help", messageId: 7, chatType: "private" });
    expect(extractTelegramMessage({ edited_message: { chat: { id: "-100" }, text: "/stats" } })).toMatchObject({ chatId: "-100" });
    expect(extractTelegramMessage({ update_id: 2 })).toBeNull();
    expect(extractTelegramMessage({ message: { chat: { id: 1 } } })).toBeNull();
    expect(extractTelegramMessage(update("/help", { from: { id: 1, is_bot: true } }))).toBeNull();
  });

  it("compares the webhook secret exactly", () => {
    expect(telegramSecretMatches("s3cret_TOKEN-1", "s3cret_TOKEN-1")).toBe(true);
    expect(telegramSecretMatches("s3cret_TOKEN-1", "s3cret_TOKEN-2")).toBe(false);
    expect(telegramSecretMatches("s3cret_TOKEN-1", "s3cret_TOKEN-1x")).toBe(false);
    expect(telegramSecretMatches("s3cret_TOKEN-1", undefined)).toBe(false);
  });

  it("truncates replies to the Telegram limit", () => {
    expect(truncateTelegramText("ok")).toBe("ok");
    const long = truncateTelegramText("x".repeat(5000));
    expect(long.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_CHARS);
    expect(long.endsWith("(truncated)")).toBe(true);
  });
});

describe("Telegram command replies (no live token)", () => {
  function deps(overrides: Partial<TelegramBotDeps> = {}): TelegramBotDeps {
    const r = relay();
    return {
      deployment: DEPLOYMENT,
      publicOrigin: "https://parsec.test",
      getState: () => r.getState(),
      simulateSpend: (p) => r.simulateSpend(p),
      getStats: async () => (await request(createApp({ config: CONFIG, relay: relay() })).get("/api/stats")).body,
      verifyP30Auth: () => r.verifyP30Auth(),
      ...overrides,
    };
  }

  it("/start explains Parsec in plain words and names every other command", async () => {
    const r = await buildTelegramReply("/start", deps());
    expect(r.command).toBe("start");
    expect(r.text).toContain("The money stays.");
    expect(r.parseMode).toBe("HTML");
    for (const c of TELEGRAM_COMMANDS) if (c.command !== "start") expect(r.text).toContain(`/${c.command}`);
  });

  it("/help lists every command", async () => {
    const r = await buildTelegramReply("/help", deps());
    expect(r.command).toBe("help");
    expect(r.text.split("\n")).toHaveLength(TELEGRAM_COMMANDS.length + 5);
    expect(r.text).toContain("/parsec.tgz try");
  });

  it("/fleet reports the live mode and vault buckets", async () => {
    const r = await buildTelegramReply("/fleet", deps());
    expect(r.command).toBe("fleet");
    expect(r.text).toContain("<b>The agents may pay, within their limits</b>\n<code>3</code> vaults follow one stop order, signed once.");
    expect(r.text).toContain("Ledger <code>6,390,000</code>, protocol <code>30</code>");
    expect(r.text).toContain("Alpha      26.83  18.728 / 5.408 / 2.694");
    expect(r.text).toContain("Beta           -  balances unavailable");
    expect(r.text).toContain("1 XLM is <code>$0.1111</code> (2 of 3 oracles: Reflector, RedStone, Chainlink)");
    const locked = await buildTelegramReply(
      "/fleet",
      deps({ getState: async () => ({ latestLedger: 1, protocolVersion: 30, fleet: { lockdownActive: true }, vaults: [] }) })
    );
    expect(locked.text).toContain("<b>Every agent is stopped</b>");
  });

  it("/check 2 would be paid and /check 20 is refused with #13", async () => {
    const allowed = await buildTelegramReply("/check 2", deps());
    expect(allowed.command).toBe("check");
    expect(allowed.text.startsWith("<b>The contract would pay 2 XLM</b>")).toBe(true);
    expect(allowed.text).toContain("That is <code>$0.22</code>. This agent may pay <code>$1.00</code> at a time.");
    const blocked = await buildTelegramReply("/check 20", deps());
    expect(blocked.text.startsWith("<b>The contract refuses 20 XLM</b>")).toBe(true);
    expect(blocked.text).toContain("The contract's own answer: <code>TreasuryError::PerTxCapExceeded (#13)</code>");
    const bare = await buildTelegramReply("/check", deps());
    expect(bare.text).toContain("refuses 20 XLM");
    expect(bare.text).toContain("This is an example. Ask about your own amount: /check 2");
    expect(blocked.text).not.toContain("example");
    const bad = await buildTelegramReply("/check lots", deps());
    expect(bad.text).toContain("is not an XLM amount");
  });

  it("/stats summarizes the live, SHA-256 sealed stats payload", async () => {
    const r = await buildTelegramReply("/stats", deps());
    expect(r.command).toBe("stats");
    expect(r.text).toContain("<b>Parsec in numbers</b>");
    expect(r.text).toContain("Ledger <code>6,390,000</code>, protocol <code>30</code>");
    expect(r.text).toContain(`Contracts on Stellar testnet: <code>${INSTANCES}</code>, with <code>${PROOF_COUNT}</code> recorded proofs`);
    expect(r.text).toContain(`Checks of the price guard: <code>${RECORDED_RUNS.length} of ${RECORDED_RUNS.length}</code> passed`);
    expect(r.text).toContain("The contracts stay on the ledger for at least <code>30.9 days</code>");
    expect(r.text).toMatch(/<code>SHA-256<\/code>\):\n<code>[0-9a-f]{64}<\/code>/);
    expect(r.text).toContain('<a href="https://parsec.test/?view=stats">https://parsec.test/?view=stats</a>');
  });

  it("/proofs lists all recorded proofs and the live CustomAccount re-check", async () => {
    const r = await buildTelegramReply("/proofs", deps());
    expect(r.command).toBe("proofs");
    expect(r.text).toContain(`Recorded on Stellar Testnet: ${PROOF_COUNT}.`);
    for (const p of Object.values(DEPLOYMENT.proofs ?? {})) expect(r.text).toContain(`<a href="${p.explorerUrl}">`);
    expect(r.text).toContain("<b>Checked again just now:</b> the approval a vault checked with its owner's post-quantum key (<code>__check_auth</code>) is <code>SUCCESS</code> at ledger <code>6,382,312</code>");
    const lines: string[] = [];
    const offline = await buildTelegramReply(
      "/proofs",
      deps({
        log: (l) => lines.push(l),
        verifyP30Auth: async () => {
          throw new Error("rpc down");
        },
      })
    );
    expect(offline.text).toContain("nothing was checked again just now");
    expect(lines).toEqual(["[telegram] /proofs could not check its proof again: rpc down"]);
  });

  it("answers unknown commands, plain text and live failures with readable text", async () => {
    expect(await buildTelegramReply("/launch", deps())).toEqual({
      command: "unknown",
      text: "Unknown command <code>/launch</code>. Send /help for the list.",
      parseMode: "HTML",
    });
    expect((await buildTelegramReply("hi", deps())).command).toBeNull();
    const lines: string[] = [];
    const failing = await buildTelegramReply(
      "/fleet",
      deps({
        log: (l) => lines.push(l),
        getState: async () => {
          throw new Error("rpc timeout");
        },
      })
    );
    expect(failing.text).toBe("Stellar Testnet did not answer /fleet. Please try again shortly.");
    expect(lines).toEqual(["[telegram] /fleet failed: rpc timeout"]);
  });
});

describe("POST /api/telegram/webhook", () => {
  it("dry-runs every command when no bot token is set, using the live relay", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r });
    for (const c of TELEGRAM_COMMANDS) {
      const text = c.command === "check" ? "/check 20" : `/${c.command}`;
      const res = await request(app).post("/api/telegram/webhook").send(update(text));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true, handled: true, command: c.command, delivered: false, chatId: 4242 });
      expect(typeof res.body.reply).toBe("string");
    }
    expect(r.simulateSpend).toHaveBeenCalledWith({ amountXlm: 20 });
    expect(r.verifyP30Auth).toHaveBeenCalled();
    // The blocked /check 20 goes through the shared path: session audit, counters and a signed alert.
    const events = (await request(app).get("/api/webhooks/events")).body;
    expect(JSON.stringify(events)).toContain("policy.cap_exceeded");
    const stats = (await request(app).get("/api/stats")).body;
    expect(stats.blocked.sessionSpendBlocks).toBe(1);
    expect(JSON.stringify((await request(app).get("/api/audit-log")).body)).toContain("telegram /check");
  });

  it("ignores non-message updates and rejects non-object bodies", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    expect((await request(app).post("/api/telegram/webhook").send({ update_id: 5, callback_query: {} })).body).toEqual({ ok: true, handled: false });
    expect((await request(app).post("/api/telegram/webhook").send([1, 2])).status).toBe(400);
  });

  it("requires the X-Telegram-Bot-Api-Secret-Token header when a secret is configured", async () => {
    const app = createApp({ config: { ...CONFIG, telegramWebhookSecret: "parsec_test_secret-123" }, relay: relay() });
    expect((await request(app).post("/api/telegram/webhook").send(update("/help"))).status).toBe(401);
    expect((await request(app).post("/api/telegram/webhook").set(TELEGRAM_SECRET_HEADER, "wrong").send(update("/help"))).status).toBe(401);
    const ok = await request(app).post("/api/telegram/webhook").set("X-Telegram-Bot-Api-Secret-Token", "parsec_test_secret-123").send(update("/help"));
    expect(ok.status).toBe(200);
    expect(ok.body.command).toBe("help");
  });

  it("never leaves a bot open: without a secret of its own the API takes one from the bot token", () => {
    const own = telegramWebhookSecret(undefined, "123456:TEST-token-value");
    expect(own).toMatch(/^[0-9a-f]{64}$/);
    expect(telegramWebhookSecret(undefined, "123456:another")).not.toBe(own);
    expect(telegramWebhookSecret("chosen", "123456:TEST-token-value")).toBe("chosen");
    expect(telegramWebhookSecret(undefined, undefined)).toBeUndefined();
  });

  it("sends the reply through the sender when one is configured", async () => {
    const sender = new FakeSender();
    const app = createApp({ config: CONFIG, relay: relay(), telegramSender: sender });
    const res = await request(app).post("/api/telegram/webhook").send(update("/check 2"));
    expect(res.body).toEqual({ ok: true, handled: true, command: "check", delivered: true });
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]!.chatId).toBe(4242);
    expect(sender.sent[0]!.text.startsWith("<b>The contract would pay 2 XLM</b>")).toBe(true);
    expect(sender.sent[0]!.options?.parseMode).toBe("HTML");
  });

  it("answers 200 with deliveryError when sending fails, so Telegram does not retry forever", async () => {
    const app = createApp({ config: CONFIG, relay: relay(), telegramSender: new FakeSender(true) });
    const res = await request(app).post("/api/telegram/webhook").send(update("/help"));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ delivered: false, deliveryError: "network down" });
  });

  it("reports its configuration without secrets", async () => {
    const token = "123456:TEST-token-value";
    const app = createApp({ config: { ...CONFIG, telegramBotToken: token, telegramWebhookSecret: "abc" }, relay: relay() });
    const res = await request(app).get("/api/telegram/status");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ botTokenConfigured: true, secretRequired: true, webhookPath: "/api/telegram/webhook" });
    expect(res.body.commands).toHaveLength(6);
    expect(JSON.stringify(res.body)).not.toContain(token);
    const dry = await request(createApp({ config: CONFIG, relay: relay() })).get("/api/telegram/status");
    expect(dry.body).toMatchObject({ botTokenConfigured: false, secretRequired: false });
  });
});

describe("TelegramBotClient", () => {
  it("posts sendMessage to the Bot API with the chat id and plain text", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }) as unknown as typeof fetch;
    await new TelegramBotClient("123:ABC", fakeFetch).sendMessage(4242, "hello");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.telegram.org/bot123:ABC/sendMessage");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ chat_id: 4242, text: "hello", link_preview_options: { is_disabled: true } });
  });

  it("raises Bot API errors without leaking the token", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ ok: false, description: "Bad Request: chat not found" }), { status: 400 })) as unknown as typeof fetch;
    await expect(new TelegramBotClient("123:SECRET", fakeFetch).sendMessage(1, "x")).rejects.toThrow("HTTP 400 Bad Request: chat not found");
    const leaky = (async (url: string) => {
      throw new Error(`connect ECONNREFUSED ${url}`);
    }) as unknown as typeof fetch;
    const err = await new TelegramBotClient("123:SECRET", leaky).sendMessage(1, "x").catch((e: Error) => e);
    expect(String(err)).not.toContain("123:SECRET");
    expect(String(err)).toContain("<token>");
    expect(() => new TelegramBotClient("")).toThrow(/empty/);
  });

  it("is used automatically when PARSEC_TELEGRAM_BOT_TOKEN is configured", async () => {
    const realFetch = globalThis.fetch;
    const seen: string[] = [];
    const stub = vi.fn(async (url: string | URL | Request) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    // The client captures the global fetch at construction, so the app is built after stubbing.
    globalThis.fetch = stub as unknown as typeof fetch;
    try {
      const stubbed = createApp({ config: { ...CONFIG, telegramBotToken: "999:UNIT" }, relay: relay() });
      const res = await request(stubbed).post("/api/telegram/webhook").send(update("/help"));
      expect(res.body.delivered).toBe(true);
      expect(seen).toEqual(["https://api.telegram.org/bot999:UNIT/sendMessage"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
