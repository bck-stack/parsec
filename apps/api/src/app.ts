import fs from "node:fs";
import path from "node:path";
import { StrKey } from "@stellar/stellar-sdk";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { type AgentModel, createGatewayModel, createOpenRouterModel, firstAvailableModel } from "./agent.js";
import { withOrderTaker } from "./order-taker.js";
import { type AgentRuntime, registerAgentRoutes } from "./agent-routes.js";
import { registerAlarmRoutes } from "./alarm-routes.js";
import { registerAutoStopRoutes } from "./auto-stop.js";
import { createAuditLog } from "./audit-routes.js";
import type { ApiConfig } from "./config.js";
import { type ServerContext, errText } from "./context.js";
import { createDemoActions, registerDemoRoutes } from "./demo-routes.js";
import { buildWellKnown } from "./discovery.js";
import { registerFleetOrderRoutes } from "./fleet-order-routes.js";
import { type FleetPayment, registerFleetRunRoutes } from "./fleet-run.js";
import { createRateLimit } from "./limits.js";
import { JSONRPC_PARSE_ERROR, jsonRpcError } from "./mcp-http.js";
import { registerMcpRoutes } from "./mcp-routes.js";
import { createMeteredWriter } from "./metered-text.js";
import { type ErrorReporter, clientErrors, logRequests, reportFailedResponses } from "./monitoring.js";
import { registerMppRoutes } from "./mpp-routes.js";
import { registerOpenKeyRoutes } from "./open-key.js";
import { resolveRequestOrigin, rewriteDocOrigin } from "./origin.js";
import { pageFor } from "./page.js";
import { RECIPIENT_NOT_ALLOWLISTED_CODE, createPropagatingWarningStore, registerWarningRoutes } from "./propagating-warning.js";
import type { ParsecRelay } from "./relay.js";
import { securityHeaders, setRecoveryHeaders } from "./security-headers.js";
import { registerSmartAccountRoutes } from "./smart-account-routes.js";
import { registerStatsRoutes } from "./stats-routes.js";
import { SWR_CACHE_HEADER, SwrCache } from "./swr-cache.js";
import { registerTelegramRoutes } from "./telegram-routes.js";
import type { TelegramSender } from "./telegram.js";
import { registerVaultRoutes } from "./vault-routes.js";
import { registerWebhookRoutes } from "./webhook-routes.js";
import { WebhookLog, WebhookSigner } from "./webhooks.js";
import { registerX402Routes } from "./x402-routes.js";
import { type ParsecX402Facilitator, createParsecX402Facilitator } from "./x402.js";

export { DEMO_AUTO_RESTORE_MS, DEMO_LOCKDOWN_COOLDOWN_MS } from "./fleet-order-routes.js";
export { FIXED_TEXT_SOURCE, INFERENCE_MODE } from "./mpp-routes.js";

/** Reads the recovery HTML bundle once per file version (mtime + size); null when it is not built. */
const recoveryHtmlCache = new Map<string, { key: string; html: string }>();
function readRecoveryHtml(filePath: string): string | null {
  try {
    const st = fs.statSync(filePath);
    const key = `${st.mtimeMs}:${st.size}`;
    const hit = recoveryHtmlCache.get(filePath);
    if (hit && hit.key === key) return hit.html;
    const html = fs.readFileSync(filePath, "utf8");
    recoveryHtmlCache.set(filePath, { key, html });
    return html;
  } catch {
    return null;
  }
}

