import fs from "node:fs";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import path from "node:path";
import { DEMO_AUTO_RESTORE_MS, createApp } from "./app.js";
import { loadApiConfig } from "./config.js";
import { reportProcessErrors, reporterFromEnv } from "./monitoring.js";
import { LiveStellarRelay } from "./relay.js";
import { TelegramBotClient } from "./telegram.js";

// Node gives each address of a host 250 ms to connect. A distant host that needs longer fails with
// a bare "fetch failed" when the container has no IPv6 route to fall back on.
setDefaultAutoSelectFamilyAttemptTimeout(2_500);

const config = loadApiConfig();
const reporter = reporterFromEnv(process.env, config);
if (reporter) reportProcessErrors(reporter);
const relay = new LiveStellarRelay(config);
// Warm the GET /api/state cache in the background so the first page load is served from memory.
// A lockdown signed with the server-held fleet guardian key is restored automatically after 60 s, and
// a demo re-lock waits PARSEC_DEMO_LOCKDOWN_COOLDOWN_MS (default 30 s) after every restore.
const app = createApp({ config, relay, warmStateCache: true, autoRestoreLockdownMs: DEMO_AUTO_RESTORE_MS, resumeAutoRestore: true, reporter, logRequests: true });

const server = app.listen(config.port, (error) => {
  // Express 5 calls this function also when the port could not be opened.
  if (error) {
    const taken = (error as NodeJS.ErrnoException).code === "EADDRINUSE";
    console.error(taken ? `Parsec API did not start: port ${config.port} is in use by another program. Set PORT to a free one.` : `Parsec API did not start: ${error.message}`);
    void (reporter?.flush() ?? Promise.resolve()).finally(() => process.exit(1));
    return;
  }
  console.log(`Parsec API listening on port ${config.port}`);
  console.log(
    config.webDistDir
      ? "Serving Mission Control UI from apps/web/dist (single-process mode)"
      : "Web UI not built; run `pnpm build` to serve it from this process"
  );
  if (config.telegramBotToken) {
    const picture = config.webDistDir ? path.join(config.webDistDir, "bot-picture.jpg") : "";
    new TelegramBotClient(config.telegramBotToken)
      .syncProfile(fs.existsSync(picture) ? fs.readFileSync(picture) : undefined, config.telegramWebhookSecret)
      .then((changed) => console.log(`Telegram bot profile: ${changed.length ? `updated ${changed.join(", ")}` : "up to date"}`))
      .catch((err: unknown) => console.warn("Telegram bot profile not updated:", err));
  }
});

// Node closes an idle connection after 5 seconds. A proxy in front of it that sends the next request
// at that moment gets no answer and tells the visitor 502, so the proxy has to be the one that closes.
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;
