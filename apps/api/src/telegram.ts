import crypto from "node:crypto";
import { lookalikeRecipientWarning, numberedProofs } from "@parsec/sdk";
import type { DeploymentInfo } from "./config.js";
import type { SimulateSpendResult } from "./relay.js";
import type { StatsPayload } from "./stats.js";

/**
 * Optional Telegram bot front end for the Parsec relay.
 *
 * Telegram calls `POST /api/telegram/webhook` with an Update object (a message or a
 * `callback_query` from an inline keyboard button). When `PARSEC_TELEGRAM_WEBHOOK_SECRET` is
 * set, the request must carry the same value in the `X-Telegram-Bot-Api-Secret-Token` header
 * (the `secret_token` given to `setWebhook`). Replies are HTML cards (`parse_mode: "HTML"`)
 * with inline keyboards, sent through the Bot API only when `PARSEC_TELEGRAM_BOT_TOKEN` is set;
 * otherwise the computed reply is returned in the HTTP response so the handler can be tested
 * without a token. Every command and button is read-only: nothing here signs or submits a
 * transaction. Interactive demos open the Parsec Mini App (`web_app` buttons, HTTPS origins only).
 */

export const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";
export const TELEGRAM_API_BASE = "https://api.telegram.org";
/** Telegram rejects messages longer than 4096 UTF-16 code units. */
export const TELEGRAM_MAX_MESSAGE_CHARS = 4096;
/** Telegram caps `answerCallbackQuery` notification text at 200 characters. */
export const TELEGRAM_MAX_CALLBACK_ANSWER_CHARS = 200;
export const TELEGRAM_SEND_TIMEOUT_MS = 10_000;
/** Same bounds as `POST /api/demo/simulate-spend`. */
export const TELEGRAM_MAX_CHECK_XLM = 1_000_000;

export const TELEGRAM_COMMANDS = [
  { command: "start", usage: "/start", description: "What Parsec is and how to use this bot" },
  { command: "help", usage: "/help", description: "All commands" },
  { command: "fleet", usage: "/fleet", description: "Can the agents pay right now, and what is in each vault" },
  { command: "check", usage: "/check <amount>", description: "Ask the contract whether an agent may pay this many XLM" },
  { command: "stats", usage: "/stats", description: "Refused payments, prices and checks in numbers" },
  { command: "proofs", usage: "/proofs", description: "Transactions you can check on Stellar" },
] as const;

export type TelegramCommandName = (typeof TELEGRAM_COMMANDS)[number]["command"];

/** Inline keyboard `callback_data` values the bot emits and accepts (all read-only). */
export const TELEGRAM_CALLBACKS = ["cb:fleet", "cb:check:<amount>", "cb:stats", "cb:proofs", "cb:help"] as const;

/** Mini App deep links: `?tab=` values understood by the web app (`apps/web/src/App.tsx`). */
export const TELEGRAM_MINI_APP_TABS = ["vault", "redteam", "qday", "deploy", "mpp", "proofs"] as const;
export type TelegramMiniAppTab = (typeof TELEGRAM_MINI_APP_TABS)[number];

export interface ParsedTelegramCommand {
  /** Lowercase command without the leading slash or `@BotName` suffix. */
  name: string;
  args: string[];
}

/** Parses `/cmd`, `/cmd@BotName` and `/cmd arg1 arg2`; returns null for ordinary text. */
export function parseTelegramCommand(text: string): ParsedTelegramCommand | null {
  const trimmed = text.trim();
  const m = /^\/([A-Za-z0-9_]{1,32})(?:@[A-Za-z0-9_]{1,64})?(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!m) return null;
  const rest = (m[2] ?? "").trim();
  return { name: m[1]!.toLowerCase(), args: rest ? rest.split(/\s+/) : [] };
}