export interface CreateAppOptions {
  config: ApiConfig;
  relay: ParsecRelay;
  /** Error reporting; the live server passes one when `SENTRY_DSN` is set. */
  reporter?: ErrorReporter;
  /** Prints one line per request (`logRequests`). */
  logRequests?: boolean;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  streamIntervalMs?: number;
  /** Timeout for the best-effort RPC `getEvents` query behind `/api/audit-log`. */
  auditEventsTimeoutMs?: number;
  /** Webhook signer; defaults to `config.webhookSecret` or a fresh per-process key. */
  webhookSigner?: WebhookSigner;
  /**
   * Telegram reply sender. Defaults to a Bot API client when `config.telegramBotToken` is set;
   * `null` (or no token) keeps the webhook in dry-run mode, returning the reply in the response.
   */
  telegramSender?: TelegramSender | null;
  /** Time-to-live of the `GET /api/state` stale-while-revalidate cache. Defaults to 15 seconds. */
  stateCacheTtlMs?: number;
  /** Starts a non-blocking `GET /api/state` warm-up load right away (the live server sets this). */
  warmStateCache?: boolean;
  /**
   * When a Q-Day lockdown is signed with the server-held fleet guardian key, schedule an automatic
   * guardian-signed `restore_fleet_normal` after this many milliseconds so the shared live demo
   * never stays frozen. `0` (the default) disables it; the live server passes 60 seconds.
   * A manual restore cancels the pending timer.
   */
  autoRestoreLockdownMs?: number;
  /** Looks at the fleet at start and restores it when an earlier process stopped before it could. */
  resumeAutoRestore?: boolean;
  /**
   * Cooldown after a fleet restore during which `{ useDemoGuardian: true }` cannot lock the shared
   * demo again (HTTP 429 `LockdownCooldownActive`). Falls back to `config.demoLockdownCooldownMs`
   * (`PARSEC_DEMO_LOCKDOWN_COOLDOWN_MS`), then {@link DEMO_LOCKDOWN_COOLDOWN_MS}. `0` disables it.
   * Caller-signed lockdowns (self-hosted operators) are never subject to it.
   */
  demoLockdownCooldownMs?: number;
  /**
   * x402 facilitator for `POST /api/x402/agent-service`. Defaults to the `@x402/stellar`
   * facilitator settling with `PARSEC_FEE_PAYER_SECRET`; `null`
   * disables settlement (402 challenges still work).
   */
  x402Facilitator?: ParsecX402Facilitator | null;
  /** Payer of `POST /api/fleet/agents/run` for tests. */
  fleetPay?: (index: number) => Promise<FleetPayment>;
  /** Model and wallet of `POST /api/agent/run`; null disables it, undefined builds them from the config. */
  agentRuntime?: AgentRuntime | null;
  /** Language model behind the agent and the paid text. Defaults to the configured providers; pass null to disable. */
  hostedModel?: AgentModel | null;
  /** Self-service vault deploy limits (`POST /api/vaults/deploy-custom`). */
  customVaultLimits?: { perIpPerHour?: number; globalPerDay?: number };
}

const STATE_CACHE_TTL_MS = 15_000;
/** The page shows an old state at once and asks again a moment later; see `X-Parsec-Cache`. */
const STATE_CACHE_MAX_STALE_MS = 60 * 60_000;

