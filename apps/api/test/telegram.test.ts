import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import type { ApiConfig, DeploymentInfo } from "../src/config.js";
import { normalizePublicOrigin, resolveRequestOrigin } from "../src/origin.js";
import type { ParsecRelay } from "../src/relay.js";
import { SPA_CSP, recoveryCsp } from "../src/security-headers.js";
import {
  TELEGRAM_CALLBACKS,
  TELEGRAM_COMMANDS,
  TELEGRAM_MAX_MESSAGE_CHARS,
  TELEGRAM_MINI_APP_TABS,
  TELEGRAM_PROFILE,
  TelegramBotClient,
  type TelegramBotDeps,
  type TelegramInlineButton,
  type TelegramReplyMarkup,
  type TelegramSendOptions,
  type TelegramSender,
  buildTelegramReply,
  callbackAnswerText,
  callbackDataToCommand,
  escapeHtml,
  extractTelegramCallback,
  htmlToPlainText,
  prepareTelegramText,
  telegramMiniAppUrl,
  vaultTable,
} from "../src/telegram.js";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const DEPLOYMENT = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/testnet.json"), "utf8")) as DeploymentInfo;
const LIVE_RUNS_PATH = path.join(ROOT, "deployments/live-runs.json");
const VAULT_ALPHA = DEPLOYMENT.contracts.treasuryVaults[0]!;
const HTTPS = "https://parsec.test";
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

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "parsec-tg-"));
  TMP_DIRS.push(dir);
  return dir;
}

function relay(overrides: Partial<ParsecRelay> = {}): ParsecRelay {
  const forbidden = () => vi.fn(async () => Promise.reject(new Error("write path must not be reached from Telegram")));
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
    settleVoucher: forbidden(),
    depositMuxed: forbidden(),
    runRedteam: forbidden(),
    qdayLockdown: forbidden(),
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
    getRecentContractEvents: vi.fn(async () => ({ startLedger: 1, latestLedger: 2, events: [] })),
    ...overrides,
  } as ParsecRelay;
}

function deps(overrides: Partial<TelegramBotDeps> = {}): TelegramBotDeps {
  const r = relay();
  return {
    deployment: DEPLOYMENT,
    publicOrigin: HTTPS,
    chatType: "private",
    getState: () => r.getState(),
    simulateSpend: (p) => r.simulateSpend(p),
    getStats: async () => (await request(createApp({ config: CONFIG, relay: relay() })).get("/api/stats")).body,
    ...overrides,
  };
}

const buttons = (m: TelegramReplyMarkup | undefined): TelegramInlineButton[] => (m?.inline_keyboard ?? []).flat();
const layout = (m: TelegramReplyMarkup | undefined) =>
  (m?.inline_keyboard ?? []).map((row) => row.map((b) => [b.text, b.web_app?.url ?? b.url ?? b.callback_data]));

class FakeSender implements TelegramSender {
  sent: Array<{ chatId: number | string; text: string; options?: TelegramSendOptions }> = [];
  answered: Array<{ id: string; text?: string }> = [];
  constructor(private readonly failAnswer = false) {}
  async sendMessage(chatId: number | string, text: string, options?: TelegramSendOptions) {
    this.sent.push({ chatId, text, options });
  }
  async answerCallbackQuery(id: string, text?: string) {
    if (this.failAnswer) throw new Error("query is too old");
    this.answered.push({ id, text });
  }
}

function callbackUpdate(data: string, extra: { chat?: Record<string, unknown> | null } = {}) {
  const chat = extra.chat === undefined ? { id: 4242, type: "private" } : extra.chat;
  return {
    update_id: 2,
    callback_query: {
      id: "cbq-77",
      from: { id: 9, is_bot: false },
      ...(chat ? { message: { message_id: 8, chat } } : {}),
      data,
    },
  };
}