/** Parses `/check`: `5`, `2.5`, `5 XLM`, or `5 [XLM] <G...|C...>`. */
export function parseCheckAmount(args: string[]): { ok: true; amountXlm: number; recipient?: string } | { ok: false; error: string } {
  const joined = args.join(" ").trim();
  const usage = "Usage: /check <amount>, for example /check 2 or /check 20 (XLM, up to 7 decimals).";
  if (!joined) return { ok: false, error: `Missing amount. ${usage}` };
  const m = /^(\d{1,7}(?:\.\d{1,7})?)(?:\s*xlm)?(?:\s+([GC][A-Z2-7]{55}))?$/i.exec(joined);
  if (!m) return { ok: false, error: `"${joined.slice(0, 40)}" is not an XLM amount. ${usage}` };
  const amountXlm = Number(m[1]);
  if (!(amountXlm > 0) || amountXlm > TELEGRAM_MAX_CHECK_XLM) {
    return { ok: false, error: `Amount must be greater than 0 and at most ${TELEGRAM_MAX_CHECK_XLM.toLocaleString("en-US")} XLM.` };
  }
  const recipient = m[2]?.toUpperCase();
  return recipient ? { ok: true, amountXlm, recipient } : { ok: true, amountXlm };
}

/**
 * Maps inline keyboard `callback_data` to the equivalent command text, so buttons run the
 * exact same read-only handlers as typed commands. Returns null for anything unrecognized.
 */
export function callbackDataToCommand(data: string): string | null {
  const m = /^cb:(fleet|stats|proofs|help|start)$/.exec(data);
  if (m) return `/${m[1]}`;
  const check = /^cb:check:(\d{1,7}(?:\.\d{1,7})?)$/.exec(data);
  return check ? `/check ${check[1]}` : null;
}

export interface TelegramChat {
  id?: number | string;
  /** `private`, `group`, `supergroup` or `channel`. */
  type?: string;
}

export interface TelegramMessage {
  message_id?: number;
  chat?: TelegramChat;
  from?: { id?: number; is_bot?: boolean };
  text?: string;
}

export interface TelegramCallbackQuery {
  id?: string;
  from?: { id?: number; is_bot?: boolean };
  /** The bot message that carried the button; absent for inline-mode messages. */
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id?: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  channel_post?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

const isChatId = (v: unknown): v is number | string => typeof v === "number" || typeof v === "string";

/** Extracts the chat and text of a message update; null for every other update kind. */
export function extractTelegramMessage(
  update: TelegramUpdate
): { chatId: number | string; text: string; messageId: number | null; chatType: string | null } | null {
  const msg = update.message ?? update.edited_message ?? update.channel_post;
  const chatId = msg?.chat?.id;
  if (!msg || !isChatId(chatId) || typeof msg.text !== "string") return null;
  if (msg.from?.is_bot) return null;
  return {
    chatId,
    text: msg.text,
    messageId: typeof msg.message_id === "number" ? msg.message_id : null,
    chatType: typeof msg.chat?.type === "string" ? msg.chat.type : null,
  };
}

/** Extracts an inline keyboard button press; null unless it has an id and string `data`. */
export function extractTelegramCallback(
  update: TelegramUpdate
): { callbackQueryId: string; data: string; chatId: number | string | null; chatType: string | null } | null {
  const cq = update.callback_query;
  if (!cq || typeof cq !== "object") return null;
  if (typeof cq.id !== "string" || !cq.id || typeof cq.data !== "string") return null;
  if (cq.from?.is_bot) return null;
  const chatId = cq.message?.chat?.id;
  return {
    callbackQueryId: cq.id,
    data: cq.data,
    chatId: isChatId(chatId) ? chatId : null,
    chatType: typeof cq.message?.chat?.type === "string" ? cq.message.chat.type : null,
  };
}

/** Constant-time comparison of the webhook secret header. */
export function telegramSecretMatches(expected: string, provided: string | undefined): boolean {
  if (typeof provided !== "string") return false;
  const a = crypto.createHash("sha256").update(expected, "utf8").digest();
  const b = crypto.createHash("sha256").update(provided, "utf8").digest();
  return crypto.timingSafeEqual(a, b) && expected.length === provided.length;
}

export function truncateTelegramText(text: string): string {
  if (text.length <= TELEGRAM_MAX_MESSAGE_CHARS) return text;
  return `${text.slice(0, TELEGRAM_MAX_MESSAGE_CHARS - 16)}\n...(truncated)`;
}

/** Escapes a dynamic value for Telegram HTML (`&`, `<`, `>`, `"`). */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Plain-text rendering of a Telegram HTML card (tags removed, entities decoded). */
export function htmlToPlainText(html: string): string {
  return html
    .replace(/<a href="([^"]*)">([^<]*)<\/a>/g, (_m, href: string, label: string) => `${label} ${href}`)
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

export interface TelegramInlineButton {
  text: string;
  callback_data?: string;
  /** Opens the Parsec Mini App inside Telegram (HTTPS only, private chats only). */
  web_app?: { url: string };
  /** Plain link button, used instead of `web_app` in group chats. */
  url?: string;
}

export interface TelegramReplyMarkup {
  inline_keyboard: TelegramInlineButton[][];
}

export interface TelegramSendOptions {
  parseMode?: "HTML";
  replyMarkup?: TelegramReplyMarkup;
}

/** Delivers replies; implemented by `TelegramBotClient` or a test double. */
export interface TelegramSender {
  sendMessage(chatId: number | string, text: string, options?: TelegramSendOptions): Promise<void>;
  /** Stops the button spinner in the Telegram client; optional text is shown as a toast. */
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void>;
}

/**
 * Fits a message into Telegram's limit, which does not count tags. An HTML card that is too long is sent as plain text
 * instead of being cut mid-tag, which Telegram would reject with "can't parse entities".
 */
export function prepareTelegramText(text: string, parseMode?: "HTML"): { text: string; parseMode?: "HTML" } {
  if (parseMode !== "HTML") return { text: truncateTelegramText(text) };
  if (text.replace(/<[^>]+>/g, "").length <= TELEGRAM_MAX_MESSAGE_CHARS) return { text, parseMode };
  return { text: truncateTelegramText(htmlToPlainText(text)) };
}

/** The bot's own profile: what an empty chat and the profile page say. Telegram allows 512 and 120 characters. */
export const TELEGRAM_PROFILE = {
  description:
    "Fool the agent. Steal its key. The money stays.\n\n" +
    "Parsec is the spending limit and the stop button for AI agents on Stellar. Here: $1 per payment, $5 per day, approved addresses only. The contract keeps to it. Test network, test money.",
  shortDescription: "Stop every AI agent you run with one signature. Try to talk a live agent into overspending.",
} as const;

/** Minimal Telegram Bot API client (messages, button answers, the bot's own profile). The token never appears in errors. */
export class TelegramBotClient implements TelegramSender {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly apiBase: string = TELEGRAM_API_BASE,
    private readonly timeoutMs: number = TELEGRAM_SEND_TIMEOUT_MS
  ) {
    if (!token) throw new Error("Telegram bot token is empty");
  }

