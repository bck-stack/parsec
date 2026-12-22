import crypto from "node:crypto";
import type { DeploymentInfo } from "./config.js";
import type { SimulateSpendResult } from "./relay.js";
import type { StatsPayload } from "./stats.js";

/**
 * Optional Telegram bot front end for the Parsec relay.
 *
 * Telegram calls `POST /api/telegram/webhook` with an Update object. When
 * `PARSEC_TELEGRAM_WEBHOOK_SECRET` is set, the request must carry the same value in the
 * `X-Telegram-Bot-Api-Secret-Token` header (the `secret_token` given to `setWebhook`).
 * Replies are sent through the Telegram Bot API `sendMessage` method only when
 * `PARSEC_TELEGRAM_BOT_TOKEN` is set; otherwise the computed reply is returned in the HTTP
 * response so the handler can be tested without a token. Every command is read-only.
 */

export const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";
export const TELEGRAM_API_BASE = "https://api.telegram.org";
/** Telegram rejects messages longer than 4096 UTF-16 code units. */
export const TELEGRAM_MAX_MESSAGE_CHARS = 4096;
export const TELEGRAM_SEND_TIMEOUT_MS = 10_000;
/** Same bounds as `POST /api/demo/simulate-spend`. */
export const TELEGRAM_MAX_CHECK_XLM = 1_000_000;

export const TELEGRAM_COMMANDS = [
  { command: "start", usage: "/start", description: "What Parsec is and how to use this bot" },
  { command: "help", usage: "/help", description: "List the commands" },
  { command: "fleet", usage: "/fleet", description: "Live fleet mode (NORMAL or LOCKDOWN) and vault balances" },
  { command: "check", usage: "/check <amount>", description: "Simulate an agent spend of <amount> XLM against Vault Alpha's live limits" },
  { command: "stats", usage: "/stats", description: "Live counters: ledger, prices, guard runs, blocked spends, TTL, SHA-256" },
  { command: "proofs", usage: "/proofs", description: "The recorded Testnet proof transactions with explorer links" },
] as const;

export type TelegramCommandName = (typeof TELEGRAM_COMMANDS)[number]["command"];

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

/** Parses the `/check` amount: `5`, `2.5`, `0.0000001`, `5 XLM` or `5xlm`. */
export function parseCheckAmount(args: string[]): { ok: true; amountXlm: number } | { ok: false; error: string } {
  const joined = args.join(" ").trim();
  const usage = "Usage: /check <amount>, for example /check 2 or /check 20 (XLM, up to 7 decimals).";
  if (!joined) return { ok: false, error: `Missing amount. ${usage}` };
  const m = /^(\d{1,7}(?:\.\d{1,7})?)\s*(?:xlm)?$/i.exec(joined);
  if (!m) return { ok: false, error: `"${joined.slice(0, 40)}" is not an XLM amount. ${usage}` };
  const amountXlm = Number(m[1]);
  if (!(amountXlm > 0) || amountXlm > TELEGRAM_MAX_CHECK_XLM) {
    return { ok: false, error: `Amount must be greater than 0 and at most ${TELEGRAM_MAX_CHECK_XLM.toLocaleString("en-US")} XLM.` };
  }
  return { ok: true, amountXlm };
}

export interface TelegramMessage {
  message_id?: number;
  chat?: { id?: number | string; type?: string };
  from?: { id?: number; is_bot?: boolean };
  text?: string;
}

export interface TelegramUpdate {
  update_id?: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  channel_post?: TelegramMessage;
}