describe("Telegram HTML escaping", () => {
  it("escapes &, <, > and double quotes and round-trips to plain text", () => {
    expect(escapeHtml(`<a href="x">Tom & Jerry</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;Tom &amp; Jerry&lt;/a&gt;");
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(42)).toBe("42");
    expect(htmlToPlainText(`<b>BLOCKED</b> &lt;x&gt; &amp; <a href="https://e.test/tx">Explorer</a>`)).toBe(
      "BLOCKED <x> & Explorer https://e.test/tx"
    );
  });

  it("escapes every dynamic value interpolated into the cards", async () => {
    const hostile = `<script>alert("x")</script> & co`;
    const proofs = await buildTelegramReply(
      "/proofs",
      deps({
        deployment: {
          ...DEPLOYMENT,
          proofs: { evil: { label: hostile, txHash: "ab".repeat(32), explorerUrl: `https://stellar.expert/tx/"><b>x` } },
        },
      })
    );
    expect(proofs.text).not.toContain("<script>");
    expect(proofs.text).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; co");
    expect(proofs.text).toContain('<a href="https://stellar.expert/tx/&quot;&gt;&lt;b&gt;x">&lt;script&gt;');

    const fleet = await buildTelegramReply(
      "/fleet",
      deps({ getState: async () => ({ latestLedger: 1, protocolVersion: "<30>", fleet: { lockdownActive: false, pqNonce: "<n>" }, vaults: [{ name: "Vault <i>Evil</i>", contractId: "C<>", buckets: null }] }) })
    );
    expect(fleet.text).not.toMatch(/<i>|<30>|<n>/);
    expect(fleet.text).toContain("<code>&lt;30&gt;</code>");
    expect(fleet.text).toContain("&lt;i&gt;Evil&lt;/i&gt;");

    const failing = await buildTelegramReply(
      "/stats",
      deps({
        log: () => undefined,
        getStats: async () => {
          throw new Error("<b>rpc</b> & down");
        },
      })
    );
    expect(failing.text).toBe("Stellar Testnet did not answer /stats. Please try again shortly.");
    expect(layout(failing.replyMarkup)).toEqual([[["Retry", "cb:stats"]]]);

    const bad = await buildTelegramReply("/check <b>lots</b>", deps());
    expect(bad.text).toContain("&quot;&lt;b&gt;lots&lt;/b&gt;&quot; is not an XLM amount");
    expect(bad.text.startsWith("<b>That is not an amount</b>")).toBe(true);

    const supplier = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
    const poison = "GBRP222222222222222222222222222222222222222222222222OX2H";
    const lookalike = await buildTelegramReply(
      `/check 2 ${poison}`,
      deps({
        deployment: { ...deps().deployment, merchantPublicKey: supplier },
        simulateSpend: async (p) => ({
          amountXlm: p.amountXlm,
          stroops: "20000000",
          recipient: p.recipient ?? poison,
          capUsd: 1,
          allowed: false,
          usdE7: null,
          estimatedUsd: 0.25,
          errorCode: "ContractError #10",
          errorName: "TreasuryError::RecipientNotAllowlisted",
          diagnostic: "not allowlisted",
          cpuInstructions: 0,
        }),
      })
    );
    expect(lookalike.text).toContain("This looks like your supplier, but it is another address.");
  });

  it("names all three oracle sources (2 of 3 quorum) in /fleet and /stats", async () => {
    const fleet = await buildTelegramReply("/fleet", deps());
    for (const word of ["Reflector", "RedStone", "Chainlink", "2 of 3"]) {
      expect(fleet.text).toContain(word);
    }
    const stats = await buildTelegramReply("/stats", deps());
    for (const word of ["Reflector", "RedStone", "Chainlink", "2 of 3"]) {
      expect(stats.text).toContain(word);
    }
  });

  it("only emits the Telegram HTML tags b, code, pre and a", async () => {
    for (const c of TELEGRAM_COMMANDS) {
      const r = await buildTelegramReply(c.command === "check" ? "/check 20" : `/${c.command}`, deps());
      const tags = new Set([...r.text.matchAll(/<\/?([a-z]+)/g)].map((m) => m[1]));
      for (const t of tags) expect(["b", "code", "pre", "a"]).toContain(t);
      expect(r.text).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it("renders an aligned vault table for the <pre> block", () => {
    expect(
      vaultTable([
        { name: "Vault Alpha", buckets: { total_tracked: "268300000", cold_pq: "187280000", tax_reserve: "54080000", agent_hot: "26940000" } },
        { name: "Vault Gamma", buckets: null },
      ])
    ).toBe(["VAULT  TOTAL XLM  COLD / RESERVE / AGENT", "Alpha      26.83  18.728 / 5.408 / 2.694", "Gamma          -  balances unavailable"].join("\n"));
  });
});

describe("Telegram inline keyboards", () => {
  const app = (q: Record<string, string> = {}) => telegramMiniAppUrl(HTTPS, q);

  it("builds Mini App deep links under ?tg=1", () => {
    expect(telegramMiniAppUrl("https://parsec.test/")).toBe("https://parsec.test/?tg=1");
    expect(app({ tab: "redteam" })).toBe("https://parsec.test/?tg=1&tab=redteam");
    expect(app({ view: "stats" })).toBe("https://parsec.test/?tg=1&view=stats");
    expect(TELEGRAM_MINI_APP_TABS).toEqual(["vault", "redteam", "qday", "deploy", "mpp", "proofs"]);
  });

  it("attaches web_app buttons on an HTTPS origin, exactly as specified per command", async () => {
    expect(layout((await buildTelegramReply("/start", deps())).replyMarkup)).toEqual([
      [["Fool the Agent", app()]],
      [
        ["Limits for Your Account", app({ view: "protect" })],
        ["Hand In a Key", app({ view: "found" })],
      ],
      [
        ["Deploy Your Own Vault", app({ tab: "deploy" })],
        ["Live Proofs", app({ tab: "proofs" })],
      ],
      [
        ["The Fleet", "cb:fleet"],
        ["Pay 20 XLM?", "cb:check:20"],
        ["In Numbers", "cb:stats"],
      ],
    ]);
    expect(layout((await buildTelegramReply("/help", deps())).replyMarkup)).toEqual([
      [["Open Parsec", app()]],
      [
        ["The Fleet", "cb:fleet"],
        ["Pay 20 XLM?", "cb:check:20"],
        ["In Numbers", "cb:stats"],
      ],
      [["Transactions to Check", "cb:proofs"]],
    ]);
    expect(layout((await buildTelegramReply("/fleet", deps())).replyMarkup)).toEqual([
      [
        ["Stop the Fleet", app({ tab: "qday" })],
        ["Refresh", "cb:fleet"],
      ],
    ]);
    expect(layout((await buildTelegramReply("/check 20", deps())).replyMarkup)).toEqual([
      [["Attack the Limits", app({ tab: "redteam" })]],
      [
        ["Pay 2 XLM?", "cb:check:2"],
        ["Pay 20 XLM?", "cb:check:20"],
      ],
    ]);
    expect(layout((await buildTelegramReply("/stats", deps())).replyMarkup)).toEqual([
      [
        ["Open the Numbers", app({ view: "stats" })],
        ["Refresh", "cb:stats"],
      ],
    ]);
    expect(layout((await buildTelegramReply("/proofs", deps())).replyMarkup)).toEqual([[["Open the Transactions", app({ tab: "proofs" })]]]);
    for (const b of buttons((await buildTelegramReply("/start", deps())).replyMarkup)) {
      expect(Boolean(b.web_app) !== Boolean(b.callback_data)).toBe(true);
      if (b.callback_data) expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
    }
  });

  it("omits web_app buttons on a non-HTTPS origin and keeps the callback buttons", async () => {
    for (const origin of ["http://127.0.0.1:8787", undefined, "javascript:alert(1)"]) {
      for (const c of TELEGRAM_COMMANDS) {
        const r = await buildTelegramReply(c.command === "check" ? "/check 2" : `/${c.command}`, deps({ publicOrigin: origin }));
        expect(buttons(r.replyMarkup).some((b) => b.web_app || b.url)).toBe(false);
      }
    }
    const start = await buildTelegramReply("/start", deps({ publicOrigin: "http://127.0.0.1:8787" }));
    expect(layout(start.replyMarkup)).toEqual([
      [
        ["The Fleet", "cb:fleet"],
        ["Pay 20 XLM?", "cb:check:20"],
        ["In Numbers", "cb:stats"],
      ],
    ]);
    expect((await buildTelegramReply("/proofs", deps({ publicOrigin: "http://127.0.0.1:8787" }))).replyMarkup).toBeUndefined();
    expect(layout((await buildTelegramReply("/fleet", deps({ publicOrigin: "http://127.0.0.1:8787" }))).replyMarkup)).toEqual([[["Refresh", "cb:fleet"]]]);
  });

  it("uses plain url buttons in group chats, where Telegram rejects web_app buttons", async () => {
    const r = await buildTelegramReply("/start", deps({ chatType: "supergroup" }));
    const links = buttons(r.replyMarkup).filter((b) => !b.callback_data);
    expect(links.map((b) => b.url)).toEqual([`${HTTPS}/`, `${HTTPS}/?view=protect`, `${HTTPS}/?view=found`, `${HTTPS}/?tab=deploy`, `${HTTPS}/?tab=proofs`]);
    expect(links.some((b) => b.web_app)).toBe(false);
  });
});

describe("Telegram callback queries", () => {
  it("maps callback_data to the read-only commands and rejects everything else", () => {
    expect(callbackDataToCommand("cb:fleet")).toBe("/fleet");
    expect(callbackDataToCommand("cb:stats")).toBe("/stats");
    expect(callbackDataToCommand("cb:proofs")).toBe("/proofs");
    expect(callbackDataToCommand("cb:help")).toBe("/help");
    expect(callbackDataToCommand("cb:check:20")).toBe("/check 20");
    expect(callbackDataToCommand("cb:check:0.5")).toBe("/check 0.5");
    for (const bad of ["cb:check:", "cb:check:1e9", "cb:check:2;rm", "cb:lockdown", "fleet", "cb:fleet ", "cb:check:12345678"]) {
      expect(callbackDataToCommand(bad)).toBeNull();
    }
    expect(TELEGRAM_CALLBACKS).toEqual(["cb:fleet", "cb:check:<amount>", "cb:stats", "cb:proofs", "cb:help"]);
    expect(callbackAnswerText("/check 20")).toBe("Asking the contract about 20 XLM");
    expect(callbackAnswerText(null)).toBe("Unknown action");
  });

  it("extracts button presses only when they carry an id and data", () => {
    expect(extractTelegramCallback(callbackUpdate("cb:fleet"))).toEqual({ callbackQueryId: "cbq-77", data: "cb:fleet", chatId: 4242, chatType: "private" });
    expect(extractTelegramCallback(callbackUpdate("cb:fleet", { chat: null }))).toMatchObject({ chatId: null, chatType: null });
    expect(extractTelegramCallback({ callback_query: {} })).toBeNull();
    expect(extractTelegramCallback({ callback_query: { id: "1" } })).toBeNull();
    expect(extractTelegramCallback({ callback_query: { id: "1", data: "cb:fleet", from: { is_bot: true } } })).toBeNull();
  });

  it("says that everybody is stopped when that is why the contract refuses", async () => {
    const r = relay();
    const usual = r.simulateSpend;
    r.simulateSpend = vi.fn(async (p) => ({ ...(await usual(p)), allowed: false, errorCode: "ContractError #100", errorName: "LockdownError::FleetEmergencyLockdown" }));
    const res = await request(createApp({ config: CONFIG, relay: r })).post("/api/telegram/webhook").send(callbackUpdate("cb:check:2"));
    expect(res.body.reply).toContain("Somebody pressed the stop button of this shared demo");
    expect(res.body.reply).not.toContain("at a time");
  });

  it("answers every callback in dry-run with the same card as the typed command", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r });
    const cases: Array<[string, string]> = [
      ["cb:fleet", "fleet"],
      ["cb:check:20", "check"],
      ["cb:check:2", "check"],
      ["cb:stats", "stats"],
      ["cb:proofs", "proofs"],
      ["cb:help", "help"],
    ];
    for (const [data, command] of cases) {
      const res = await request(app).post("/api/telegram/webhook").send(callbackUpdate(data));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true, handled: true, callbackQuery: true, callbackData: data, callbackAnswered: false, command, delivered: false, chatId: 4242, parseMode: "HTML" });
      if (command === "fleet") expect(res.body.reply.startsWith("<b>The agents may pay")).toBe(true);
    }
    const blocked = await request(app).post("/api/telegram/webhook").send(callbackUpdate("cb:check:20"));
    expect(blocked.body.reply.startsWith("<b>The contract refuses 20 XLM</b>")).toBe(true);
    expect(r.simulateSpend).toHaveBeenCalledWith({ amountXlm: 20 });
    expect(r.simulateSpend).toHaveBeenCalledWith({ amountXlm: 2 });
    for (const write of [r.settleVoucher, r.depositMuxed, r.runRedteam, r.qdayLockdown]) expect(write).not.toHaveBeenCalled();
    expect(JSON.stringify((await request(app).get("/api/audit-log")).body)).toContain("telegram cb:check:20");

    const unknown = await request(app).post("/api/telegram/webhook").send(callbackUpdate("cb:lockdown"));
    expect(unknown.body).toMatchObject({ handled: true, command: "unknown", delivered: false });
    expect(unknown.body.reply).toBeUndefined();
    const noChat = await request(app).post("/api/telegram/webhook").send(callbackUpdate("cb:fleet", { chat: null }));
    expect(noChat.body).toMatchObject({ handled: true, command: "fleet", delivered: false });
  });

  it("calls answerCallbackQuery and sends the HTML card with its keyboard", async () => {
    const sender = new FakeSender();
    const app = createApp({ config: CONFIG, relay: relay(), telegramSender: sender });
    const res = await request(app).post("/api/telegram/webhook").set("X-Forwarded-Proto", "https").set("Host", "parsec.live").send(callbackUpdate("cb:check:20"));
    expect(res.body).toMatchObject({ ok: true, handled: true, callbackAnswered: true, command: "check", delivered: true });
    expect(sender.answered).toEqual([{ id: "cbq-77", text: "Asking the contract about 20 XLM" }]);
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]!.chatId).toBe(4242);
    expect(sender.sent[0]!.options?.parseMode).toBe("HTML");
    expect(sender.sent[0]!.text.startsWith("<b>The contract refuses")).toBe(true);
    expect(layout(sender.sent[0]!.options?.replyMarkup)[0]).toEqual([["Attack the Limits", "https://parsec.live/?tg=1&tab=redteam"]]);

    const unknown = await request(app).post("/api/telegram/webhook").send(callbackUpdate("cb:nope"));
    expect(unknown.body).toMatchObject({ command: "unknown", callbackAnswered: true, delivered: false });
    expect(sender.answered[1]).toEqual({ id: "cbq-77", text: "Unknown action" });
    expect(sender.sent).toHaveLength(1);
  });

  it("still sends the card when answerCallbackQuery fails", async () => {
    const sender = new FakeSender(true);
    const app = createApp({ config: CONFIG, relay: relay(), telegramSender: sender });
    const res = await request(app).post("/api/telegram/webhook").send(callbackUpdate("cb:stats"));
    expect(res.body).toMatchObject({ callbackAnswered: false, callbackError: "query is too old", command: "stats", delivered: true });
    expect(sender.sent[0]!.text.startsWith("<b>Parsec in numbers</b>")).toBe(true);
  });

  it("sends message replies with web_app buttons resolved from the request origin", async () => {
    const sender = new FakeSender();
    const app = createApp({ config: CONFIG, relay: relay(), telegramSender: sender });
    const msg = { update_id: 3, message: { message_id: 1, chat: { id: 5, type: "private" }, text: "/start" } };
    await request(app).post("/api/telegram/webhook").set("X-Forwarded-Proto", "https").set("Host", "parsec.live").send(msg);
    expect(buttons(sender.sent[0]!.options?.replyMarkup).find((b) => b.web_app)?.web_app?.url).toBe("https://parsec.live/?tg=1");
    await request(app).post("/api/telegram/webhook").send(msg);
    expect(buttons(sender.sent[1]!.options?.replyMarkup).some((b) => b.web_app)).toBe(false);
  });
});