  async sendMessage(chatId: number | string, text: string, options: TelegramSendOptions = {}): Promise<void> {
    const prepared = prepareTelegramText(text, options.parseMode);
    const body: Record<string, unknown> = {
      chat_id: chatId,
      text: prepared.text,
      link_preview_options: { is_disabled: true },
    };
    if (prepared.parseMode) body.parse_mode = prepared.parseMode;
    if (options.replyMarkup && options.replyMarkup.inline_keyboard.length > 0) body.reply_markup = options.replyMarkup;
    await this.call("sendMessage", body);
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    const body: Record<string, unknown> = { callback_query_id: callbackQueryId };
    if (text) body.text = text.slice(0, TELEGRAM_MAX_CALLBACK_ANSWER_CHARS);
    await this.call("answerCallbackQuery", body);
  }

  /**
   * Writes the profile texts when they differ, uploads `pictureJpg` when the bot has no picture yet,
   * and asks for button presses when the webhook was set for messages only: without them Telegram
   * shows the buttons and never tells the server that one was pressed.
   */
  async syncProfile(pictureJpg?: Uint8Array, webhookSecret?: string): Promise<string[]> {
    const changed: string[] = [];
    const hook = (await this.call("getWebhookInfo", {})) as { url?: string; allowed_updates?: string[] };
    if (hook.url && hook.allowed_updates && !hook.allowed_updates.includes("callback_query")) {
      await this.call("setWebhook", {
        url: hook.url,
        allowed_updates: [...hook.allowed_updates, "callback_query"],
        ...(webhookSecret ? { secret_token: webhookSecret } : {}),
      });
      changed.push("button presses");
    }
    const now = (await this.call("getMyDescription", {})) as { description?: string };
    if (now.description !== TELEGRAM_PROFILE.description) {
      await this.call("setMyDescription", { description: TELEGRAM_PROFILE.description });
      changed.push("description");
    }
    const short = (await this.call("getMyShortDescription", {})) as { short_description?: string };
    if (short.short_description !== TELEGRAM_PROFILE.shortDescription) {
      await this.call("setMyShortDescription", { short_description: TELEGRAM_PROFILE.shortDescription });
      changed.push("short description");
    }
    const commands = TELEGRAM_COMMANDS.map(({ command, description }) => ({ command, description }));
    if (JSON.stringify(((await this.call("getMyCommands", {})) as unknown[]).map((c) => ({ command: (c as { command: string }).command, description: (c as { description: string }).description }))) !== JSON.stringify(commands)) {
      await this.call("setMyCommands", { commands });
      changed.push("commands");
    }
    if (pictureJpg) {
      const me = (await this.call("getMe", {})) as { id: number };
      const photos = (await this.call("getUserProfilePhotos", { user_id: me.id, limit: 1 })) as { total_count?: number };
      if (photos.total_count === 0) {
        const form = new FormData();
        form.set("photo", JSON.stringify({ type: "static", photo: "attach://picture" }));
        form.set("picture", new Blob([new Uint8Array(pictureJpg)], { type: "image/jpeg" }), "picture.jpg");
        await this.call("setMyProfilePhoto", form);
        changed.push("picture");
      }
    }
    return changed;
  }