export function createApp(opts: CreateAppOptions): express.Express {
  const app = express();
  // One TLS-terminating proxy hop (Render, a load balancer) sits in front of the live service.
  app.set("trust proxy", 1);
  if (opts.logRequests) app.use(logRequests());
  if (opts.reporter) app.use(reportFailedResponses(opts.reporter));
  app.use(securityHeaders(() => readRecoveryHtml(opts.config.recoveryHtmlPath)));
  app.use(cors());
  app.use(express.json({ limit: "1mb" }));

  const rateLimit = createRateLimit(opts.rateLimitMax ?? 60, opts.rateLimitWindowMs ?? 60_000);

  // Hosted language model: the keyless gateway first, OpenRouter behind it when a key is set.
  let hostedModel: AgentModel | null | undefined = opts.hostedModel;
  function getHostedModel(): AgentModel | null {
    if (hostedModel !== undefined) return hostedModel;
    const { feePayerSecret, modelGatewayUrl, llmApiKey, llmModels } = opts.config;
    const models: AgentModel[] = [];
    if (modelGatewayUrl && StrKey.isValidEd25519SecretSeed(feePayerSecret)) models.push(createGatewayModel({ baseUrl: modelGatewayUrl, feePayerSecret }));
    if (llmApiKey) models.push(createOpenRouterModel({ apiKey: llmApiKey, models: llmModels }));
    if (modelGatewayUrl && opts.config.local) models.push(createGatewayModel({ baseUrl: modelGatewayUrl }));
    hostedModel = models.length ? firstAvailableModel(models) : null;
    return hostedModel;
  }
  const writeMetered = createMeteredWriter(getHostedModel);

  // Live Reflector XLM/USD price (via parsec-price-guard) used for stream metering.
  const PRICE_TTL_MS = 30_000;
  let priceCache: { priceUsd: number; fetchedAt: number } | null = null;
  async function getMeteringPriceUsd(): Promise<number | null> {
    if (priceCache && Date.now() - priceCache.fetchedAt < PRICE_TTL_MS) {
      return priceCache.priceUsd;
    }
    try {
      const live = await opts.relay.getXlmPriceUsd();
      if (live && Number.isFinite(live.priceUsd) && live.priceUsd > 0) {
        priceCache = { priceUsd: live.priceUsd, fetchedAt: Date.now() };
      }
    } catch (err) {
      // Keep the last known live price on transient RPC failures.
      console.warn(`[parsec-api] live price read failed: ${errText(err)}`);
    }
    return priceCache?.priceUsd ?? null;
  }

  app.head("/", (_req, res) => {
    res.status(200).end();
  });

  const audit = createAuditLog({ config: opts.config, relay: opts.relay, eventsTimeoutMs: opts.auditEventsTimeoutMs });
  const { recordSession } = audit;

  const requestOrigin = (req: Request) => resolveRequestOrigin(req, opts.config);

  // Stale-while-revalidate cache for the multi-call Soroban RPC aggregation behind GET /api/state.
  const stateTtlMs = opts.stateCacheTtlMs ?? STATE_CACHE_TTL_MS;
  const stateCache = new SwrCache(() => opts.relay.getState(), {
    ttlMs: stateTtlMs,
    maxStaleMs: Math.max(stateTtlMs, STATE_CACHE_MAX_STALE_MS),
  });
  if (opts.warmStateCache) stateCache.warm();
  /** Drops the cached state so the next read reflects a mutation that may have changed chain state. */
  const invalidateState = () => stateCache.invalidate();

  // Signed HMAC-SHA256 alerts for blocked spends, red-team blocks and fleet kill-switch actions.
  const webhooks = new WebhookLog(
    opts.webhookSigner ?? new WebhookSigner(opts.config.webhookSecret),
    opts.config.deployment.network || "testnet"
  );

  const ctx: ServerContext = {
    config: opts.config,
    relay: opts.relay,
    rateLimit,
    requestOrigin,
    recordSession,
    invalidateState,
    webhooks,
    counters: { spendBlocks: 0, redteamBlocks: 0, settlements: 0 },
    getMeteringPriceUsd,
    getHostedModel,
    writeMetered,
  };
  const { counters } = ctx;
  const warningStore = createPropagatingWarningStore(opts.config);
  registerWarningRoutes({ app, store: warningStore, rateLimit });
  const actions = createDemoActions(ctx, warningStore);

  function sendDoc(req: Request, res: Response, file: string, contentType: string) {
    const dir = opts.config.docsDir;
    const full = dir ? path.join(dir, file) : "";
    if (!full || !fs.existsSync(full)) {
      return res.status(404).json({ error: `${file} not found` });
    }
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("Vary", "Host, X-Forwarded-Proto");
    // The on-disk docs use the local default origin; served copies point at the live request origin.
    return res.status(200).send(rewriteDocOrigin(fs.readFileSync(full, "utf8"), requestOrigin(req)));
  }

  app.get("/llms.txt", (req, res) => sendDoc(req, res, "llms.txt", "text/plain; charset=utf-8"));
  app.get("/skill.md", (req, res) => sendDoc(req, res, "skill.md", "text/markdown; charset=utf-8"));
  app.get("/.well-known/parsec.json", (req, res) => {
    res.setHeader("Cache-Control", "public, max-age=60");
    res.setHeader("Vary", "Host, X-Forwarded-Proto");
    res.status(200).json(buildWellKnown(opts.config.deployment, requestOrigin(req)));
  });

  audit.registerAuditRoutes(app);

  app.get("/api/health", (_req, res) => {
    res.status(200).json({
      status: "ok",
      protocol: "Stellar Protocol 30",
      network: opts.config.deployment.network,
    });
  });

  app.get("/api/state", async (req, res) => {
    const fresh = req.query.fresh === "1" || req.query.fresh === "true";
    try {
      const { value, status } = await stateCache.get({ fresh });
      res.setHeader(SWR_CACHE_HEADER, status);
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json(value);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : "Failed to fetch Stellar RPC state",
      });
    }
  });

  registerMppRoutes(app, ctx, { streamIntervalMs: opts.streamIntervalMs });

  let x402Facilitator: ParsecX402Facilitator | null | undefined = opts.x402Facilitator;
  function getX402Facilitator(): ParsecX402Facilitator | null {
    if (x402Facilitator !== undefined) return x402Facilitator;
    const feePayerSecret = opts.config.feePayerSecret || opts.config.local?.feePayerSecret;
    x402Facilitator = feePayerSecret
      ? createParsecX402Facilitator({
          feePayerSecret,
          rpcUrl: opts.config.rpcUrl,
          networkPassphrase: opts.config.networkPassphrase,
          submit: (job) => (opts.relay.withSender ? opts.relay.withSender(job) : job()),
          keepAlive: (keys) => opts.relay.keepAlive?.(keys),
        })
      : null;
    return x402Facilitator;
  }

  registerX402Routes(app, ctx, getX402Facilitator);

  const autoStopWatcher = registerAutoStopRoutes(app, {
    config: opts.config,
    relay: opts.relay,
    rateLimit,
    recordSession,
  });

  registerAgentRoutes(app, {
    config: opts.config,
    relay: opts.relay,
    rateLimit,
    agentRuntime: opts.agentRuntime,
    getModel: () => withOrderTaker(getHostedModel()),
    getFacilitator: getX402Facilitator,
    recordSession,
    onBlocked: () => {
      counters.spendBlocks += 1;
    },
    onPaid: () => invalidateState(),
    onSignedRefusal: ({ vaultId, agent, recipient, transactionXdr, errorCode }) => {
      // Wallets of one owner count once, so the owner's key names them.
      if (recipient && errorCode === RECIPIENT_NOT_ALLOWLISTED_CODE) {
        void Promise.resolve(opts.relay.readVaultGuardian?.(vaultId))
          .then((owner) => owner && warningStore.recordSignedRefusal({ recipient, vaultId, ownerKey: owner.pkHashHex, agent, errorCode, transactionXdr, networkPassphrase: opts.config.networkPassphrase }))
          .catch((err: unknown) => console.warn(`[parsec-api] a refusal was not counted: ${errText(err)}`));
      }
      // The agent goes on only after its refusal was counted, so nothing runs ahead of the stop.
      return autoStopWatcher.recordSignedRefusal({ vaultId, transactionXdr, refusedWith: errorCode }).then(
        ({ triggered }) => {
          if (triggered) invalidateState();
        },
        (err: unknown) => console.error(`[parsec-api] the stop after refused payments failed: ${errText(err)}`)
      );
    },
  });

  const { lastOrder } = registerFleetOrderRoutes(app, ctx, {
    autoRestoreLockdownMs: opts.autoRestoreLockdownMs,
    demoLockdownCooldownMs: opts.demoLockdownCooldownMs,
    resumeAutoRestore: opts.resumeAutoRestore,
  });
  registerFleetRunRoutes(app, { config: opts.config, relay: opts.relay, rateLimit, recordSession, lastOrder, pay: opts.fleetPay });

  registerOpenKeyRoutes(app, {
    config: opts.config,
    relay: opts.relay,
    rateLimit,
    xlmPriceUsd: getMeteringPriceUsd,
    recordSession,
    onBlocked: () => {
      counters.spendBlocks += 1;
    },
    warm: opts.warmStateCache,
  });

  registerVaultRoutes(app, { config: opts.config, relay: opts.relay, rateLimit, limits: opts.customVaultLimits, recordSession, xlmPriceUsd: getMeteringPriceUsd, onApproved: (payees, owner) => payees.forEach((p) => warningStore.recordApproval(p, owner)) });

  registerSmartAccountRoutes(app, { config: opts.config, relay: opts.relay, rateLimit, recordSession });

  registerAlarmRoutes(app, { config: opts.config, relay: opts.relay, rateLimit, recordSession });
  registerDemoRoutes(app, ctx, actions);
  registerWebhookRoutes(app, ctx);
  registerMcpRoutes(app, ctx, actions);
  const { buildStats } = registerStatsRoutes(app, ctx);
  registerTelegramRoutes(app, ctx, { telegramSender: opts.telegramSender, actions, buildStats });

  // Offline recovery signer: never frameable, loads nothing external (headers set by securityHeaders).
  app.get("/recovery", (_req, res) => {
    const html = readRecoveryHtml(opts.config.recoveryHtmlPath);
    setRecoveryHeaders(res, html);
    if (!html) return res.status(404).type("text/plain").send("Recovery HTML bundle not built yet");
    res.setHeader("Cache-Control", "no-cache");
    return res.status(200).type("text/html").send(html);
  });

  app.post("/api/client-errors", rateLimit, clientErrors(opts.reporter));

  app.get("/api/recovery-html", (_req, res) => {
    if (!fs.existsSync(opts.config.recoveryHtmlPath)) {
      return res.status(404).json({ error: "Recovery HTML bundle not built yet" });
    }
    res.setHeader("Content-Disposition", 'attachment; filename="parsec-recovery.html"');
    return res.sendFile(opts.config.recoveryHtmlPath);
  });

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Unknown API route" });
  });

  // Malformed JSON bodies: JSON-RPC parse error on /mcp, a JSON 400 elsewhere.
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    const type = (err as { type?: string } | null)?.type;
    if (type !== "entity.parse.failed") return next(err);
    if (req.path === "/mcp") {
      return res.status(400).json(jsonRpcError(null, JSONRPC_PARSE_ERROR, "Parse error: request body is not valid JSON"));
    }
    return res.status(400).json({ error: "Request body is not valid JSON" });
  });

  // Single-process hosting: serve the built Mission Control UI with SPA fallback.
  const webDistDir = opts.config.webDistDir;
  if (webDistDir && fs.existsSync(path.join(webDistDir, "index.html"))) {
    const indexHtml = fs.readFileSync(path.join(webDistDir, "index.html"), "utf8");
    // The circuit and its proving key, which the build also packed: 2 MB instead of 3.7.
    app.get(/^\/assets\/limits-[\w-]+\.(wasm|zkey)$/, (req, res, next) => {
      const packed = path.join(webDistDir, `${req.path}.br`);
      res.setHeader("Vary", "Accept-Encoding");
      if (!req.acceptsEncodings("br") || !fs.existsSync(packed)) return next();
      res.setHeader("Content-Encoding", "br");
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.type(req.path.endsWith(".wasm") ? "application/wasm" : "application/octet-stream");
      return res.sendFile(packed, { cacheControl: false });
    });
    // The name of a built file changes with its content, so a browser may keep it.
    app.use("/assets", express.static(path.join(webDistDir, "assets"), { index: false, maxAge: "1y", immutable: true }));
    app.use(express.static(webDistDir, { index: false, maxAge: "1h" }));
    // Without this the SPA fallback would answer npx with a web page and a 200.
    app.get(["/parsec-mcp.tgz", "/parsec.tgz"], (_req, res) => {
      res.status(404).json({ error: "The package is not built; run pnpm build" });
    });
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      res.setHeader("Cache-Control", "no-cache");
      return res.type("html").send(pageFor(indexHtml, requestOrigin(req), req.query));
    });
  }

  return app;
}