describe("GET /api/telegram/status Mini App metadata", () => {
  it("reports Mini App, callback and menu button support for the request origin", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const https = (await request(app).get("/api/telegram/status").set("X-Forwarded-Proto", "https").set("Host", "parsec.live")).body;
    expect(https).toMatchObject({
      miniAppSupported: true,
      callbackQueriesSupported: true,
      menuButtonUrl: "https://parsec.live/?tg=1",
      webAppButtons: true,
      parseMode: "HTML",
      readOnly: true,
    });
    expect(https.miniAppTabs).toEqual(["vault", "redteam", "qday", "deploy", "mpp", "proofs"]);
    expect(https.callbacks).toEqual([...TELEGRAM_CALLBACKS]);
    expect(https.commands).toHaveLength(6);
    const local = (await request(app).get("/api/telegram/status").set("Host", "127.0.0.1:8787")).body;
    expect(local).toMatchObject({ miniAppSupported: true, menuButtonUrl: "http://127.0.0.1:8787/?tg=1", webAppButtons: false });
  });

  it("advertises the bot, callbacks and Mini App deep links in /.well-known/parsec.json", async () => {
    const app = createApp({ config: CONFIG, relay: relay() });
    const wk = (await request(app).get("/.well-known/parsec.json").set("X-Forwarded-Proto", "https").set("Host", "parsec.live")).body;
    expect(wk.telegram).toMatchObject({
      bot: "@parsec_treasury_bot",
      readOnly: true,
      parseMode: "HTML",
      webhook: "https://parsec.live/api/telegram/webhook",
      callbackQueries: [...TELEGRAM_CALLBACKS],
      miniApp: { url: "https://parsec.live/?tg=1", webAppButtons: true, statsView: "https://parsec.live/?tg=1&view=stats", externalScripts: 0 },
    });
    expect(wk.telegram.miniApp.deepLinkTabs).toContainEqual({ tab: "redteam", url: "https://parsec.live/?tg=1&tab=redteam" });
    expect(wk.endpoints.map((e: { path: string }) => e.path)).toContain("/recovery");
  });

  it("prefers a configured PARSEC_PUBLIC_ORIGIN and ignores invalid ones", async () => {
    const app = createApp({ config: { ...CONFIG, publicOrigin: "https://mission.parsec.example/" }, relay: relay() });
    expect((await request(app).get("/api/telegram/status")).body.menuButtonUrl).toBe("https://mission.parsec.example/?tg=1");
    expect(normalizePublicOrigin("https://a.example:8443/path?q=1")).toBe("https://a.example:8443");
    for (const bad of ["", "ftp://a.example", "https://user:pw@a.example", "not a url", "javascript:alert(1)"]) {
      expect(normalizePublicOrigin(bad)).toBeNull();
    }
    const req = { protocol: "http", get: (n: string) => (n === "host" ? "x.example" : undefined) };
    expect(resolveRequestOrigin(req, { publicOrigin: "javascript:alert(1)" })).toBe("http://x.example");
    expect(resolveRequestOrigin(req, { publicOrigin: "https://p.example" })).toBe("https://p.example");
  });
});