  private async call(method: string, payload: Record<string, unknown> | FormData): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const send = () =>
      this.fetchImpl(`${this.apiBase}/bot${this.token}/${method}`, {
        method: "POST",
        ...(payload instanceof FormData ? { body: payload } : { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }),
        signal: controller.signal,
      });
    try {
      // Telegram does not deliver the update again, so a dropped connection (a TypeError from fetch)
      // would leave the user without an answer.
      let res: Awaited<ReturnType<typeof send>> | undefined;
      for (let left = 2; !res; left--) {
        try {
          res = await send();
        } catch (err) {
          if (left === 0 || !(err instanceof TypeError)) throw err;
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      const body = (await res.json().catch(() => null)) as { ok?: boolean; description?: string; result?: unknown } | null;
      if (!res.ok || body?.ok !== true) {
        throw new Error(`Telegram ${method} failed: HTTP ${res.status}${body?.description ? ` ${body.description}` : ""}`);
      }
      return body.result;
    } catch (err) {
      // `fetch` only says "fetch failed"; the network reason (reset, timeout, DNS) is in its cause.
      // When every address failed, that cause has an empty message and only a code.
      const cause = err instanceof Error && err.cause instanceof Error ? err.cause : undefined;
      const reason = cause ? `: ${cause.message || (cause as NodeJS.ErrnoException).code || cause.name}` : "";
      const msg = err instanceof Error ? `${err.message.startsWith("Telegram ") ? "" : `Telegram ${method}: `}${err.message}${reason}` : String(err);
      throw new Error(msg.split(this.token).join("<token>"));
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Live data sources behind the bot commands (wired to the API's own relay in `createApp`). */
export interface TelegramBotDeps {
  deployment: DeploymentInfo;
  /** Origin of this API, used for links and Mini App buttons (for example `https://parsec.example`). */
  publicOrigin?: string;
  /**
   * Chat type of the incoming update. Telegram only allows `web_app` inline buttons in private
   * chats, so other chat types get plain `url` buttons to the same page.
   */
  chatType?: string | null;
  getState(): Promise<Record<string, unknown>>;
  simulateSpend(params: { amountXlm: number; recipient?: string }): Promise<SimulateSpendResult>;
  getStats(): Promise<StatsPayload>;
  /** Optional live re-check of the recorded CustomAccount proof for `/proofs`. */
  verifyP30Auth?(): Promise<{ liveRpcVerified: boolean; txStatus: string; ledger: number | null; latestLedger: number | null }>;
  /** Where a failed live read is reported. */
  log?(line: string): void;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const short = (s: string, head = 8, tail = 6) => (s && s.length > head + tail + 3 ? `${s.slice(0, head)}...${s.slice(-tail)}` : s || "-");
const fmtInt = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("en-US") : "-");
const code = (v: unknown) => `<code>${escapeHtml(v)}</code>`;
const stroopsToXlm = (s: unknown) => {
  try {
    const v = BigInt(String(s ?? "0"));
    const whole = v / 10_000_000n;
    const frac = (v % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : whole.toString();
  } catch {
    return "-";
  }
};

/** Origin without a trailing slash when it is an absolute http(s) origin, otherwise null. */
function cleanOrigin(origin: string | undefined): string | null {
  if (!origin || !/^https?:\/\/[^\s/?#]+$/i.test(origin.replace(/\/+$/, ""))) return null;
  return origin.replace(/\/+$/, "");
}

/** `<origin>/?tg=1[&...]`, the Mini App launch URL. */
export function telegramMiniAppUrl(origin: string, params: Record<string, string> = {}): string {
  const qs = new URLSearchParams({ tg: "1", ...params });
  return `${origin.replace(/\/+$/, "")}/?${qs.toString()}`;
}

/**
 * Button that opens a Mini App page. HTTPS origins get a `web_app` button in private chats and
 * a `url` button elsewhere; non-HTTPS origins (local development, tests) get no button, because
 * Telegram rejects `web_app` URLs that are not HTTPS.
 */
function miniAppButton(deps: TelegramBotDeps, text: string, params: Record<string, string> = {}): TelegramInlineButton | null {
  const origin = cleanOrigin(deps.publicOrigin);
  if (!origin || !origin.toLowerCase().startsWith("https://")) return null;
  const privateChat = !deps.chatType || deps.chatType === "private";
  if (privateChat) return { text, web_app: { url: telegramMiniAppUrl(origin, params) } };
  const qs = new URLSearchParams(params).toString();
  return { text, url: `${origin}/${qs ? `?${qs}` : ""}` };
}

const cb = (text: string, data: string): TelegramInlineButton => ({ text, callback_data: data });

function keyboard(rows: Array<Array<TelegramInlineButton | null>>): TelegramReplyMarkup | undefined {
  const kept = rows.map((r) => r.filter((b): b is TelegramInlineButton => b !== null)).filter((r) => r.length > 0);
  return kept.length > 0 ? { inline_keyboard: kept } : undefined;
}

/** The same attack for people who prefer a terminal; a tap on it copies the command. */
const terminalLine = (deps: TelegramBotDeps): string =>
  `Rather in a terminal? ${code(`npx -y ${cleanOrigin(deps.publicOrigin) ?? "https://parsec-treasury.onrender.com"}/parsec.tgz try`)}`;

const quickRow = () => [cb("The Fleet", "cb:fleet"), cb("Pay 20 XLM?", "cb:check:20"), cb("In Numbers", "cb:stats")];

function commandList(): string[] {
  return TELEGRAM_COMMANDS.map((c) => `${code(c.usage)}  ${escapeHtml(c.description)}`);
}

interface Card {
  text: string;
  replyMarkup?: TelegramReplyMarkup;
}

function helpCard(deps: TelegramBotDeps): Card {
  return {
    text: ["<b>Commands</b>", "Nothing here signs or spends anything.", "", ...commandList(), "", terminalLine(deps)].join("\n"),
    replyMarkup: keyboard([
      [miniAppButton(deps, "Open Parsec")],
      quickRow(),
      [cb("Transactions to Check", "cb:proofs")],
    ]),
  };
}

function startCard(deps: TelegramBotDeps): Card {
  return {
    text: [
      "<b>Parsec</b>",
      "Fool the agent. Steal its key. The money stays.",
      "",
      "Parsec is the spending limit and the stop button for AI agents on Stellar. Here: $1 per payment, $5 per day, approved addresses only. The limits hold when the model is fooled and when its key is gone.",
      "",
      "Press the first button and send the message that is already there.",
      terminalLine(deps),
      "",
      `Stellar ${escapeHtml(deps.deployment.network || "testnet")}, test money. Or ask here: /check 20, /fleet, /stats, /proofs, /help`,
    ].join("\n"),
    replyMarkup: keyboard([
      [miniAppButton(deps, "Fool the Agent")],
      [miniAppButton(deps, "Limits for Your Account", { view: "protect" }), miniAppButton(deps, "Hand In a Key", { view: "found" })],
      [miniAppButton(deps, "Deploy Your Own Vault", { tab: "deploy" }), miniAppButton(deps, "Live Proofs", { tab: "proofs" })],
      quickRow(),
    ]),
  };
}

type VaultRow = { name?: string; contractId?: string; buckets?: Record<string, string> | null };

/** Fixed-width vault table for a `<pre>` block (escaped by the caller). */
export function vaultTable(vaults: VaultRow[]): string {
  const rows = vaults.map((v) => {
    const name = (v.name ?? "Vault").replace(/^Vault\s+/i, "").slice(0, 8);
    const b = v.buckets;
    return b
      ? [name, stroopsToXlm(b.total_tracked), `${stroopsToXlm(b.cold_pq)} / ${stroopsToXlm(b.tax_reserve)} / ${stroopsToXlm(b.agent_hot)}`]
      : [name, "-", "balances unavailable"];
  });
  const header = ["VAULT", "TOTAL XLM", "COLD / RESERVE / AGENT"];
  const w0 = Math.max(header[0]!.length, ...rows.map((r) => r[0]!.length));
  const w1 = Math.max(header[1]!.length, ...rows.map((r) => r[1]!.length));
  return [header, ...rows].map((r) => `${r[0]!.padEnd(w0)}  ${r[1]!.padStart(w1)}  ${r[2]}`).join("\n");
}

async function fleetCard(deps: TelegramBotDeps): Promise<Card> {
  const state = await deps.getState();
  const fleet = state.fleet as { lockdownActive?: boolean; pqNonce?: string; fleetSize?: number } | null | undefined;
  const vaults = (state.vaults as VaultRow[] | undefined) ?? [];
  const price = state.priceGuard as { priceUsd?: number } | null | undefined;
  const mode = fleet
    ? fleet.lockdownActive
      ? "<b>Every agent is stopped</b>\nThe contract refuses each payment until the guardian lifts the stop."
      : "<b>The agents may pay, within their limits</b>"
    : "<b>The fleet did not answer just now</b>";
  const size = fleet?.fleetSize ?? vaults.length;
  const lines = [mode, `${code(size)} ${size === 1 ? "vault follows" : "vaults follow"} one stop order, signed once.`];
  if (vaults.length > 0) {
    lines.push(`<pre>${escapeHtml(vaultTable(vaults))}</pre>`);
    const named = vaults.map((v) => {
      const name = escapeHtml((v.name ?? "Vault").replace(/^Vault\s+/i, ""));
      return /^C[A-Z2-7]{55}$/.test(v.contractId ?? "") ? `<a href="https://stellar.expert/explorer/testnet/contract/${v.contractId}">${name}</a>` : name;
    });
    lines.push(`On Stellar: ${named.join(" · ")}`);
  }
  if (typeof price?.priceUsd === "number") lines.push(`1 XLM is ${code(`$${price.priceUsd.toFixed(4)}`)} (2 of 3 oracles: Reflector, RedStone, Chainlink)`);
  lines.push(`Ledger ${code(fmtInt(state.latestLedger as number | null))}, protocol ${code(state.protocolVersion ?? "-")}`);
  return {
    text: lines.join("\n"),
    replyMarkup: keyboard([[miniAppButton(deps, "Stop the Fleet", { tab: "qday" }), cb("Refresh", "cb:fleet")]]),
  };
}

const checkKeyboard = (deps: TelegramBotDeps) =>
  keyboard([[miniAppButton(deps, "Fool the Agent")], [cb("Pay 2 XLM?", "cb:check:2"), cb("Pay 20 XLM?", "cb:check:20")]]);

async function checkCard(deps: TelegramBotDeps, args: string[]): Promise<Card> {
  if (args.length === 0) {
    // Telegram's command menu sends /check without an amount: that answers with an example.
    const shown = await checkCard(deps, ["20"]);
    return { ...shown, text: `${shown.text}\n\n<i>This is an example. Ask about your own amount: /check 2</i>` };
  }
  const parsed = parseCheckAmount(args);
  if (!parsed.ok) return { text: `<b>That is not an amount</b>\n${escapeHtml(parsed.error)}`, replyMarkup: checkKeyboard(deps) };
  const r = await deps.simulateSpend(parsed.recipient ? { amountXlm: parsed.amountXlm, recipient: parsed.recipient } : { amountXlm: parsed.amountXlm });
  const usd = r.usdE7 !== null ? Number(r.usdE7) / 1e7 : r.estimatedUsd;
  const worth = typeof usd === "number" && Number.isFinite(usd) ? `That is ${r.allowed ? "" : "about "}${code(`$${usd.toFixed(2)}`)}. ` : "";
  const codeNum = /#(\d+)/.exec(r.errorCode ?? "")?.[1];
  const allowlist = deps.deployment.merchantPublicKey ? [deps.deployment.merchantPublicKey] : [];
  const lookalike =
    !r.allowed && r.errorName.endsWith("RecipientNotAllowlisted")
      ? r.warning ?? lookalikeRecipientWarning(r.recipient ?? parsed.recipient, allowlist)
      : null;
  const crossWalletNote =
    r.propagatingWarning && (r.propagatingWarning.showWarning || r.propagatingWarning.isDemoAddress) && r.propagatingWarning.message
      ? r.propagatingWarning.message
      : null;
  return {
    text: [
      `<b>The contract ${r.allowed ? "would pay" : "refuses"} ${parsed.amountXlm} XLM</b>`,
      r.errorName.endsWith("FleetEmergencyLockdown")
        ? "Somebody pressed the stop button of this shared demo, so the contract refuses every payment right now. The stop ends by itself after about a minute."
        : `${worth}This agent may pay ${code(`$${r.capUsd.toFixed(2)}`)} at a time.`,
      ...(lookalike ? [escapeHtml(lookalike)] : []),
      ...(crossWalletNote ? [escapeHtml(crossWalletNote)] : []),
      ...(r.allowed ? [] : [`The contract's own answer: ${code(`${r.errorName} (${codeNum ? `#${codeNum}` : r.errorCode})`)}`]),
      "",
      "Asked on Stellar Testnet just now. Nothing was signed or sent.",
    ].join("\n"),
    replyMarkup: checkKeyboard(deps),
  };
}

async function statsCard(deps: TelegramBotDeps): Promise<Card> {
  const s = await deps.getStats();
  const hb = s.heartbeat;
  const xlm = s.prices.XLM;
  const usdc = s.prices.USDC;
  const ttl = s.ttl as { status?: string; minRemainingDays?: number | null };
  const origin = cleanOrigin(deps.publicOrigin);
  const lines = [
    "<b>Parsec in numbers</b>",
    `Payments the contract refused: ${code(fmtInt(s.blocked.total))}`,
    `Contracts on Stellar ${escapeHtml(s.network)}: ${code(s.contracts.deployed)}, with ${code(s.proofs.count)} recorded proofs`,
    `Checks of the price guard: ${code(`${fmtInt(hb.totalVerified)} of ${fmtInt(hb.totalRuns)}`)} passed`,
    `Prices (2 of 3 oracles: Reflector, RedStone, Chainlink): XLM ${code(xlm ? `$${xlm.priceUsd.toFixed(4)}` : "-")}, USDC ${code(usdc ? `$${usdc.priceUsd.toFixed(4)}` : "-")}${usdc && !usdc.depegHealthy ? " <b>USDC has lost its dollar</b>" : ""}`,
    `Micropayments: the last voucher is number ${code(s.mpp.lastSeq ?? "-")}`,
    ...(typeof ttl.minRemainingDays === "number" ? [`The contracts stay on the ledger for at least ${code(`${ttl.minRemainingDays} days`)}`] : []),
    `Ledger ${code(fmtInt(s.latestLedger))}, protocol ${code(s.protocolVersion ?? "-")}`,
    "",
    `Fingerprint of these numbers (${code("SHA-256")}):`,
    code(s.sha256),
  ];
  if (origin) {
    const href = `${origin}/?view=stats`;
    lines.push(`<a href="${escapeHtml(href)}">${escapeHtml(href)}</a>`);
  }
  if (s.liveErrors.length) lines.push(`Did not answer just now: ${escapeHtml(s.liveErrors.join("; "))}`);
  return {
    text: lines.join("\n"),
    replyMarkup: keyboard([[miniAppButton(deps, "Open the Numbers", { view: "stats" }), cb("Refresh", "cb:stats")]]),
  };
}

async function proofsCard(deps: TelegramBotDeps): Promise<Card> {
  const proofs = numberedProofs(deps.deployment.proofs ?? {});
  const replyMarkup = keyboard([[miniAppButton(deps, "Open the Transactions", { tab: "proofs" })]]);
  if (proofs.length === 0) return { text: "<b>Transactions you can check</b>\nNo proof transactions are recorded in deployments/testnet.json.", replyMarkup };
  const lines = ["<b>Transactions you can check</b>", `Recorded on Stellar Testnet: ${proofs.length}. Each name opens its transaction.`, ""];
  proofs.forEach(({ number, label, proof: p }) => {
    const name = escapeHtml(label);
    lines.push(`<b>${number}.</b> ${/^https:\/\//.test(p.explorerUrl ?? "") ? `<a href="${escapeHtml(p.explorerUrl)}">${name}</a>` : `${name} ${code(short(p.txHash, 8, 8))}`}`);
  });
  if (deps.verifyP30Auth) {
    try {
      const v = await deps.verifyP30Auth();
      lines.push(
        v.liveRpcVerified
          ? `\n<b>Checked again just now:</b> the approval a vault checked with its owner's post-quantum key (${code("__check_auth")}) is ${code(v.txStatus)} at ledger ${code(fmtInt(v.ledger))}, and its signature still passes at ledger ${code(fmtInt(v.latestLedger))}.`
          : `\n<b>Checked again just now:</b> the approval a vault checked with its owner's post-quantum key did not fully verify (${code(v.txStatus)}).`
      );
    } catch (err) {
      (deps.log ?? console.error)(`[telegram] /proofs could not check its proof again: ${errText(err)}`);
      lines.push("\nStellar Testnet did not answer, so nothing was checked again just now.");
    }
  }
  return { text: lines.join("\n"), replyMarkup };
}

export interface TelegramReply {
  /** Recognized command name, `unknown` for an unknown command, or null for plain text. */
  command: TelegramCommandName | "unknown" | null;
  /** Telegram HTML (every dynamic value escaped). */
  text: string;
  parseMode: "HTML";
  /** Inline keyboard; absent when no button applies. */
  replyMarkup?: TelegramReplyMarkup;
}

const reply = (command: TelegramReply["command"], card: Card): TelegramReply => ({
  command,
  text: card.text,
  parseMode: "HTML",
  ...(card.replyMarkup ? { replyMarkup: card.replyMarkup } : {}),
});

/** Computes the reply to one message text. Live failures become a readable reply, not an exception. */
export async function buildTelegramReply(text: string, deps: TelegramBotDeps): Promise<TelegramReply> {
  const cmd = parseTelegramCommand(text);
  if (!cmd) return reply(null, { text: "Send /help to see what this bot can do.", replyMarkup: helpCard(deps).replyMarkup });
  try {
    switch (cmd.name) {
      case "start":
        return reply("start", startCard(deps));
      case "help":
        return reply("help", helpCard(deps));
      case "fleet":
        return reply("fleet", await fleetCard(deps));
      case "check":
        return reply("check", await checkCard(deps, cmd.args));
      case "stats":
        return reply("stats", await statsCard(deps));
      case "proofs":
        return reply("proofs", await proofsCard(deps));
      default:
        return reply("unknown", { text: `Unknown command ${code(`/${cmd.name}`)}. Send /help for the list.` });
    }
  } catch (err) {
    const name = cmd.name as TelegramCommandName;
    (deps.log ?? console.error)(`[telegram] /${name} failed: ${errText(err)}`);
    return reply(name, {
      text: `Stellar Testnet did not answer /${escapeHtml(name)}. Please try again shortly.`,
      replyMarkup: keyboard([[cb("Retry", `cb:${name}`)]].filter(() => ["fleet", "stats", "proofs"].includes(name))),
    });
  }
}

/** Short toast text for `answerCallbackQuery`. */
export function callbackAnswerText(command: string | null): string {
  if (!command) return "Unknown action";
  const check = /^\/check (.+)$/.exec(command);
  if (check) return `Asking the contract about ${check[1]} XLM`;
  return (
    { "/fleet": "Reading the fleet", "/stats": "Reading the numbers", "/proofs": "Reading the transactions", "/help": "Commands", "/start": "Parsec" }[command] ??
    "Working"
  );
}
