import type { Express, Request } from "express";
import { type ServerContext, errText } from "./context.js";
import type { DemoActions } from "./demo-routes.js";
import type { buildStatsPayload } from "./stats.js";
import {
  TELEGRAM_CALLBACKS,
  TELEGRAM_COMMANDS,
  TELEGRAM_MINI_APP_TABS,
  TELEGRAM_SECRET_HEADER,
  TelegramBotClient,
  type TelegramReply,
  type TelegramSender,
  type TelegramUpdate,
  buildTelegramReply,
  callbackAnswerText,
  callbackDataToCommand,
  extractTelegramCallback,
  extractTelegramMessage,
  htmlToPlainText,
  telegramMiniAppUrl,
  telegramSecretMatches,
} from "./telegram.js";

/** The Telegram bot. Its commands only read, and answer from this process's live relay. */
export function registerTelegramRoutes(
  app: Express,
  ctx: ServerContext,
  options: { telegramSender?: TelegramSender | null; actions: DemoActions; buildStats: () => Promise<ReturnType<typeof buildStatsPayload>> }
): void {
  const { config, relay, rateLimit, requestOrigin, recordSession } = ctx;
  const { runSimulateSpend, runVerifyP30Auth } = options.actions;
  const { buildStats } = options;

  const telegramSender: TelegramSender | null =
    options.telegramSender !== undefined
      ? options.telegramSender
      : config.telegramBotToken
        ? new TelegramBotClient(config.telegramBotToken)
        : null;
  const telegramSecret = config.telegramWebhookSecret;

  app.get("/api/telegram/status", (req, res) => {
    const origin = requestOrigin(req);
    res.status(200).json({
      webhookPath: "/api/telegram/webhook",
      replyDelivery: telegramSender ? "telegram-bot-api" : "dry-run (PARSEC_TELEGRAM_BOT_TOKEN not set)",
      botTokenConfigured: Boolean(telegramSender),
      secretHeader: "X-Telegram-Bot-Api-Secret-Token",
      secretRequired: Boolean(telegramSecret),
      parseMode: "HTML",
      miniAppSupported: true,
      callbackQueriesSupported: true,
      menuButtonUrl: telegramMiniAppUrl(origin),
      // Telegram only opens web_app buttons on HTTPS origins; plain http keeps callback buttons only.
      webAppButtons: origin.startsWith("https://"),
      miniAppTabs: TELEGRAM_MINI_APP_TABS,
      callbacks: TELEGRAM_CALLBACKS,
      readOnly: true,
      commands: TELEGRAM_COMMANDS,
    });
  });

  const telegramDeps = (req: Request, chatType: string | null) => ({
    deployment: config.deployment,
    publicOrigin: requestOrigin(req),
    chatType,
    getState: () => relay.getState(),
    simulateSpend: (p: { amountXlm: number }) => runSimulateSpend(p),
    getStats: () => buildStats(),
    verifyP30Auth: () => runVerifyP30Auth(),
  });

  const recordTelegram = (label: string, reply: TelegramReply) =>
    recordSession({
      kind: "telegram_command",
      label,
      function: "telegram",
      contract: "",
      txHash: "",
      ledger: null,
      cpuInstructions: null,
      detail: htmlToPlainText(reply.text).split("\n")[0]!.slice(0, 160),
    });

  /** Delivers one reply card; failures are logged, never thrown, so Telegram does not redeliver. */
  async function deliverTelegram(chatId: number | string, reply: TelegramReply): Promise<{ delivered: boolean; deliveryError?: string }> {
    if (!telegramSender) return { delivered: false };
    try {
      await telegramSender.sendMessage(chatId, reply.text, { parseMode: reply.parseMode, replyMarkup: reply.replyMarkup });
      return { delivered: true };
    } catch (err) {
      const deliveryError = errText(err);
      console.error(`[telegram] a reply was not delivered: ${deliveryError}`);
      return { delivered: false, deliveryError };
    }
  }

  app.post("/api/telegram/webhook", rateLimit, async (req, res) => {
    if (telegramSecret && !telegramSecretMatches(telegramSecret, req.get(TELEGRAM_SECRET_HEADER))) {
      return res.status(401).json({ ok: false, error: "Missing or invalid X-Telegram-Bot-Api-Secret-Token header" });
    }
    const update = req.body as TelegramUpdate | undefined;
    if (!update || typeof update !== "object" || Array.isArray(update)) {
      return res.status(400).json({ ok: false, error: "Expected a Telegram Update JSON object" });
    }

    // Inline keyboard button press: same read-only handlers as the typed commands.
    const callback = extractTelegramCallback(update);
    if (callback) {
      const commandText = callbackDataToCommand(callback.data);
      let callbackAnswered = false;
      let callbackError: string | undefined;
      if (telegramSender) {
        // Best-effort: stops the button spinner right away, before the live RPC work.
        try {
          await telegramSender.answerCallbackQuery(callback.callbackQueryId, callbackAnswerText(commandText));
          callbackAnswered = true;
        } catch (err) {
          callbackError = errText(err);
          console.error(`[telegram] a button press was not answered: ${callbackError}`);
        }
      }
      const base = { ok: true, handled: true, callbackQuery: true, callbackData: callback.data, callbackAnswered, ...(callbackError ? { callbackError } : {}) };
      if (!commandText) return res.status(200).json({ ...base, command: "unknown", delivered: false });
      const reply = await buildTelegramReply(commandText, telegramDeps(req, callback.chatType));
      recordTelegram(`telegram ${callback.data}`, reply);
      if (callback.chatId === null) return res.status(200).json({ ...base, command: reply.command, delivered: false });
      if (!telegramSender) {
        return res.status(200).json({
          ...base,
          command: reply.command,
          delivered: false,
          chatId: callback.chatId,
          reply: reply.text,
          parseMode: reply.parseMode,
          replyMarkup: reply.replyMarkup ?? null,
        });
      }
      return res.status(200).json({ ...base, command: reply.command, ...(await deliverTelegram(callback.chatId, reply)) });
    }

    const msg = extractTelegramMessage(update);
    if (!msg) return res.status(200).json({ ok: true, handled: false });

    const reply = await buildTelegramReply(msg.text, telegramDeps(req, msg.chatType));
    recordTelegram(`telegram ${reply.command ? `/${reply.command}` : "text"}`, reply);

    if (!telegramSender) {
      return res.status(200).json({
        ok: true,
        handled: true,
        command: reply.command,
        delivered: false,
        chatId: msg.chatId,
        reply: reply.text,
        parseMode: reply.parseMode,
        replyMarkup: reply.replyMarkup ?? null,
      });
    }
    // Answer 200 even when delivery fails so Telegram does not redeliver the same update in a loop.
    return res.status(200).json({ ok: true, handled: true, command: reply.command, ...(await deliverTelegram(msg.chatId, reply)) });
  });
}