describe("TelegramBotClient HTML and callbacks", () => {
  function capture() {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }) as unknown as typeof fetch;
    return { calls, client: new TelegramBotClient("123:ABC", fakeFetch) };
  }

  it("sends parse_mode HTML and reply_markup inline_keyboard", async () => {
    const { calls, client } = capture();
    const replyMarkup = { inline_keyboard: [[{ text: "Refresh Fleet", callback_data: "cb:fleet" }]] };
    await client.sendMessage(4242, "<b>NORMAL</b>", { parseMode: "HTML", replyMarkup });
    expect(calls[0]!.url).toBe("https://api.telegram.org/bot123:ABC/sendMessage");
    expect(calls[0]!.body).toEqual({ chat_id: 4242, text: "<b>NORMAL</b>", parse_mode: "HTML", reply_markup: replyMarkup, link_preview_options: { is_disabled: true } });
    await client.sendMessage(1, "x", { parseMode: "HTML", replyMarkup: { inline_keyboard: [] } });
    expect(calls[1]!.body.reply_markup).toBeUndefined();
  });

  it("posts answerCallbackQuery with a capped toast, and writes the bot profile only where it differs", async () => {
    const { calls, client } = capture();
    await client.answerCallbackQuery("cbq-1", "x".repeat(300));
    await client.answerCallbackQuery("cbq-2");
    expect(calls[0]!.url).toBe("https://api.telegram.org/bot123:ABC/answerCallbackQuery");
    expect(calls[0]!.body).toEqual({ callback_query_id: "cbq-1", text: "x".repeat(200) });
    expect(calls[1]!.body).toEqual({ callback_query_id: "cbq-2" });

    expect(TELEGRAM_PROFILE.description.length).toBeLessThanOrEqual(512);
    expect(TELEGRAM_PROFILE.shortDescription.length).toBeLessThanOrEqual(120);
    const profile = { getMyDescription: { description: "old" }, getMyShortDescription: { short_description: "" }, getMyCommands: [{ command: "start", description: "old" }], getMe: { id: 7 }, getUserProfilePhotos: { total_count: 0 }, getWebhookInfo: { url: "https://p.example/hook", allowed_updates: ["message"] } } as Record<string, unknown>;
    const seen: string[] = [];
    const bot = new TelegramBotClient("123:ABC", (async (url: string, init: RequestInit) => {
      const method = url.split("/").pop()!;
      seen.push(method);
      if (method === "setWebhook") {
        expect(JSON.parse(String(init.body))).toEqual({ url: "https://p.example/hook", allowed_updates: ["message", "callback_query"], secret_token: "s3cret" });
        profile.getWebhookInfo = JSON.parse(String(init.body));
      }
      if (method === "setMyDescription") profile.getMyDescription = JSON.parse(String(init.body));
      if (method === "setMyShortDescription") profile.getMyShortDescription = JSON.parse(String(init.body));
      if (method === "setMyCommands") profile.getMyCommands = JSON.parse(String(init.body)).commands;
      if (method === "setMyProfilePhoto") {
        const form = init.body as FormData;
        expect(JSON.parse(String(form.get("photo")))).toEqual({ type: "static", photo: "attach://picture" });
        expect((form.get("picture") as File).size).toBe(3);
        profile.getUserProfilePhotos = { total_count: 1 };
      }
      return new Response(JSON.stringify({ ok: true, result: profile[method] ?? true }), { status: 200 });
    }) as unknown as typeof fetch);
    expect(await bot.syncProfile(new Uint8Array(3), "s3cret")).toEqual(["button presses", "description", "short description", "commands", "picture"]);
    seen.length = 0;
    expect(await bot.syncProfile(new Uint8Array(3))).toEqual([]);
    expect(seen.every((m) => m.startsWith("get"))).toBe(true);

    // A dropped connection is tried again.
    let drops = 2;
    const shaky = new TelegramBotClient("123:ABC", (async () => {
      if (drops-- > 0) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }) as unknown as typeof fetch);
    await shaky.answerCallbackQuery("cbq-3");
    expect(drops).toBe(-1);

    // Every address of the host timed out: the cause carries a code and no message.
    const refused = Object.assign(new AggregateError([new Error("connect ETIMEDOUT")]), { code: "ETIMEDOUT" });
    const offline = new TelegramBotClient("123:ABC", (async () => {
      throw new TypeError("fetch failed", { cause: refused });
    }) as unknown as typeof fetch);
    await expect(offline.syncProfile()).rejects.toThrow("Telegram getWebhookInfo: fetch failed: ETIMEDOUT");
  });

  it("keeps the links of the proof card, because Telegram does not count tags", async () => {
    const recorded = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../../deployments/testnet.json"), "utf8"));
    const { text } = await buildTelegramReply("/proofs", deps({ deployment: { ...DEPLOYMENT, proofs: recorded.proofs } }));
    expect(text.length).toBeGreaterThan(TELEGRAM_MAX_MESSAGE_CHARS);
    expect(prepareTelegramText(text, "HTML")).toEqual({ text, parseMode: "HTML" });
    expect(text).toMatch(/<b>21\.<\/b> <a href="[^"]+">a leaked key hands itself in/);
  });

  it("falls back to plain text for an HTML card over the limit instead of cutting a tag", () => {
    const long = `<b>PROOFS</b>\n${"<code>ab&amp;cd</code>\n".repeat(900)}`;
    const prepared = prepareTelegramText(long, "HTML");
    expect(prepared.parseMode).toBeUndefined();
    expect(prepared.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_CHARS);
    expect(prepared.text).not.toContain("<code>");
    expect(prepared.text).toContain("ab&cd");
    expect(prepareTelegramText("<b>ok</b>", "HTML")).toEqual({ text: "<b>ok</b>", parseMode: "HTML" });
  });

  it("never leaks the token from answerCallbackQuery errors", async () => {
    const leaky = (async (url: string) => {
      throw new Error(`getaddrinfo ENOTFOUND ${url}`);
    }) as unknown as typeof fetch;
    const err = await new TelegramBotClient("777:SECRET", leaky).answerCallbackQuery("1", "x").catch((e: Error) => e);
    expect(String(err)).not.toContain("777:SECRET");
    expect(String(err)).toContain("<token>");
    const rejecting = (async () => new Response(JSON.stringify({ ok: false, description: "Bad Request: query is too old" }), { status: 400 })) as unknown as typeof fetch;
    await expect(new TelegramBotClient("777:SECRET", rejecting).answerCallbackQuery("1")).rejects.toThrow("Telegram answerCallbackQuery failed: HTTP 400 Bad Request: query is too old");
  });
});