/** Extracts the chat and text of a message update; null for every other update kind. */
export function extractTelegramMessage(update: TelegramUpdate): { chatId: number | string; text: string; messageId: number | null } | null {
  const msg = update.message ?? update.edited_message ?? update.channel_post;
  const chatId = msg?.chat?.id;
  if (!msg || (typeof chatId !== "number" && typeof chatId !== "string") || typeof msg.text !== "string") return null;
  if (msg.from?.is_bot) return null;
  return { chatId, text: msg.text, messageId: typeof msg.message_id === "number" ? msg.message_id : null };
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

/** Sends one plain-text message; implemented by `TelegramBotClient` or a test double. */
export interface TelegramSender {
  sendMessage(chatId: number | string, text: string): Promise<void>;
}

/** Minimal Telegram Bot API client (`sendMessage` only). The token never appears in errors. */
export class TelegramBotClient implements TelegramSender {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly apiBase: string = TELEGRAM_API_BASE,
    private readonly timeoutMs: number = TELEGRAM_SEND_TIMEOUT_MS
  ) {
    if (!token) throw new Error("Telegram bot token is empty");
  }

  async sendMessage(chatId: number | string, text: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.apiBase}/bot${this.token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: truncateTelegramText(text),
          link_preview_options: { is_disabled: true },
        }),
        signal: controller.signal,
      });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; description?: string } | null;
      if (!res.ok || body?.ok !== true) {
        throw new Error(`Telegram sendMessage failed: HTTP ${res.status}${body?.description ? ` ${body.description}` : ""}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(msg.split(this.token).join("<token>"));
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Live data sources behind the bot commands (wired to the API's own relay in `createApp`). */
export interface TelegramBotDeps {
  deployment: DeploymentInfo;
  /** Origin of this API, used for links (for example `https://parsec.example`). */
  publicOrigin?: string;
  getState(): Promise<Record<string, unknown>>;
  simulateSpend(params: { amountXlm: number }): Promise<SimulateSpendResult>;
  getStats(): Promise<StatsPayload>;
  /** Optional live re-check of the recorded CustomAccount proof for `/proofs`. */
  verifyP30Auth?(): Promise<{ liveRpcVerified: boolean; txStatus: string; ledger: number | null; latestLedger: number | null }>;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const short = (s: string, head = 8, tail = 6) => (s && s.length > head + tail + 3 ? `${s.slice(0, head)}...${s.slice(-tail)}` : s || "-");
const fmtInt = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("en-US") : "-");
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

function helpText(): string {
  return [
    "Parsec commands (all read-only, 0 XLM spent):",
    ...TELEGRAM_COMMANDS.map((c) => `${c.usage}: ${c.description}`),
  ].join("\n");
}

function startText(deps: TelegramBotDeps): string {
  return [
    "Parsec caps what AI agents spend on Stellar.",
    "Each agent vault enforces a hard per-transaction USD cap on-chain, splits deposits 70/20/10 across cold, tax and agent buckets, and the whole fleet can be frozen in 1 ledger.",
    `Network: Stellar ${deps.deployment.network || "testnet"}. Nothing this bot does signs or submits a transaction.`,
    "",
    helpText(),
  ].join("\n");
}

async function fleetText(deps: TelegramBotDeps): Promise<string> {
  const state = await deps.getState();
  const fleet = state.fleet as { lockdownActive?: boolean; pqNonce?: string; fleetSize?: number } | null | undefined;
  const vaults = (state.vaults as Array<{ name?: string; contractId?: string; buckets?: Record<string, string> | null }> | undefined) ?? [];
  const price = state.priceGuard as { priceUsd?: number } | null | undefined;
  const mode = fleet ? (fleet.lockdownActive ? "LOCKDOWN (every vault frozen)" : "NORMAL (agents can spend within limits)") : "unknown (fleet manager unreachable)";
  const lines = [
    `Fleet mode: ${mode}`,
    `Ledger ${fmtInt(state.latestLedger as number | null)} | Protocol ${String(state.protocolVersion ?? "-")}`,
    `Vaults: ${fleet?.fleetSize ?? vaults.length}${fleet?.pqNonce !== undefined ? ` | guardian nonce ${fleet.pqNonce}` : ""}`,
  ];
  for (const v of vaults) {
    const b = v.buckets;
    lines.push(
      b
        ? `${v.name ?? "Vault"} ${short(v.contractId ?? "")}: ${stroopsToXlm(b.total_tracked)} XLM (cold ${stroopsToXlm(b.cold_pq)}, tax ${stroopsToXlm(b.tax_reserve)}, agent ${stroopsToXlm(b.agent_hot)})`
        : `${v.name ?? "Vault"} ${short(v.contractId ?? "")}: balances unavailable`
    );
  }
  if (typeof price?.priceUsd === "number") lines.push(`Reflector XLM/USD $${price.priceUsd.toFixed(4)}`);
  return lines.join("\n");
}

async function checkText(deps: TelegramBotDeps, args: string[]): Promise<string> {
  const parsed = parseCheckAmount(args);
  if (!parsed.ok) return parsed.error;
  const r = await deps.simulateSpend({ amountXlm: parsed.amountXlm });
  const usd = r.usdE7 !== null ? Number(r.usdE7) / 1e7 : r.estimatedUsd;
  const usdText = typeof usd === "number" && Number.isFinite(usd) ? `$${usd.toFixed(4)}` : "unknown USD";
  if (r.allowed) {
    return [
      `ALLOWED: ${parsed.amountXlm} XLM (${usdText}) is within Vault Alpha's $${r.capUsd.toFixed(2)} per-transaction cap.`,
      "Live Soroban simulation of agent_spend, nothing was submitted.",
    ].join("\n");
  }
  return [
    `BLOCKED: ${parsed.amountXlm} XLM (about ${usdText}) was rejected by ${r.errorName} (${r.errorCode}).`,
    `Vault Alpha's per-transaction cap is $${r.capUsd.toFixed(2)}. Live Soroban simulation, nothing was submitted.`,
  ].join("\n");
}

async function statsText(deps: TelegramBotDeps): Promise<string> {
  const s = await deps.getStats();
  const hb = s.heartbeat;
  const xlm = s.prices.XLM;
  const usdc = s.prices.USDC;
  const ttl = s.ttl as { status?: string; minRemainingDays?: number | null };
  const lines = [
    `Live ledger ${fmtInt(s.latestLedger)} | Protocol ${s.protocolVersion ?? "-"} | ${s.network}`,
    `Contracts deployed: ${s.contracts.deployed} | proof txs: ${s.proofs.count}`,
    `Guard runs: ${fmtInt(hb.totalRuns)} (${hb.recordedRuns} recorded + ${hb.sessionRuns} this session), ${hb.totalVerified} verified`,
    `Reflector XLM ${xlm ? `$${xlm.priceUsd.toFixed(4)}` : "-"} | USDC ${usdc ? `$${usdc.priceUsd.toFixed(4)}${usdc.depegHealthy ? "" : " DEPEG ALERT"}` : "-"}`,
    `Blocked spends: ${fmtInt(s.blocked.total)} | MPP cursor seq ${s.mpp.lastSeq ?? "-"}`,
    `TTL: ${ttl.status ?? "unavailable"}${typeof ttl.minRemainingDays === "number" ? ` (min ${ttl.minRemainingDays} days)` : ""}`,
    `Payload SHA-256: ${s.sha256}`,
  ];
  if (deps.publicOrigin) lines.push(`${deps.publicOrigin}/?view=stats`);
  if (s.liveErrors.length) lines.push(`Live errors: ${s.liveErrors.join("; ")}`);
  return lines.join("\n");
}

async function proofsText(deps: TelegramBotDeps): Promise<string> {
  const proofs = Object.values(deps.deployment.proofs ?? {});
  if (proofs.length === 0) return "No proof transactions are recorded in deployments/testnet.json.";
  const lines = [`${proofs.length} recorded Stellar Testnet proof transactions:`];
  proofs.forEach((p, i) => lines.push(`${i + 1}. ${p.label}\n${p.explorerUrl || `tx ${p.txHash}`}`));
  if (deps.verifyP30Auth) {
    try {
      const v = await deps.verifyP30Auth();
      lines.push(
        v.liveRpcVerified
          ? `Live re-check: the CustomAccount __check_auth proof is ${v.txStatus} at ledger ${fmtInt(v.ledger)} and its enforcing-mode simulation still passes (latest ledger ${fmtInt(v.latestLedger)}).`
          : `Live re-check: the CustomAccount proof did not fully verify (tx ${v.txStatus}).`
      );
    } catch (err) {
      lines.push(`Live re-check unavailable: ${errText(err)}`);
    }
  }
  return lines.join("\n");
}

export interface TelegramReply {
  /** Recognized command name, `unknown` for an unknown command, or null for plain text. */
  command: TelegramCommandName | "unknown" | null;
  text: string;
}

/** Computes the reply to one message text. Live failures become a readable reply, not an exception. */
export async function buildTelegramReply(text: string, deps: TelegramBotDeps): Promise<TelegramReply> {
  const cmd = parseTelegramCommand(text);
  if (!cmd) return { command: null, text: "Send /help to see what this bot can do." };
  try {
    switch (cmd.name) {
      case "start":
        return { command: "start", text: startText(deps) };
      case "help":
        return { command: "help", text: helpText() };
      case "fleet":
        return { command: "fleet", text: await fleetText(deps) };
      case "check":
        return { command: "check", text: await checkText(deps, cmd.args) };
      case "stats":
        return { command: "stats", text: await statsText(deps) };
      case "proofs":
        return { command: "proofs", text: await proofsText(deps) };
      default:
        return { command: "unknown", text: `Unknown command /${cmd.name}. Send /help for the list.` };
    }
  } catch (err) {
    const name = cmd.name as TelegramCommandName;
    return { command: name, text: `Live Stellar Testnet request failed for /${name}: ${errText(err)}. Please try again shortly.` };
  }
}