describe("Content-Security-Policy and framing", () => {
  const RECOVERY = `<!doctype html><html><head><style>body{color:#fff}</style></head><body><script>console.log("recovery")</script></body></html>`;
  const b64 = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest("base64");

  function appWithFiles() {
    const dir = tmpDir();
    const web = path.join(dir, "web");
    fs.mkdirSync(web);
    fs.writeFileSync(path.join(web, "index.html"), "<!doctype html><title>Parsec</title>");
    const recovery = path.join(dir, "parsec-recovery.html");
    fs.writeFileSync(recovery, RECOVERY);
    return createApp({ config: { ...CONFIG, webDistDir: web, recoveryHtmlPath: recovery }, relay: relay() });
  }

  it("lets Telegram frame the SPA while keeping default-src 'self' and no external scripts", async () => {
    const app = appWithFiles();
    for (const p of ["/", "/?tg=1&tab=redteam", "/stats", "/api/health"]) {
      const res = await request(app).get(p);
      const csp = res.headers["content-security-policy"] as string;
      expect(csp).toBe(SPA_CSP);
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self';");
      expect(csp).toContain("connect-src 'self' https://soroban-testnet.stellar.org https://soroban-rpc.testnet.stellar.gateway.fm https://horizon-testnet.stellar.org https://horizon.stellar.org;");
      expect(csp).toContain("frame-ancestors 'self' https://web.telegram.org https://*.telegram.org");
      expect(csp).not.toMatch(/script-src[^;]*(https?:|'unsafe-inline'|'unsafe-eval')/);
      expect(res.headers["x-frame-options"]).toBeUndefined();
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
    }
  });

  it("keeps /recovery and /api/recovery-html unframeable with default-src 'none'", async () => {
    const app = appWithFiles();
    for (const p of ["/recovery", "/recovery/", "/api/recovery-html"]) {
      const res = await request(app).get(p);
      expect(res.status).toBe(200);
      expect(res.headers["x-frame-options"]).toBe("DENY");
      const csp = res.headers["content-security-policy"] as string;
      expect(csp.startsWith("default-src 'none'; ")).toBe(true);
      expect(csp.endsWith("; frame-ancestors 'none'")).toBe(true);
      expect(csp).toContain(`script-src 'sha256-${b64('console.log("recovery")')}'`);
      expect(csp).toContain(`style-src 'sha256-${b64("body{color:#fff}")}'`);
      expect(csp).toContain("connect-src 'none'");
      expect(csp).not.toContain("telegram");
    }
    const page = await request(app).get("/recovery");
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.text).toBe(RECOVERY);
    expect(page.headers["content-disposition"]).toBeUndefined();
  });

  it("locks /recovery down even when the bundle is missing", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() })).get("/recovery");
    expect(res.status).toBe(404);
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["content-security-policy"]).toBe(recoveryCsp(null));
    expect(recoveryCsp(null)).toContain("script-src 'none'");
  });

  it("pins the real recovery bundle by hash when it is built", () => {
    const real = path.join(ROOT, "recovery/parsec-recovery.html");
    if (!fs.existsSync(real)) return;
    const csp = recoveryCsp(fs.readFileSync(real, "utf8"));
    expect(csp).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]{44}'/);
    expect(csp).toMatch(/style-src 'sha256-[A-Za-z0-9+/=]{44}'/);
  });
});
