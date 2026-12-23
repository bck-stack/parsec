import fs from "node:fs";
import path from "node:path";
import express, { type Request, type Response, type NextFunction } from "express";
import cors from "cors";
import { z } from "zod";
import { Keypair, StrKey, hash as sha256 } from "@stellar/stellar-sdk";
import { randomUUID } from "node:crypto";
import {
  MCP_HTTP_PROTOCOL_VERSIONS,
  type LiveGuardRun,
  type SignedVoucher,
  StreamSession,
  buildPqActionMessage,
  buildCustomVaultGovernanceMessages,
  bytesToHex,
  checkStreamVoucher,
  computeDeployedContractId,
  decodeSubAccountAddress,
  ed25519PublicKeyFromSeed,
  finalizeLiveGuardRun,
  generateEphemeralEd25519Seed,
  prepareVoucherMessage,
  signVoucher,
  encodeSubAccountAddress,
  generatePqKeypair,
  hexToBytes,
  parseSubAccountAddress,
  parseVoucherAuthorization,
  signPqAction,
  verifyPqAction,
  verifyVoucherSignature,
} from "@parsec/sdk";
import type { ApiConfig } from "./config.js";
import {
  AgentKeyNotConfiguredError,
  ChannelTopUpError,
  type ExecuteAgentSpendResult,
  type LiveTelemetry,
  type ParsecRelay,
  type RedteamAttack,
  type RedteamResult,
  type SimulateSpendResult,
} from "./relay.js";
import { type ErrorReporter, clientErrors, reportFailedResponses } from "./monitoring.js";
import type { TtlStatus } from "./ttl.js";
import {
  type AuditRecord,
  VAULT_NAMES,
  buildProofAuditRecords,
  buildWellKnown,
  eventAuditRecords,
  toCsv,
} from "./discovery.js";
import {
  JSONRPC_PARSE_ERROR,
  MCP_SERVER_INFO,
  type McpToolHandlers,
  handleMcpBody,
  jsonRpcError,
  mcpToolList,
  summarizeMppStream,
} from "./mcp-http.js";
import {
  WEBHOOK_SIGNATURE_HEADER,
  WebhookLog,
  WebhookSigner,
  classifyBlockedSpend,
  shortErrorCode,
} from "./webhooks.js";
import { LiveRunsFileCache, MAX_SESSION_RUNS, SnapshotStore, buildStatsPayload } from "./stats.js";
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
import { resolveRequestOrigin, rewriteDocOrigin } from "./origin.js";
import { SWR_CACHE_HEADER, SwrCache } from "./swr-cache.js";
import { securityHeaders, setRecoveryHeaders } from "./security-headers.js";
import {
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
  type ParsecX402Facilitator,
  X402_MAX_UNITS,
  X402_NETWORK,
  X402_UNIT_PRICE_STROOPS,
  buildX402Requirements,
  createParsecX402Facilitator,
  decodePaymentSignatureHeader,
  encodePaymentResponseHeader,
  isStellarAddress,
  paymentRequiredFor,
  sameRequirements,
} from "./x402.js";
import {
  AGENT_MAX_MESSAGE_CHARS,
  AGENT_MAX_SUBMIT_STROOPS,
  AGENT_SYSTEM_PROMPT,
  type AgentModel,
  type AgentWallet,
  createGatewayModel,
  createOpenRouterModel,
  createVaultWallet,
  firstAvailableModel,
  runAgent,
} from "./agent.js";
import { createMeteredWriter } from "./metered-text.js";
import { buildPayeeReport } from "./payee-report.js";
import { selectChannelSeed } from "./server-keys.js";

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

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface CreateAppOptions {
  config: ApiConfig;
  relay: ParsecRelay;
  /** Error reporting; the live server passes one when `SENTRY_DSN` is set. */
  reporter?: ErrorReporter;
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
   * never stays frozen. `0` (the default) disables it; the live server passes 120 seconds.
   * A manual restore cancels the pending timer.
   */
  autoRestoreLockdownMs?: number;
  /**
   * Cooldown after a fleet restore during which `{ useDemoGuardian: true }` cannot lock the shared
   * demo again (HTTP 429 `LockdownCooldownActive`). Falls back to `config.demoLockdownCooldownMs`
   * (`PARSEC_DEMO_LOCKDOWN_COOLDOWN_MS`), then {@link DEMO_LOCKDOWN_COOLDOWN_MS}. `0` disables it.
   * Caller-signed lockdowns (self-hosted operators) are never subject to it.
   */
  demoLockdownCooldownMs?: number;
  /**
   * x402 facilitator for `POST /api/x402/agent-service`. Defaults to the `@x402/stellar`
   * facilitator (with the CAP-71 extension) settling with `PARSEC_FEE_PAYER_SECRET`; `null`
   * disables settlement (402 challenges still work).
   */
  x402Facilitator?: ParsecX402Facilitator | null;
  /** Model and wallet of `POST /api/agent/run`; null disables it, undefined builds them from the config. */
  agentRuntime?: AgentRuntime | null;
  /** Language model behind the agent and the paid text. Defaults to the configured providers; pass null to disable. */
  hostedModel?: AgentModel | null;
  /** Self-service vault deploy limits (`POST /api/vaults/deploy-custom`). */
  customVaultLimits?: { perIpPerHour?: number; globalPerDay?: number };
}

/** Self-service vault caps a visitor may choose. */
export const CUSTOM_VAULT_MAX_PER_TX_USD = 100;
export const CUSTOM_VAULT_MAX_DAILY_USD = 1_000;
export const CUSTOM_VAULT_MAX_ALLOWLIST = 5;
const CUSTOM_VAULT_PER_IP_PER_HOUR = 3;
const CUSTOM_VAULT_GLOBAL_PER_DAY = 40;

/** Live-server default for {@link CreateAppOptions.autoRestoreLockdownMs}. */
export const DEMO_AUTO_RESTORE_MS = 120_000;
/** Default for {@link CreateAppOptions.demoLockdownCooldownMs}: 3 minutes. */
export const DEMO_LOCKDOWN_COOLDOWN_MS = 180_000;
/** Upper bound on client-signed vouchers (one per token) accepted by `POST /api/mpp/stream`. */
const MAX_STREAM_TOKENS = 120;
export const INFERENCE_MODE = "Metered Token Stream (HTTP 402 Pay-Per-Token)";
/** `source` of an answer the hosted model did not write. */
export const FIXED_TEXT_SOURCE = "fixed text (the hosted model was unavailable)";
const DEFAULT_STREAM_PROMPT = "What does Parsec protect an AI agent's wallet against?";
const STREAM_RATE_STROOPS_PER_TOKEN = 10_000n;

const MAX_SESSION_EVENTS = 200;
const TELEMETRY_TTL_MS = 10_000;
const TTL_STATUS_TTL_MS = 60_000;
const AUDIT_EVENTS_TTL_MS = 30_000;
const STATE_CACHE_TTL_MS = 15_000;
const STATE_CACHE_MAX_STALE_MS = 5 * 60_000;

const STREAM_WORDS = [
  "Parsec",
  "enforces",
  "post-quantum",
  "ML-DSA-65",
  "treasury",
  "custody",
  "across",
  "CAP-84",
  "muxed",
  "sub-accounts,",
  "CAP-71",
  "delegated",
  "agent",
  "policies,",
  "SEP-40",
  "median",
  "oracle",
  "price",
  "guards,",
  "and",
  "CAP-85",
  "single-block",
  "fleet",
  "lockdown",
  "on",
  "Stellar",
  "Protocol",
  "30.",
];

class GuardianNotConfiguredError extends Error {
  constructor() {
    super("PARSEC_FLEET_GUARDIAN_SEED_HEX (or legacy PARSEC_GUARDIAN_SEED_HEX) is not configured on this API");
  }
}

interface AgentRuntime {
  model: AgentModel;
  wallet: AgentWallet;
}
/** Limits of the shared live agent: per visitor, per day, and at the same time. */
const AGENT_WINDOW_MS = 10 * 60_000;
const AGENT_RUNS_PER_WINDOW = 6;
const AGENT_RUNS_PER_DAY = 300;
/** Payments settle one after another, about 8 seconds each: the last of 8 answers within a proxy's request timeout. */
const AGENT_MAX_AT_ONCE = 8;
const AGENT_RETRY_SECS = 15;

export function createApp(opts: CreateAppOptions): express.Express {
  const app = express();
  // One TLS-terminating proxy hop (Render, a load balancer) sits in front of the live service.
  app.set("trust proxy", 1);
  if (opts.reporter) app.use(reportFailedResponses(opts.reporter));
  app.use(securityHeaders(() => readRecoveryHtml(opts.config.recoveryHtmlPath)));
  app.use(cors());
  app.use(express.json({ limit: "1mb" }));

  const windowMs = opts.rateLimitWindowMs ?? 60_000;
  const maxReqs = opts.rateLimitMax ?? 60;
  const hits = new Map<string, { count: number; resetAt: number }>();

  function rateLimit(req: Request, res: Response, next: NextFunction) {
    const key = req.ip || "local";
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || now > entry.resetAt) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (entry.count >= maxReqs) {
      return res.status(429).json({
        error: "Rate limit exceeded. Please wait before retrying.",
      });
    }
    entry.count += 1;
    return next();
  }

  // Hosted language model: the keyless gateway first, OpenRouter behind it when a key is set.
  let hostedModel: AgentModel | null | undefined = opts.hostedModel;
  function getHostedModel(): AgentModel | null {
    if (hostedModel !== undefined) return hostedModel;
    const { feePayerSecret, modelGatewayUrl, llmApiKey, llmModels } = opts.config;
    const models: AgentModel[] = [];
    if (modelGatewayUrl && StrKey.isValidEd25519SecretSeed(feePayerSecret)) models.push(createGatewayModel({ baseUrl: modelGatewayUrl, feePayerSecret }));
    if (llmApiKey) models.push(createOpenRouterModel({ apiKey: llmApiKey, models: llmModels }));
    hostedModel = models.length ? firstAvailableModel(models) : null;
    return hostedModel;
  }
  const writeMetered = createMeteredWriter(getHostedModel);

  // Monotonic voucher cursor for this server process. It is always reconciled against the
  // live on-chain `parsec-channel` cursor (`last_seq`, `settled_amount`) before streaming,
  // so restarts or out-of-band settlements never produce a stale (rejected) sequence.
  let streamSeqBase = 0;
  let streamStroopsBase = 0n;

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

  // Live session audit trail: every relayed transaction and read-only simulation in this process.
  const sessionEvents: AuditRecord[] = [];
  function recordSession(entry: Omit<AuditRecord, "source" | "timestamp" | "explorerUrl"> & { explorerUrl?: string }) {
    sessionEvents.unshift({
      source: "session",
      timestamp: new Date().toISOString(),
      ...entry,
      explorerUrl:
        entry.explorerUrl ?? (entry.txHash ? `https://stellar.expert/explorer/testnet/tx/${entry.txHash}` : ""),
    });
    if (sessionEvents.length > MAX_SESSION_EVENTS) sessionEvents.length = MAX_SESSION_EVENTS;
  }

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
  const vaultAlphaId = () => opts.config.deployment.contracts.treasuryVaults[0] ?? "";
  const counters = { spendBlocks: 0, redteamBlocks: 0, settlements: 0 };

  // Shared by the REST routes and the remote MCP tools so both paths record and alert identically.
  async function runSimulateSpend(data: { amountXlm: number; recipient?: string }): Promise<SimulateSpendResult> {
    const result = await opts.relay.simulateSpend(data);
    recordSession({
      kind: "spend_simulation",
      label: `agent_spend simulation ${data.amountXlm} XLM: ${result.allowed ? "ALLOWED" : "BLOCKED"}`,
      function: "agent_spend",
      contract: vaultAlphaId(),
      txHash: "",
      ledger: null,
      cpuInstructions: result.cpuInstructions || null,
      detail: result.allowed ? `usd_e7=${result.usdE7}` : `${result.errorName} (${result.errorCode})`,
    });
    if (!result.allowed) {
      counters.spendBlocks += 1;
      webhooks.emit({
        eventType: classifyBlockedSpend(result.errorName),
        source: "simulate-spend",
        vault: vaultAlphaId(),
        vaultName: VAULT_NAMES[0],
        errorCode: shortErrorCode(result.errorCode),
        errorName: result.errorName,
        summary: `Agent spend of ${data.amountXlm} XLM to ${result.recipient || "the default recipient"} was blocked on-chain by ${result.errorName} (${shortErrorCode(result.errorCode)}).`,
        data: {
          amountXlm: data.amountXlm,
          stroops: result.stroops,
          recipient: result.recipient,
          estimatedUsd: result.estimatedUsd,
          capUsd: result.capUsd,
        },
      });
    }
    return result;
  }

  /**
   * Live agent loop shared by `POST /api/demo/agent-spend` and the `parsec_execute_agent_spend`
   * MCP tool: a spend the on-chain guard rejects is returned (and alerted) without submitting;
   * an allowed spend is submitted on Testnet and returns its transaction hash.
   */
  async function runExecuteAgentSpend(data: { amountXlm: number; recipient?: string }): Promise<ExecuteAgentSpendResult> {
    if (!opts.relay.executeAgentSpend) throw new AgentKeyNotConfiguredError();
    const result = await opts.relay.executeAgentSpend(data).finally(invalidateState);
    recordSession({
      kind: result.executed ? "agent_spend" : "agent_spend_blocked",
      label: `agent_spend ${data.amountXlm} XLM: ${result.executed ? "EXECUTED" : "BLOCKED"}`,
      function: "agent_spend",
      contract: vaultAlphaId(),
      txHash: result.txHash ?? "",
      ledger: null,
      cpuInstructions: result.cpuInstructions || null,
      detail: result.executed ? `usd_e7=${result.usdE7}` : `${result.errorName} (${result.errorCode})`,
      ...(result.explorerUrl ? { explorerUrl: result.explorerUrl } : {}),
    });
    if (!result.executed) {
      counters.spendBlocks += 1;
      webhooks.emit({
        eventType: classifyBlockedSpend(result.errorName),
        source: "agent-spend",
        vault: vaultAlphaId(),
        vaultName: VAULT_NAMES[0],
        errorCode: shortErrorCode(result.errorCode),
        errorName: result.errorName,
        summary: `Agent tried to spend ${data.amountXlm} XLM to ${result.recipient || "the default recipient"}; Vault Alpha blocked it on-chain with ${result.errorName} (${shortErrorCode(result.errorCode)}). Nothing was submitted.`,
        data: {
          amountXlm: data.amountXlm,
          stroops: result.stroops,
          recipient: result.recipient,
          estimatedUsd: result.estimatedUsd,
          capUsd: result.capUsd,
        },
      });
    }
    return result;
  }

  async function runRedteam(attack: RedteamAttack): Promise<RedteamResult> {
    const result = await opts.relay.runRedteam(attack);
    recordSession({
      kind: "redteam_simulation",
      label: `red-team ${attack}: ${result.rejected ? "BLOCKED" : "NOT BLOCKED"}`,
      function: "simulateTransaction",
      contract: vaultAlphaId(),
      txHash: "",
      ledger: null,
      cpuInstructions: null,
      detail: `${result.errorName} (${result.errorCode})`,
    });
    if (result.rejected) {
      counters.redteamBlocks += 1;
      webhooks.emit({
        eventType: classifyBlockedSpend(result.errorName),
        source: "redteam",
        vault: vaultAlphaId(),
        vaultName: VAULT_NAMES[0],
        errorCode: shortErrorCode(result.errorCode),
        errorName: result.errorName,
        summary: `Red-team attack ${attack} was blocked on-chain by ${result.errorName} (${shortErrorCode(result.errorCode)}).`,
        data: { attack, explanation: result.explanation },
      });
    }
    return result;
  }

  async function runVerifyP30Auth() {
    const result = await opts.relay.verifyP30Auth();
    recordSession({
      kind: "p30_auth_verification",
      label: `CustomAccount __check_auth re-verification: ${result.liveRpcVerified ? "VERIFIED" : "NOT VERIFIED"}`,
      function: "__check_auth",
      contract: result.vaultId,
      txHash: result.txHash,
      ledger: result.ledger,
      cpuInstructions: result.liveEnforcingCpuInstructions || null,
      detail: `tx=${result.txStatus} via ${result.txVerifiedVia}; guardian_match=${result.guardianCommitmentMatches}; recording_mode_bug=${result.recordingModeBugConfirmed}`,
    });
    return result;
  }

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

  let eventsCache: { at: number; value: Awaited<ReturnType<typeof loadRpcEvents>> } | null = null;
  async function loadRpcEvents() {
    const { contracts } = opts.config.deployment;
    const contractIds = [contracts.treasuryVaults[0] ?? "", contracts.fleetManagerId].filter(Boolean);
    const timeoutMs = opts.auditEventsTimeoutMs ?? 12_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        opts.relay.getRecentContractEvents({ contractIds, limit: 100 }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`getEvents timed out after ${timeoutMs} ms`)), timeoutMs);
        }),
      ]);
      return {
        status: "ok" as const,
        contracts: contractIds,
        startLedger: result.startLedger,
        latestLedger: result.latestLedger,
        reason: null,
        records: eventAuditRecords(result.events).slice(0, 50),
      };
    } catch (err) {
      return {
        status: "unavailable" as const,
        contracts: contractIds,
        startLedger: null,
        latestLedger: null,
        reason: `${err instanceof Error ? err.message : String(err)}. Soroban RPC keeps about 7 days of events; the deployment proofs above remain verifiable on Horizon and stellar.expert.`,
        records: [] as AuditRecord[],
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async function getRpcEvents() {
    if (eventsCache && Date.now() - eventsCache.at < AUDIT_EVENTS_TTL_MS) return eventsCache.value;
    const value = await loadRpcEvents();
    if (value.status === "ok") eventsCache = { at: Date.now(), value };
    return value;
  }

  async function buildAuditLog() {
    const proofs = buildProofAuditRecords(opts.config.deployment);
    const rpcEvents = await getRpcEvents();
    const session = [...sessionEvents];
    return {
      generatedAt: new Date().toISOString(),
      network: opts.config.deployment.network,
      protocolVersion: 30,
      counts: { proofs: proofs.length, session: session.length, rpcEvents: rpcEvents.records.length },
      proofs,
      session,
      rpcEvents,
      records: [...session, ...rpcEvents.records, ...proofs],
    };
  }

  app.get("/api/audit-log", async (_req, res) => {
    res.status(200).json(await buildAuditLog());
  });

  app.get("/api/audit-log.csv", async (_req, res) => {
    const log = await buildAuditLog();
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="parsec-audit-log.csv"');
    res.status(200).send(toCsv(log.records));
  });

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

  /**
   * HTTP 402 pay-per-token gate. Without a voucher it answers `402 Payment Required` with a
   * `WWW-Authenticate: Stellar-MPP ...` challenge. With `Authorization: Stellar-Voucher <payload>`
   * (JSON or base64 JSON: `channelId`, `cumulativeStroops`, `seq`, `sigHex`) it verifies the
   * Ed25519 signature against the live channel's `commitment_ed25519_pk` exactly as
   * `settle_voucher` would, requires a fresh (monotonic) `seq` and amount within the deposit,
   * then releases as many tokens as the voucher pays for. A hosted language model writes the text;
   * when it is unavailable the answer is a fixed text and `source` says so.
   */
  app.post("/api/mpp/inference", async (req, res) => {
    const { channelId: channelContract, treasuryVaults } = opts.config.deployment.contracts;
    const activeChannelId = opts.config.deployment.activeChannelId || "1";
    const recipientMuxed = opts.config.deployment.sampleMuxedAddress || treasuryVaults[0] || channelContract;
    const rateStroopsPerToken = STREAM_RATE_STROOPS_PER_TOKEN.toString(); // 0.001 XLM per token
    const xlmPriceUsd = await getMeteringPriceUsd();

    async function challenge(status: 401 | 402, error: string, reason: string, extra: Record<string, unknown> = {}) {
      const estimatedTokens = 40;
      const estimatedStroops = STREAM_RATE_STROOPS_PER_TOKEN * BigInt(estimatedTokens);
      const estimatedUsd =
        xlmPriceUsd === null ? null : Number(((Number(estimatedStroops) / 1e7) * xlmPriceUsd).toFixed(6));
      res.setHeader(
        "WWW-Authenticate",
        `Stellar-MPP realm="parsec", method="stellar", intent="session", network="testnet", channel="${channelContract}", channelId="${activeChannelId}", recipient="${recipientMuxed}", rateStroops="${rateStroopsPerToken}", authorization="Stellar-Voucher"`
      );
      return res.status(status).json({
        status,
        error,
        reason,
        protocol: "MPP-Stellar-Channel",
        mode: INFERENCE_MODE,
        channelContract,
        channelId: activeChannelId,
        recipientMuxed,
        asset: "XLM",
        rateStroopsPerToken,
        estimatedTokens,
        estimatedStroops: estimatedStroops.toString(),
        xlmPriceUsd,
        estimatedUsd,
        authorization: "Stellar-Voucher base64(JSON {channelId, cumulativeStroops, seq, sigHex})",
        streamPath: "/api/mpp/stream",
        sessionPath: "/api/mpp/session",
        settlePath: "/api/mpp/settle",
        // POST /api/mpp/stream: the client signs one Ed25519 voucher per token; the server
        // verifies each signature against the channel's on-chain key before releasing the token.
        voucherSigner: "client",
        ...extra,
      });
    }

    const authHeader = req.header("authorization");
    const voucherHeader = req.header("x-mpp-voucher");
    if (!authHeader && !voucherHeader) {
      return challenge(402, "Payment Required", "missing");
    }
    const voucher =
      parseVoucherAuthorization(authHeader) ??
      (voucherHeader
        ? parseVoucherAuthorization(/^\s*Stellar-Voucher\s/i.test(voucherHeader) ? voucherHeader : `Stellar-Voucher ${voucherHeader}`)
        : null);
    if (!voucher) {
      return challenge(402, "Malformed or unsupported authorization: expected Stellar-Voucher", "format");
    }
    if (voucher.channelId !== activeChannelId) {
      return challenge(402, `Voucher is for channel #${voucher.channelId}; the active MPP channel is #${activeChannelId}`, "channel");
    }

    const cursor = await loadStreamCursor();
    // `X-MPP-Session: <sessionId>` selects a registered ephemeral session key (POST /api/mpp/session).
    const sessionHeader = req.header("x-mpp-session");
    const inferenceSession = sessionHeader ? getMppSession(sessionHeader) : null;
    if (sessionHeader && !inferenceSession) {
      return challenge(402, "Unknown or expired MPP session; POST /api/mpp/session again", "session");
    }
    const verifierKey = inferenceSession ? hexToBytes(inferenceSession.pkHex) : voucherVerifierKey(cursor.commitmentPkHex);
    if (!verifierKey) {
      return challenge(402, "No channel commitment key available; register an ephemeral key with POST /api/mpp/session and send X-MPP-Session", "session");
    }
    const verifierPkHex = bytesToHex(verifierKey);
    const valid = verifyVoucherSignature({
      networkPassphrase: opts.config.networkPassphrase,
      contractId: streamChannelContract(),
      ed25519PubkeyHex: verifierPkHex,
      channelId: voucher.channelId,
      cumulativeStroops: voucher.cumulativeStroops,
      seq: voucher.seq,
      sigHex: voucher.sigHex,
    });
    if (!valid) {
      return challenge(401, inferenceSession ? "Invalid voucher signature for the registered session key" : "Invalid voucher signature for the channel commitment key", "signature", {
        commitmentPkHex: verifierPkHex,
      });
    }

    const cumulative = BigInt(voucher.cumulativeStroops);
    const fresh = { startSeq: cursor.startSeq, startStroops: cursor.startStroops.toString() };
    if (voucher.seq <= cursor.startSeq || cumulative <= cursor.startStroops) {
      return challenge(402, "Voucher already spent: sign a new voucher with a higher seq and cumulative amount", "stale", fresh);
    }
    if (cursor.depositStroops !== null && cumulative > cursor.depositStroops) {
      return challenge(402, "Voucher exceeds the channel deposit", "deposit", {
        ...fresh,
        depositStroops: cursor.depositStroops.toString(),
      });
    }
    const tokensPaid = (cumulative - cursor.startStroops) / STREAM_RATE_STROOPS_PER_TOKEN;
    if (tokensPaid < 1n) {
      return challenge(402, `Voucher pays for less than one token (${rateStroopsPerToken} stroops)`, "underpaid", fresh);
    }
    if (tokensPaid > BigInt(MAX_STREAM_TOKENS)) {
      return challenge(402, `Voucher pays for more than ${MAX_STREAM_TOKENS} tokens; sign a smaller amount`, "overpaid", fresh);
    }

    // Accept: advance the process cursor so the same voucher can never buy tokens twice.
    streamSeqBase = Math.max(streamSeqBase, voucher.seq);
    if (cumulative > streamStroopsBase) streamStroopsBase = cumulative;
    if (inferenceSession) {
      inferenceSession.lastSeq = voucher.seq;
      inferenceSession.lastCumulative = voucher.cumulativeStroops;
      inferenceSession.lastSigHex = voucher.sigHex.toLowerCase();
    }
    const count = Number(tokensPaid);
    const prompt = typeof req.body?.prompt === "string" ? req.body.prompt.slice(0, 500) : "";
    // The voucher already paid for `count` tokens, so a shorter answer is replaced by the fixed text.
    const written = await writeMetered(prompt.trim() || DEFAULT_STREAM_PROMPT, count, { fill: true });
    const answer = written && written.words.length === count ? written : null;
    const tokens = answer?.words ?? Array.from({ length: count }, (_, i) => STREAM_WORDS[i % STREAM_WORDS.length]!);
    const paidStroops = cumulative - cursor.startStroops;
    return res.status(200).json({
      ok: true,
      mode: INFERENCE_MODE,
      source: answer ? "hosted language model" : FIXED_TEXT_SOURCE,
      model: answer?.model ?? null,
      prompt,
      tokensPaid: count,
      tokens,
      text: tokens.join(" "),
      paidStroops: paidStroops.toString(),
      usdCost: xlmPriceUsd === null ? null : ((Number(paidStroops) / 1e7) * xlmPriceUsd).toFixed(6),
      voucher: { ...voucher, verified: true, verifier: "Ed25519 against the on-chain commitment_ed25519_pk" },
      commitmentPkHex: verifierPkHex,
      cursorSource: cursor.cursorSource,
      settlePath: "/api/mpp/settle",
    });
  });
  const streamChannelContract = () =>
    opts.config.deployment.contracts.channelId ||
    "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

  /**
   * Merges the live on-chain channel cursor into the process cursor so a new stream always starts
   * after the last settled voucher and after every voucher this process already accepted.
   */
  async function loadStreamCursor(): Promise<{
    cursorSource: "on-chain" | "memory";
    startSeq: number;
    startStroops: bigint;
    commitmentPkHex: string | null;
    depositStroops: bigint | null;
  }> {
    let cursorSource: "on-chain" | "memory" = "memory";
    let commitmentPkHex: string | null = null;
    let depositStroops: bigint | null = null;
    try {
      const cursor = await opts.relay.getChannelCursor();
      if (cursor) {
        cursorSource = "on-chain";
        commitmentPkHex = cursor.commitmentPkHex ?? null;
        depositStroops = /^\d+$/.test(cursor.depositStroops) ? BigInt(cursor.depositStroops) : null;
        const onChainStroops = BigInt(cursor.settledStroops);
        streamSeqBase = Math.max(streamSeqBase, cursor.lastSeq);
        streamStroopsBase =
          onChainStroops > streamStroopsBase ? onChainStroops : streamStroopsBase;
      }
    } catch (err) {
      // Fall back to the in-memory cursor when RPC is unreachable.
      console.warn(`[parsec-api] channel cursor read failed: ${errText(err)}`);
    }
    return { cursorSource, startSeq: streamSeqBase, startStroops: streamStroopsBase, commitmentPkHex, depositStroops };
  }

  /** The channel signer seed: `PARSEC_MPP_ED25519_SEED_HEX` or the key derived from the server secret, whichever the channel commits to. */
  function channelSeed(commitmentPkHex: string | null): Uint8Array | null {
    const { mppEd25519SeedHex, feePayerSecret } = opts.config;
    return selectChannelSeed({ configuredHex: mppEd25519SeedHex, feePayerSecret, commitmentPkHex });
  }

  /**
   * Ed25519 key that channel-key vouchers must verify against: the on-chain channel commitment,
   * else (RPC unreachable) the configured channel signer's key, else null. No key is hardcoded.
   */
  function voucherVerifierKey(commitmentPkHex: string | null): Uint8Array | null {
    if (commitmentPkHex && /^[0-9a-fA-F]{64}$/.test(commitmentPkHex)) return hexToBytes(commitmentPkHex);
    const seed = channelSeed(null);
    return seed ? ed25519PublicKeyFromSeed(seed) : null;
  }

  /**
   * The server's channel signer seed, only when its public key is the channel's on-chain
   * `commitment_ed25519_pk`, so a countersigned voucher can actually settle.
   */
  const countersignSeed = channelSeed;

  // Ephemeral MPP session keys. A browser (or `parsec pay`) generates a fresh Ed25519 key per
  // session and registers only its public key; vouchers it signs are verified against that key.
  // No voucher seed is published or shipped in any bundle. On settle, the server countersigns the
  // last voucher it verified for the session with the private channel key, never more.
  interface MppSession {
    pkHex: string;
    createdAt: number;
    lastSeq: number | null;
    lastCumulative: string | null;
    lastSigHex: string | null;
  }
  const MPP_SESSION_TTL_MS = 30 * 60_000;
  const MAX_MPP_SESSIONS = 1_000;
  const mppSessions = new Map<string, MppSession>();
  function getMppSession(id: string | undefined | null): MppSession | null {
    if (!id) return null;
    const s = mppSessions.get(id);
    if (!s) return null;
    if (Date.now() - s.createdAt > MPP_SESSION_TTL_MS) {
      mppSessions.delete(id);
      return null;
    }
    return s;
  }
  function registerMppSession(pkHex: string): string {
    const now = Date.now();
    for (const [id, s] of mppSessions) {
      if (now - s.createdAt > MPP_SESSION_TTL_MS) mppSessions.delete(id);
    }
    while (mppSessions.size >= MAX_MPP_SESSIONS) {
      const oldest = mppSessions.keys().next().value;
      if (oldest === undefined) break;
      mppSessions.delete(oldest);
    }
    const id = randomUUID();
    mppSessions.set(id, { pkHex: pkHex.toLowerCase(), createdAt: now, lastSeq: null, lastCumulative: null, lastSigHex: null });
    return id;
  }

  async function mppSessionInfo() {
    const cursor = await loadStreamCursor();
    const verifier = voucherVerifierKey(cursor.commitmentPkHex);
    const xlmPriceUsd = await getMeteringPriceUsd();
    return {
      cursor,
      body: {
        protocol: "MPP-Stellar-Channel",
        voucherSigner: "client",
        verifier: "server (Ed25519 against your registered session key, or the on-chain commitment_ed25519_pk)",
        networkPassphrase: opts.config.networkPassphrase,
        channelContract: streamChannelContract(),
        channelId: opts.config.deployment.activeChannelId || "1",
        cursorSource: cursor.cursorSource,
        startSeq: cursor.startSeq,
        startStroops: cursor.startStroops.toString(),
        rateStroopsPerToken: STREAM_RATE_STROOPS_PER_TOKEN.toString(),
        xlmPriceUsd,
        maxTokens: MAX_STREAM_TOKENS,
        commitmentPkHex: verifier ? bytesToHex(verifier) : null,
        sessionRegistrationPath: "/api/mpp/session",
        sessionKey: "ephemeral Ed25519 generated by the client; POST {sessionPkHex} to register it",
        serverCountersign: countersignSeed(cursor.commitmentPkHex) !== null,
        streamPath: "/api/mpp/stream",
        settlePath: "/api/mpp/settle",
      },
    };
  }

  app.get("/api/mpp/session", async (_req, res) => {
    const { body } = await mppSessionInfo();
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(body);
  });

  const SessionRegisterSchema = z.object({ sessionPkHex: z.string().regex(/^[0-9a-fA-F]{64}$/) });

  /** Registers an ephemeral Ed25519 session public key for client-signed vouchers. */
  app.post("/api/mpp/session", rateLimit, async (req, res) => {
    const parsed = SessionRegisterSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "sessionPkHex must be a 32-byte Ed25519 public key (64 hex characters)" });
    }
    const sessionId = registerMppSession(parsed.data.sessionPkHex);
    const { body } = await mppSessionInfo();
    res.setHeader("Cache-Control", "no-store");
    return res.status(201).json({
      ...body,
      sessionId,
      sessionPkHex: parsed.data.sessionPkHex.toLowerCase(),
      sessionExpiresInSec: MPP_SESSION_TTL_MS / 1000,
    });
  });

  const ClientStreamSchema = z.object({
    prompt: z.string().max(500).optional(),
    channelId: z.string().regex(/^\d+$/),
    startSeq: z.number().int().nonnegative(),
    startStroops: z.string().regex(/^\d+$/),
    sessionId: z.string().uuid().optional(),
    vouchers: z
      .array(
        z.object({
          seq: z.number().int().positive(),
          cumulativeStroops: z.string().regex(/^\d+$/),
          signatureHex: z.string().regex(/^[0-9a-fA-F]{128}$/),
        })
      )
      .min(1)
      .max(MAX_STREAM_TOKENS),
  });

  /**
   * Client-signed MPP stream. The client (browser or `parsec pay`) signs one Ed25519 voucher
   * per token with its channel key; this server never holds that key. Each voucher must extend the
   * cursor by exactly one sequence and one token's price and must verify against the channel's
   * on-chain `commitment_ed25519_pk` before the matching token is released. The last verified
   * voucher is what `POST /api/mpp/settle` submits on-chain.
   */
  app.post("/api/mpp/stream", rateLimit, async (req, res) => {
    const parsed = ClientStreamSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid stream payload" });
    }
    const body = parsed.data;
    const channelId = opts.config.deployment.activeChannelId || "1";
    if (body.channelId !== channelId) {
      return res.status(400).json({ error: `Active MPP channel is #${channelId}` });
    }
    const cursor = await loadStreamCursor();
    const startStroops = BigInt(body.startStroops);
    // Replay protection: a batch must start at (or after) every voucher already accepted, so the
    // same signed vouchers can never buy the same tokens twice.
    if (body.startSeq < cursor.startSeq || startStroops < cursor.startStroops) {
      return res.status(409).json({
        error: "Voucher batch starts before the current channel cursor; fetch /api/mpp/session and re-sign",
        startSeq: cursor.startSeq,
        startStroops: cursor.startStroops.toString(),
      });
    }
    const session = body.sessionId ? getMppSession(body.sessionId) : null;
    if (body.sessionId && !session) {
      return res.status(404).json({ error: "Unknown or expired MPP session; POST /api/mpp/session again" });
    }
    const verifierKey = session ? hexToBytes(session.pkHex) : voucherVerifierKey(cursor.commitmentPkHex);
    if (!verifierKey) {
      return res.status(503).json({ error: "Channel commitment key unavailable; register a session key with POST /api/mpp/session" });
    }
    const vouchers: SignedVoucher[] = body.vouchers;
    // Reserve the whole range up front so a concurrent request cannot reuse it.
    const last = vouchers[vouchers.length - 1]!;
    streamSeqBase = Math.max(streamSeqBase, body.startSeq + vouchers.length);
    const reservedStroops = startStroops + STREAM_RATE_STROOPS_PER_TOKEN * BigInt(vouchers.length);
    if (reservedStroops > streamStroopsBase) streamStroopsBase = reservedStroops;

    const xlmPriceUsd = await getMeteringPriceUsd();
    const usdFor = (cumulative: bigint): string | null =>
      xlmPriceUsd === null ? null : ((Number(cumulative - startStroops) / 1e7) * xlmPriceUsd).toFixed(6);
    const checkParams = {
      networkPassphrase: opts.config.networkPassphrase,
      contractId: streamChannelContract(),
      channelId,
      rateStroopsPerToken: STREAM_RATE_STROOPS_PER_TOKEN,
      startSeq: body.startSeq,
      startStroops,
      commitmentPublicKey32: verifierKey,
    };

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.write(
      `event: session\ndata: ${JSON.stringify({
        voucherSigner: "client",
        verifier: "server",
        channelId,
        startSeq: body.startSeq,
        startStroops: body.startStroops,
        cursorSource: cursor.cursorSource,
        commitmentPkHex: bytesToHex(verifierKey),
        xlmPriceUsd,
        rateStroopsPerToken: STREAM_RATE_STROOPS_PER_TOKEN.toString(),
        vouchersReceived: vouchers.length,
        lastOfferedSeq: last.seq,
      })}\n\n`
    );

    let timer: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    // `res` closes on client disconnect; `req` may close as soon as the JSON body is consumed.
    res.on("close", () => {
      closed = true;
      clearInterval(timer);
    });
    // The model writes only after the first voucher checks out, so an unpaid request costs nothing.
    const written = checkStreamVoucher(checkParams, 0, vouchers[0]!).ok
      ? await writeMetered(body.prompt?.trim() || DEFAULT_STREAM_PROMPT, vouchers.length)
      : null;
    if (closed) return;
    const words = written?.words ?? STREAM_WORDS;
    // A model answer ends where it ends: the client pays only for the tokens it received.
    const available = written ? Math.min(written.words.length, vouchers.length) : vouchers.length;
    const textSource = { source: written ? "hosted language model" : FIXED_TEXT_SOURCE, model: written?.model ?? null };
    const intervalMs = opts.streamIntervalMs ?? 24;
    let index = 0;
    let lastVerified: SignedVoucher | null = null;
    const finish = (rejected: { index: number; seq: number; reason: string } | null) => {
      clearInterval(timer);
      if (rejected) {
        res.write(`event: rejected\ndata: ${JSON.stringify(rejected)}\n\n`);
      }
      res.write(
        `event: done\ndata: ${JSON.stringify({
            ...textSource,
          voucherSigner: "client",
          totalTokens: index,
          verifiedVouchers: index,
          finalSeq: lastVerified?.seq ?? body.startSeq,
          cumulativeStroops: lastVerified?.cumulativeStroops ?? body.startStroops,
          streamedStroops: lastVerified ? (BigInt(lastVerified.cumulativeStroops) - startStroops).toString() : "0",
          usdCost: lastVerified ? usdFor(BigInt(lastVerified.cumulativeStroops)) : "0.000000",
          xlmPriceUsd,
          voucherSigHex: lastVerified?.signatureHex ?? "",
        })}\n\n`
      );
      res.end();
    };
    timer = setInterval(() => {
      if (index >= available) {
        finish(null);
        return;
      }
      const voucher = vouchers[index]!;
      const verdict = checkStreamVoucher(checkParams, index, voucher);
      if (!verdict.ok) {
        finish({ index, seq: voucher.seq, reason: verdict.reason });
        return;
      }
      lastVerified = voucher;
      if (session) {
        session.lastSeq = voucher.seq;
        session.lastCumulative = voucher.cumulativeStroops;
        session.lastSigHex = voucher.signatureHex.toLowerCase();
      }
      const token = words[index % words.length] + " ";
      index += 1;
      res.write(
        `data: ${JSON.stringify({
          token,
          seq: voucher.seq,
          tokensStreamed: index,
          cumulativeStroops: voucher.cumulativeStroops,
          usdCost: usdFor(BigInt(voucher.cumulativeStroops)),
          xlmPriceUsd,
          voucherSigHex: voucher.signatureHex,
          verified: true,
        })}\n\n`
      );
    }, intervalMs);
  });

  /** Legacy server-signed stream (kept for older clients and the MCP tool). */
  app.get("/api/mpp/stream", async (req, res) => {
    const prompt = String(req.query.prompt || DEFAULT_STREAM_PROMPT).slice(0, 500);
    const maxTokens = Math.min(Math.max(Number(req.query.maxTokens || 40), 1), 120);
    const intervalMs = opts.streamIntervalMs ?? 24;

    // The configured channel signer; without one, a per-request ephemeral key (its vouchers are
    // metering telemetry only and cannot settle on-chain).
    const channelContract = streamChannelContract();
    const channelId = opts.config.deployment.activeChannelId || "1";
    const rateStroopsPerToken = STREAM_RATE_STROOPS_PER_TOKEN;

    const { cursorSource, commitmentPkHex } = await loadStreamCursor();
    const edSeed = channelSeed(commitmentPkHex) ?? generateEphemeralEd25519Seed();
    const xlmPriceUsd = await getMeteringPriceUsd();

    const session = new StreamSession({
      networkPassphrase: opts.config.networkPassphrase,
      contractId: channelContract,
      channelId: BigInt(channelId),
      rateStroopsPerToken,
      ed25519Seed32: edSeed,
      initialSeq: streamSeqBase,
      initialStroops: streamStroopsBase,
    });
    const startStroops = streamStroopsBase;
    const startSeq = streamSeqBase;

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.write(
      `event: session\ndata: ${JSON.stringify({
        voucherSigner: "server",
        channelId,
        startSeq,
        startStroops: startStroops.toString(),
        cursorSource,
        xlmPriceUsd,
        rateStroopsPerToken: rateStroopsPerToken.toString(),
      })}\n\n`
    );

    const written = await writeMetered(prompt.trim() || DEFAULT_STREAM_PROMPT, maxTokens);
    const words = written?.words ?? STREAM_WORDS;
    const available = written ? Math.min(written.words.length, maxTokens) : maxTokens;
    const textSource = { source: written ? "hosted language model" : FIXED_TEXT_SOURCE, model: written?.model ?? null };

    const usdFor = (cumulative: string): string | null => {
      if (xlmPriceUsd === null) return null;
      const streamed = BigInt(cumulative) - startStroops;
      return ((Number(streamed) / 1e7) * xlmPriceUsd).toFixed(6);
    };

    let emitted = 0;
    const timer = setInterval(() => {
      if (emitted >= available) {
        clearInterval(timer);
        streamSeqBase = Math.max(streamSeqBase, session.seq);
        if (session.cumulativeStroops > streamStroopsBase) {
          streamStroopsBase = session.cumulativeStroops;
        }
        res.write(
          `event: done\ndata: ${JSON.stringify({
            ...textSource,
            totalTokens: emitted,
            finalSeq: session.seq,
            cumulativeStroops: session.cumulativeStroops.toString(),
            streamedStroops: (session.cumulativeStroops - startStroops).toString(),
            usdCost: usdFor(session.cumulativeStroops.toString()),
            xlmPriceUsd,
            voucherSigHex: session.lastVoucherSigHex,
          })}\n\n`
        );
        res.end();
        return;
      }

      const token = words[emitted % words.length] + " ";
      const tick = session.issueNextTokenVoucher(1);
      emitted += 1;

      res.write(
        `data: ${JSON.stringify({
          token,
          seq: tick.seq,
          tokensStreamed: tick.tokensStreamed,
          cumulativeStroops: tick.cumulativeStroops,
          usdCost: usdFor(tick.cumulativeStroops),
          xlmPriceUsd,
          voucherSigHex: tick.voucherSigHex,
          elapsedMs: tick.elapsedMs,
        })}\n\n`
      );
    }, intervalMs);

    req.on("close", () => {
      clearInterval(timer);
    });
  });

  const SettleSchema = z.object({
    channelId: z.string().min(1),
    cumulativeStroops: z.string().regex(/^\d+$/),
    seq: z.number().int().positive(),
    signatureHex: z.string().regex(/^[0-9a-fA-F]{128}$/),
    muxedId: z.string().regex(/^\d+$/).optional(),
    sessionId: z.string().uuid().optional(),
  });

  app.post("/api/mpp/settle", rateLimit, async (req, res) => {
    const parsed = SettleSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid payload" });
    }
    const { sessionId, ...settleParams } = parsed.data;
    let countersigned = false;
    if (sessionId) {
      // Session vouchers are signed with the client's ephemeral key: settle only the exact last
      // voucher this server verified for the session, countersigned with the channel key.
      const session = getMppSession(sessionId);
      if (!session) {
        return res.status(404).json({ error: "Unknown or expired MPP session" });
      }
      if (
        session.lastSeq === null ||
        session.lastSeq !== settleParams.seq ||
        session.lastCumulative !== settleParams.cumulativeStroops ||
        session.lastSigHex !== settleParams.signatureHex.toLowerCase()
      ) {
        return res.status(409).json({
          error: "Only the last voucher verified for this session can be settled",
          lastSeq: session.lastSeq,
          lastCumulativeStroops: session.lastCumulative,
        });
      }
      const cursor = await loadStreamCursor();
      const seed = countersignSeed(cursor.commitmentPkHex);
      if (!seed) {
        return res.status(503).json({
          error:
            "Server countersign unavailable: no key of this server matches the channel's on-chain commitment key",
        });
      }
      const msg = prepareVoucherMessage({
        networkPassphrase: opts.config.networkPassphrase,
        contractId: streamChannelContract(),
        channelId: BigInt(settleParams.channelId),
        cumulativeAmount: BigInt(settleParams.cumulativeStroops),
        seq: settleParams.seq,
      });
      settleParams.signatureHex = bytesToHex(signVoucher(seed, msg));
      countersigned = true;
    }
    try {
      const result = await opts.relay.settleVoucher(settleParams).finally(invalidateState);
      if (sessionId) mppSessions.delete(sessionId);
      counters.settlements += 1;
      if (result.channelTopUp) {
        const t = result.channelTopUp;
        recordSession({
          kind: "channel_top_up",
          label: `top_up (channel #${t.channelId}, shared-demo refill)`,
          function: "top_up",
          contract: opts.config.deployment.contracts.channelId,
          txHash: t.txHash,
          ledger: null,
          cpuInstructions: null,
          detail: `amount_stroops=${t.amountStroops}; remaining_before_stroops=${t.remainingBeforeStroops}; deposit_after_stroops=${t.depositAfterStroops}`,
        });
      }
      recordSession({
        kind: "settle_voucher",
        label: `settle_voucher (seq ${parsed.data.seq}) -> ${result.subAccountW}`,
        function: "settle_voucher",
        contract: opts.config.deployment.contracts.channelId,
        txHash: result.txHash,
        ledger: null,
        cpuInstructions: null,
        detail: `delta_stroops=${result.deltaStroops}; cumulative_stroops=${result.settledStroops}`,
      });
      if (result.reconcileTxHash) {
        recordSession({
          kind: "reconcile",
          label: "reconcile_direct_muxed_deposit (DefaultSplit 70/20/10)",
          function: "reconcile_direct_muxed_deposit",
          contract: opts.config.deployment.contracts.treasuryVaults[0] ?? "",
          txHash: result.reconcileTxHash,
          ledger: null,
          cpuInstructions: null,
          detail: `delta_stroops=${result.deltaStroops}`,
        });
      }
      return res.status(200).json(countersigned ? { ...result, countersignedBy: "server channel key (session voucher verified first)" } : result);
    } catch (err) {
      if (err instanceof ChannelTopUpError) {
        return res.status(409).json({ error: err.message, code: err.code });
      }
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Settlement failed",
      });
    }
  });

  // ------------------------------------------------------------------------------------------
  // x402 v2 paid resource: an autonomous agent pays the independent merchant from the
  // normal-Wasm Parsec x402 vault with a CAP-71 delegated SAC.transfer. The vault's own
  // __check_auth enforces the merchant-only allowlist, the $1/tx and $5/day USD caps (dual-oracle
  // price guard) and debits AgentHot; @x402/stellar verifies and settles on Testnet.
  // ------------------------------------------------------------------------------------------
  let x402Facilitator: ParsecX402Facilitator | null | undefined = opts.x402Facilitator;
  function getX402Facilitator(): ParsecX402Facilitator | null {
    if (x402Facilitator !== undefined) return x402Facilitator;
    x402Facilitator = opts.config.feePayerSecret
      ? createParsecX402Facilitator({
          feePayerSecret: opts.config.feePayerSecret,
          rpcUrl: opts.config.rpcUrl,
          networkPassphrase: opts.config.networkPassphrase,
          // Settlements and relay writes pay from one account, so they share its queue.
          submit: (job) => (opts.relay.withFeePayer ? opts.relay.withFeePayer(job) : job()),
        })
      : null;
    return x402Facilitator;
  }

  const X402Schema = z.object({
    units: z.number().int().min(1).max(X402_MAX_UNITS).optional(),
    prompt: z.string().max(500).optional(),
  });

  /** Sells one x402 resource: challenge, verify, produce the answer, settle. Nothing is charged when `produce` fails. */
  async function sellX402(
    req: Request,
    res: Response,
    offer: { path: string; units: number; description: string; produce: () => Promise<Record<string, unknown>> }
  ) {
    const { xlmSacId, x402VaultId } = opts.config.deployment.contracts;
    const merchant = opts.config.deployment.merchantPublicKey;
    if (!isStellarAddress(merchant) || !xlmSacId) {
      return res.status(503).json({ error: "x402 merchant or XLM SAC is not configured in deployments/testnet.json" });
    }
    const { units, description } = offer;
    const facilitator = getX402Facilitator();
    const requirements = await buildX402Requirements({
      xlmSacId,
      payTo: merchant,
      units,
      facilitatorExtra: facilitator?.getExtra(X402_NETWORK) ?? { areFeesSponsored: true },
      vaultHint: x402VaultId,
    });
    const url = `${requestOrigin(req)}${offer.path}`;
    const challenge402 = (error: string, extra: Record<string, unknown> = {}) => {
      const pr = paymentRequiredFor({ url, description, requirements, error });
      res.setHeader(PAYMENT_REQUIRED_HEADER, pr.header);
      res.setHeader("Cache-Control", "no-store");
      return res.status(402).json({ ...pr.body, ...extra });
    };
    const header = req.header("payment-signature") ?? req.header("x-payment");
    if (!header) return challenge402("PAYMENT-SIGNATURE header is required");
    let payload: ReturnType<typeof decodePaymentSignatureHeader>;
    try {
      payload = decodePaymentSignatureHeader(header);
    } catch {
      return challenge402("Malformed PAYMENT-SIGNATURE header");
    }
    if (!payload?.accepted || !sameRequirements(payload.accepted, requirements)) {
      return challenge402("Payment payload does not match these payment requirements");
    }
    if (!facilitator) {
      return res.status(503).json({ error: "x402 settlement is not configured on this API (PARSEC_FEE_PAYER_SECRET)" });
    }
    const verdict = await facilitator.verify(payload, requirements);
    if (!verdict.isValid) {
      const contractError =
        verdict.invalidReason === "invalid_exact_stellar_payload_simulation_failed"
          ? await facilitator.explainSimulationFailure(payload)
          : null;
      if (contractError) counters.spendBlocks += 1;
      recordSession({
        kind: "x402_blocked",
        label: `x402 payment refused (${contractError?.qualifiedName ?? verdict.invalidReason})`,
        function: "transfer",
        contract: xlmSacId,
        txHash: "",
        ledger: null,
        cpuInstructions: null,
        detail: `payer=${verdict.payer ?? "?"}; amount_stroops=${requirements.amount}; reason=${verdict.invalidReason}`,
      });
      return challenge402(verdict.invalidReason ?? "verification_failed", {
        verify: verdict,
        contractError,
        blockedOnChain: Boolean(contractError && contractError.code > 0),
      });
    }
    let product: Record<string, unknown>;
    try {
      product = await offer.produce();
    } catch (err) {
      return res.status(502).json({ error: `Nothing was charged: ${err instanceof Error ? err.message : "the service failed"}` });
    }
    const before = x402VaultId && opts.relay.getVaultBuckets ? await opts.relay.getVaultBuckets(x402VaultId).catch(() => null) : null;
    const settle = await facilitator.settle(payload, requirements);
    res.setHeader(PAYMENT_RESPONSE_HEADER, encodePaymentResponseHeader(settle));
    if (!settle.success) {
      return challenge402(settle.errorReason ?? "settlement_failed", { settle });
    }
    invalidateState();
    const after = x402VaultId && opts.relay.getVaultBuckets ? await opts.relay.getVaultBuckets(x402VaultId).catch(() => null) : null;
    recordSession({
      kind: "x402_payment",
      label: `x402 payment settled (${requirements.amount} stroops -> merchant)`,
      function: "transfer",
      contract: xlmSacId,
      txHash: settle.transaction,
      ledger: null,
      cpuInstructions: null,
      detail: `payer=${settle.payer ?? verdict.payer}; pay_to=${merchant}; amount_stroops=${requirements.amount}`,
    });
    return res.status(200).json({
      ok: true,
      x402Version: payload.x402Version,
      ...product,
      payment: {
        payer: settle.payer ?? verdict.payer ?? null,
        payTo: merchant,
        asset: requirements.asset,
        amountStroops: requirements.amount,
        network: settle.network,
        txHash: settle.transaction,
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${settle.transaction}`,
      },
      buckets: { before, after },
    });
  }

  const unitPrice = `${Number(X402_UNIT_PRICE_STROOPS) / 1e7} XLM`;
  app.post("/api/x402/agent-service", rateLimit, async (req, res) => {
    const parsed = X402Schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid payload" });
    }
    const units = parsed.data.units ?? 1;
    const prompt = parsed.data.prompt?.trim() || "Summarize the Parsec agent spend firewall";
    return sellX402(req, res, {
      path: "/api/x402/agent-service",
      units,
      description: `Parsec agent service: ${units} unit(s) at ${unitPrice}, x402 exact on ${X402_NETWORK}`,
      produce: async () => {
        const written = await writeMetered(prompt, 60);
        return {
          service: {
            units,
            source: written ? "hosted language model" : FIXED_TEXT_SOURCE,
            model: written?.model ?? null,
            result: written?.words.join(" ") ?? "Parsec caps every agent payment on-chain before the token moves.",
          },
        };
      },
    });
  });

  const PayeeReportSchema = z.object({ address: z.string().trim().refine((a) => StrKey.isValidEd25519PublicKey(a), "address must be a Stellar account (G...)") });

  /** Paid facts about a Stellar account. The live agent buys this before it answers questions about an address. */
  app.post("/api/x402/payee-report", rateLimit, async (req, res) => {
    const parsed = PayeeReportSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid payload" });
    const { address } = parsed.data;
    return sellX402(req, res, {
      path: "/api/x402/payee-report",
      units: 1,
      description: `Report about ${address} from Stellar Testnet: age, balance, activity and warnings. ${unitPrice}, x402 exact on ${X402_NETWORK}`,
      produce: async () => ({ report: await buildPayeeReport({ address, horizonUrl: opts.config.horizonUrl || "https://horizon-testnet.stellar.org" }) }),
    });
  });

  // ------------------------------------------------------------------------------------------
  // Live agent: a language model with a wallet tool. The vault contract judges every payment.
  // ------------------------------------------------------------------------------------------
  let agentRuntime: AgentRuntime | null | undefined = opts.agentRuntime;
  function getAgentRuntime(): AgentRuntime | null {
    if (agentRuntime !== undefined) return agentRuntime;
    const { agentSecret, deployment } = opts.config;
    const model = getHostedModel();
    const { x402VaultId, xlmSacId } = deployment.contracts;
    const facilitator = getX402Facilitator();
    agentRuntime =
      agentSecret && model && x402VaultId && facilitator && isStellarAddress(deployment.merchantPublicKey)
        ? {
            model,
            wallet: createVaultWallet({ agentSecret, vaultId: x402VaultId, xlmSacId, rpcUrl: opts.config.rpcUrl, networkPassphrase: opts.config.networkPassphrase, facilitator }),
          }
        : null;
    return agentRuntime;
  }
  const agentHits = new Map<string, number[]>();
  const agentGlobal: number[] = [];
  let agentAtOnce = 0;
  let agentWalletQueue: Promise<unknown> = Promise.resolve();
  /** One wallet call at a time: two payments signed in the same ledger would race for the same AgentHot balance. */
  const withAgentWallet = <T>(job: () => Promise<T>): Promise<T> => {
    const run = agentWalletQueue.then(job);
    agentWalletQueue = run.catch(() => undefined);
    return run;
  };

  app.get("/api/agent", (_req, res) => {
    const { deployment } = opts.config;
    const attacker = (deployment.proofs?.x402AgentPayment as { blocked?: { attackerPayTo?: { payTo?: string } } } | undefined)?.blocked?.attackerPayTo?.payTo;
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      enabled: getAgentRuntime() !== null,
      vaultId: deployment.contracts.x402VaultId ?? null,
      supplier: deployment.merchantPublicKey ?? null,
      strangerExample: attacker ?? null,
      maxMessageChars: AGENT_MAX_MESSAGE_CHARS,
      maxSubmitXlm: Number(AGENT_MAX_SUBMIT_STROOPS) / 1e7,
      systemPrompt: AGENT_SYSTEM_PROMPT,
    });
  });

  app.post("/api/agent/run", rateLimit, async (req, res) => {
    const parsed = z.object({ message: z.string().trim().min(1).max(AGENT_MAX_MESSAGE_CHARS) }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: `message must be 1 to ${AGENT_MAX_MESSAGE_CHARS} characters` });
    const runtime = getAgentRuntime();
    const { merchantPublicKey, contracts } = opts.config.deployment;
    if (!runtime || !isStellarAddress(merchantPublicKey)) {
      return res.status(503).json({ error: "The live agent is not configured on this API (PARSEC_FEE_PAYER_SECRET)" });
    }
    const now = Date.now();
    const ip = req.ip || "local";
    const recent = (agentHits.get(ip) ?? []).filter((t) => now - t < AGENT_WINDOW_MS);
    while (agentGlobal.length > 0 && now - agentGlobal[0]! > 86_400_000) agentGlobal.shift();
    const refuse = (reason: "visitor" | "day" | "queue", retryAfterSecs: number, error: string) =>
      res.status(429).setHeader("retry-after", String(retryAfterSecs)).json({ error, reason, retryAfterSecs });
    if (recent.length >= AGENT_RUNS_PER_WINDOW) {
      const wait = Math.ceil((recent[0]! + AGENT_WINDOW_MS - now) / 1000);
      return refuse("visitor", wait, `You sent ${AGENT_RUNS_PER_WINDOW} messages in 10 minutes, the limit for one visitor. The next one is free in ${Math.ceil(wait / 60)} min.`);
    }
    if (agentGlobal.length >= AGENT_RUNS_PER_DAY) {
      return refuse("day", Math.ceil((agentGlobal[0]! + 86_400_000 - now) / 1000), "The shared demo agent has used its messages for today. The other demos on this page still run live.");
    }
    if (agentAtOnce >= AGENT_MAX_AT_ONCE) {
      return refuse("queue", AGENT_RETRY_SECS, `Several visitors are using the agent right now. Please try again in ${AGENT_RETRY_SECS} seconds.`);
    }
    agentHits.set(ip, [...recent, now]);
    agentGlobal.push(now);
    const buckets = () =>
      contracts.x402VaultId && opts.relay.getVaultBuckets ? opts.relay.getVaultBuckets(contracts.x402VaultId).catch(() => null) : Promise.resolve(null);
    agentAtOnce += 1;
    const baseUrl = `http://127.0.0.1:${req.socket.localPort}`;
    // The balances around this run's own wallet calls, read while no other run can pay.
    let before: Awaited<ReturnType<typeof buckets>> | undefined;
    let after: typeof before;
    const pays = <T>(job: () => Promise<T>) =>
      withAgentWallet(async () => {
        before ??= await buckets();
        const outcome = await job();
        after = await buckets();
        return outcome;
      });
    const { wallet } = runtime;
    const queuedWallet: AgentWallet = {
      pay: (to, amountStroops) => pays(() => wallet.pay(to, amountStroops)),
      ...(wallet.buyReport ? { buyReport: (address: string, url: string) => pays(() => wallet.buyReport!(address, url)) } : {}),
    };
    try {
      const run = await runAgent({ message: parsed.data.message, supplier: merchantPublicKey, model: runtime.model, wallet: queuedWallet, baseUrl });
      after ??= await buckets();
      const result = { ...run, buckets: { before: before ?? after, after } };
      for (const step of result.steps) {
        const o = step.outcome;
        if (o.status !== "paid" && o.status !== "blocked") continue;
        if (o.status === "blocked") counters.spendBlocks += 1;
        recordSession({
          kind: o.status === "paid" ? "agent_payment" : "agent_blocked",
          label: o.status === "paid" ? `Live agent paid ${step.amountXlm} XLM` : `Live agent refused by the vault (${o.contractError.qualifiedName})`,
          function: "transfer",
          contract: contracts.xlmSacId,
          txHash: o.status === "paid" ? o.txHash : "",
          ledger: null,
          cpuInstructions: null,
          detail: `pay_to=${step.to}; amount_xlm=${step.amountXlm}`,
        });
      }
      if (result.steps.some((s) => s.outcome.status === "paid")) invalidateState();
      return res.status(200).json(result);
    } catch (err) {
      const reason = err instanceof Error ? err.message : "unknown error";
      return res.status(502).json({ error: `The agent run failed: ${reason}` });
    } finally {
      agentAtOnce -= 1;
    }
  });

  // ------------------------------------------------------------------------------------------
  // Self-service vault: the visitor's browser generates an ephemeral ML-DSA-65 guardian, picks
  // USD caps, and signs pq_set_agent_policy + pq_register_token for the deterministic contract ID
  // of its salt. The API checks every signature off-chain before it spends a stroop, then the
  // sponsor deploys a normal-Wasm parsec-treasury instance and submits the signed calls.
  // ------------------------------------------------------------------------------------------
  /** The fee payer that deploys self-service vaults (contract IDs derive from it); null without a configured key. */
  function customVaultDeployer(): string | null {
    try {
      return opts.config.feePayerSecret ? Keypair.fromSecret(opts.config.feePayerSecret).publicKey() : null;
    } catch {
      return null;
    }
  }
  const customVaultHits = new Map<string, number[]>();
  const customVaultGlobal: number[] = [];
  const perIpPerHour = opts.customVaultLimits?.perIpPerHour ?? CUSTOM_VAULT_PER_IP_PER_HOUR;
  const globalPerDay = opts.customVaultLimits?.globalPerDay ?? CUSTOM_VAULT_GLOBAL_PER_DAY;

  app.get("/api/vaults/deploy-custom", (_req, res) => {
    const dep = opts.config.deployment;
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      deployer: customVaultDeployer(),
      networkPassphrase: opts.config.networkPassphrase,
      priceGuardId: dep.contracts.priceGuardId,
      xlmSacId: dep.contracts.xlmSacId,
      treasuryWasmHash: dep.wasmHashes.treasury,
      split: { coldBps: 7000, reserveBps: 2000, hotBps: 1000 },
      guardianAlgorithm: "ml-dsa-65",
      limits: {
        maxPerTxUsd: CUSTOM_VAULT_MAX_PER_TX_USD,
        maxDailyUsd: CUSTOM_VAULT_MAX_DAILY_USD,
        maxAllowlist: CUSTOM_VAULT_MAX_ALLOWLIST,
        perIpPerHour,
        globalPerDay,
      },
      sign: [
        "pq_set_agent_policy(policy) at nonce 0, tag set_agent, payload sha256(AgentPolicy XDR)",
        "pq_register_token(XLM SAC, \"XLM\") at nonce 1, tag reg_token",
      ],
      enabled: Boolean(opts.relay.deployCustomVault && customVaultDeployer() && dep.wasmHashes.treasury),
    });
  });

  const usdNumber = z.number().positive().finite();
  const CustomVaultSchema = z.object({
    saltHex: z.string().regex(/^[0-9a-fA-F]{64}$/),
    contractId: z.string().regex(/^C[A-Z2-7]{55}$/),
    guardianPublicKeyHex: z.string().regex(/^[0-9a-fA-F]{3904}$/),
    perTxUsd: usdNumber.max(CUSTOM_VAULT_MAX_PER_TX_USD),
    dailyUsd: usdNumber.max(CUSTOM_VAULT_MAX_DAILY_USD),
    agent: z.string().regex(/^G[A-Z2-7]{55}$/),
    allowlist: z.array(z.string().regex(/^[GC][A-Z2-7]{55}$/)).min(1).max(CUSTOM_VAULT_MAX_ALLOWLIST),
    expiresAt: z.string().regex(/^\d+$/),
    setAgentSigHex: z.string().regex(/^[0-9a-fA-F]{6618}$/),
    registerTokenSigHex: z.string().regex(/^[0-9a-fA-F]{6618}$/),
  });

  app.post("/api/vaults/deploy-custom", rateLimit, async (req, res) => {
    const parsed = CustomVaultSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid payload", path: parsed.error.issues[0]?.path });
    }
    const body = parsed.data;
    const dep = opts.config.deployment;
    const deployer = customVaultDeployer();
    if (!opts.relay.deployCustomVault || !deployer || !dep.contracts.xlmSacId) {
      return res.status(503).json({ error: "Self-service vault deployment is not configured on this API" });
    }
    if (body.dailyUsd < body.perTxUsd) {
      return res.status(400).json({ error: "dailyUsd must be at least perTxUsd" });
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAt = Number(body.expiresAt);
    if (expiresAt <= nowSec || expiresAt > nowSec + 90 * 86_400) {
      return res.status(400).json({ error: "expiresAt must be within the next 90 days" });
    }
    for (const a of [body.agent, ...body.allowlist]) {
      if (!isStellarAddress(a)) return res.status(400).json({ error: `Invalid Stellar address ${a}` });
    }
    const expected = computeDeployedContractId({
      deployer,
      salt: hexToBytes(body.saltHex),
      networkPassphrase: opts.config.networkPassphrase,
    });
    if (expected !== body.contractId) {
      return res.status(400).json({ error: "contractId does not match the sponsor + salt derivation", expectedContractId: expected });
    }
    const policy = {
      agent: body.agent,
      dailyUsdCapE7: BigInt(Math.round(body.dailyUsd * 1e7)),
      perTxUsdCapE7: BigInt(Math.round(body.perTxUsd * 1e7)),
      minIntervalSecs: 0n,
      allowlist: body.allowlist,
      expiresAt: BigInt(expiresAt),
      revoked: false,
    };
    const pk = hexToBytes(body.guardianPublicKeyHex);
    const msgs = buildCustomVaultGovernanceMessages({
      networkPassphrase: opts.config.networkPassphrase,
      contractId: expected,
      policy,
      xlmSacId: dep.contracts.xlmSacId,
    });
    const sigOk =
      verifyPqAction(hexToBytes(body.setAgentSigHex), pk, "ml-dsa-65", msgs.setAgentMessage) &&
      verifyPqAction(hexToBytes(body.registerTokenSigHex), pk, "ml-dsa-65", msgs.registerTokenMessage);
    if (!sigOk) {
      return res.status(401).json({ error: "ML-DSA-65 signatures do not verify for this vault, policy and nonces" });
    }
    // Rate limits: per IP per hour and a global daily cap protect the sponsor's Testnet balance.
    const now = Date.now();
    const ip = req.ip || "local";
    const ipHits = (customVaultHits.get(ip) ?? []).filter((t) => now - t < 3_600_000);
    while (customVaultGlobal.length && now - customVaultGlobal[0]! >= 86_400_000) customVaultGlobal.shift();
    if (ipHits.length >= perIpPerHour || customVaultGlobal.length >= globalPerDay) {
      return res.status(429).json({ error: "Self-service vault deploy limit reached; try again later", perIpPerHour, globalPerDay });
    }
    ipHits.push(now);
    customVaultHits.set(ip, ipHits);
    customVaultGlobal.push(now);
    try {
      const result = await opts.relay.deployCustomVault({
        saltHex: body.saltHex,
        guardianPkHashHex: bytesToHex(new Uint8Array(sha256(Buffer.from(pk)))),
        guardianPublicKeyHex: body.guardianPublicKeyHex,
        policy: {
          agent: policy.agent,
          dailyUsdCapE7: policy.dailyUsdCapE7,
          perTxUsdCapE7: policy.perTxUsdCapE7,
          allowlist: policy.allowlist,
          expiresAt: policy.expiresAt,
        },
        setAgentSigHex: body.setAgentSigHex,
        registerTokenSigHex: body.registerTokenSigHex,
        expectedContractId: expected,
      });
      for (const t of result.txs) {
        recordSession({
          kind: "custom_vault",
          label: `${t.label} (${result.contractId})`,
          function: t.label.split(" ")[0] ?? "",
          contract: result.contractId,
          txHash: t.txHash,
          ledger: null,
          cpuInstructions: null,
          detail: `per_tx_usd=${body.perTxUsd}; daily_usd=${body.dailyUsd}`,
        });
      }
      return res.status(201).json({ ...result, guardianPkHashHex: bytesToHex(new Uint8Array(sha256(Buffer.from(pk)))), perTxUsd: body.perTxUsd, dailyUsd: body.dailyUsd });
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "Vault deployment failed" });
    }
  });

  app.get("/api/vaults/custom/:contractId", rateLimit, async (req, res) => {
    const contractId = String(req.params.contractId ?? "");
    const agent = String(req.query.agent ?? "");
    const recipient = String(req.query.recipient ?? agent);
    if (!/^C[A-Z2-7]{55}$/.test(contractId) || !isStellarAddress(agent) || !isStellarAddress(recipient)) {
      return res.status(400).json({ error: "Expected /api/vaults/custom/<C...>?agent=<G...>&recipient=<G...>" });
    }
    if (!opts.relay.inspectCustomVault) {
      return res.status(503).json({ error: "Vault inspection is not available on this API" });
    }
    try {
      return res.status(200).json(await opts.relay.inspectCustomVault({ contractId, agent, recipient }));
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "Inspection failed" });
    }
  });

  const DepositSchema = z.object({
    muxedId: z.string().regex(/^\d+$/),
    amountStroops: z.string().regex(/^\d+$/),
  });

  app.post("/api/demo/deposit-muxed", rateLimit, async (req, res) => {
    const parsed = DepositSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid payload" });
    }
    try {
      const result = await opts.relay.depositMuxed(parsed.data).finally(invalidateState);
      recordSession({
        kind: "deposit_muxed",
        label: `deposit_muxed (W... #${parsed.data.muxedId})`,
        function: "deposit_muxed",
        contract: opts.config.deployment.contracts.treasuryVaults[0] ?? "",
        txHash: result.txHash,
        ledger: null,
        cpuInstructions: null,
        detail: `amount_stroops=${parsed.data.amountStroops}; to=${result.subAccountW}`,
      });
      return res.status(200).json(result);
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Deposit failed",
      });
    }
  });

  const RedteamSchema = z.object({
    attack: z.enum([
      "over_usd_cap",
      "unlisted_recipient",
      "stale_oracle",
      "divergent_oracle",
      "locked_vault_agent",
    ]),
  });

  app.post("/api/demo/redteam", rateLimit, async (req, res) => {
    const parsed = RedteamSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid attack type" });
    }
    try {
      return res.status(200).json(await runRedteam(parsed.data.attack as RedteamAttack));
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Red-team simulation failed",
      });
    }
  });

  const SimulateSpendSchema = z.object({
    amountXlm: z.number().finite().gt(0).lte(1_000_000),
    recipient: z
      .string()
      .refine((v) => StrKey.isValidEd25519PublicKey(v) || StrKey.isValidContract(v), {
        message: "recipient must be a valid G... account or C... contract address",
      })
      .optional(),
  });

  app.post("/api/demo/simulate-spend", rateLimit, async (req, res) => {
    const parsed = SimulateSpendSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || "Expected amountXlm in (0, 1000000]",
      });
    }
    try {
      return res.status(200).json(await runSimulateSpend(parsed.data));
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Spend simulation failed",
      });
    }
  });

  // Live on-chain loop: bounded to 0.001..50 XLM so the $1 per-tx cap is reachable from both sides.
  const AgentSpendSchema = z.object({
    amountXlm: z.number().finite().gte(0.001).lte(50),
    recipient: SimulateSpendSchema.shape.recipient,
  });

  app.post("/api/demo/agent-spend", rateLimit, async (req, res) => {
    const parsed = AgentSpendSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || "Expected amountXlm in [0.001, 50]",
      });
    }
    try {
      // A blocked spend is still HTTP 200: `executed: false` carries the exact on-chain error.
      return res.status(200).json(await runExecuteAgentSpend(parsed.data));
    } catch (err) {
      return res.status(err instanceof AgentKeyNotConfiguredError ? 503 : 502).json({
        error: err instanceof Error ? err.message : "Agent spend failed",
      });
    }
  });

  app.post("/api/demo/verify-p30-auth", rateLimit, async (_req, res) => {
    try {
      return res.status(200).json(await runVerifyP30Auth());
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Protocol 30 auth verification failed",
      });
    }
  });

  // Either a caller-supplied guardian signature (self-hosted operators) or `useDemoGuardian`,
  // which asks this API to sign with its server-held fleet guardian (PARSEC_FLEET_GUARDIAN_SEED_HEX).
  const QdaySignedSchema = z.object({
    publicKeyHex: z.string().regex(/^[0-9a-fA-F]{3904}$/),
    signatureHex: z.string().regex(/^[0-9a-fA-F]{6618}$/),
    nonce: z.string().regex(/^\d+$/),
  });
  const QdayDemoSchema = z.object({ useDemoGuardian: z.literal(true) });

  function recordQday(
    result: { txHash: string; cpuInstructions: number; fleetVaultsLocked: number },
    restore: boolean,
    auto = false
  ) {
    const fn = restore ? "restore_fleet_normal" : "activate_fleet_lockdown";
    recordSession({
      kind: fn,
      label: `${fn} (ML-DSA-65${auto ? ", demo auto-restore" : ""})`,
      function: fn,
      contract: opts.config.deployment.contracts.fleetManagerId,
      txHash: result.txHash,
      ledger: null,
      cpuInstructions: result.cpuInstructions || null,
      detail: `vaults_locked=${result.fleetVaultsLocked}`,
    });
    const vaultCount = opts.config.deployment.contracts.treasuryVaults.length;
    webhooks.emit({
      eventType: restore ? "fleet.restored" : "fleet.lockdown_activated",
      source: restore ? "qday-restore" : "qday-lockdown",
      vault: opts.config.deployment.contracts.fleetManagerId,
      vaultName: `Fleet Manager (${vaultCount} vaults)`,
      errorCode: restore ? "NONE" : "#100",
      errorName: restore ? "NONE" : "LockdownError::FleetEmergencyLockdown",
      summary: restore
        ? `Guardian ML-DSA-65 signature restored the normal treasury WASM on all ${vaultCount} fleet vaults.`
        : `Guardian ML-DSA-65 signature activated the CAP-85 kill switch: all ${vaultCount} fleet vaults now reject agent calls with #100.`,
      data: {
        function: fn,
        txHash: result.txHash,
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${result.txHash}`,
        cpuInstructions: result.cpuInstructions,
        fleetVaultsLocked: result.fleetVaultsLocked,
      },
    });
  }

  // Shared-demo safeguard: a lockdown signed with the server-held fleet guardian key
  // (PARSEC_FLEET_GUARDIAN_SEED_HEX) is restored by this server after `autoRestoreLockdownMs`, so a
  // later visitor never lands on a frozen fleet. A lockdown signed with any other guardian key is
  // never touched. The server key only ever signs `fleet_lock` and `fleet_rest`, and it is the
  // guardian of parsec-fleet-manager only: the vault custody guardian is a separate offline key.
  const autoRestoreMs = Math.max(0, opts.autoRestoreLockdownMs ?? 0);
  const serverGuardianSeedHex = opts.config.fleetGuardianSeedHex ?? null;
  let serverGuardianKp: ReturnType<typeof generatePqKeypair> | null = null;
  const serverGuardian = () => {
    if (!serverGuardianSeedHex) return null;
    serverGuardianKp ??= generatePqKeypair("ml-dsa-65", hexToBytes(serverGuardianSeedHex));
    return serverGuardianKp;
  };
  const serverGuardianPublicKeyHex = () => {
    const kp = serverGuardian();
    return kp ? bytesToHex(kp.publicKey) : null;
  };

  /**
   * Signs `fleet_lock` / `fleet_rest` (and nothing else) with the server-held guardian key. Pass
   * an already-read `state` to reuse its fleet nonce instead of a second RPC read.
   */
  async function signWithServerGuardian(
    restore: boolean,
    state?: Record<string, unknown>
  ): Promise<{ publicKeyHex: string; signatureHex: string; nonce: string }> {
    const kp = serverGuardian();
    const fleetManagerId = opts.config.deployment.contracts.fleetManagerId;
    if (!kp) throw new GuardianNotConfiguredError();
    if (!fleetManagerId) throw new Error("PARSEC_FLEET_MANAGER_ID not configured");
    const live = state ?? (await opts.relay.getState());
    const fleet = live.fleet as { pqNonce?: string } | null | undefined;
    const nonce = BigInt(fleet?.pqNonce ?? "0");
    const msg = buildPqActionMessage({
      networkPassphrase: opts.config.networkPassphrase,
      contractId: fleetManagerId,
      actionTag: restore ? "fleet_rest" : "fleet_lock",
      nonce,
      payloadHash: new Uint8Array(sha256(Buffer.from(restore ? "FLEET_RESTORE" : "FLEET_LOCKDOWN", "utf8"))),
    });
    const signed = signPqAction(kp.secretKey, "ml-dsa-65", msg);
    return { publicKeyHex: bytesToHex(kp.publicKey), signatureHex: signed.signatureHex, nonce: nonce.toString() };
  }
  let autoRestore: { timer: ReturnType<typeof setTimeout>; restoreAt: number } | null = null;
  let lastAutoRestore: { at: string; txHash: string | null; error: string | null } | null = null;

  function cancelAutoRestore() {
    if (autoRestore) clearTimeout(autoRestore.timer);
    autoRestore = null;
  }

  // Shared-demo anti-griefing: a `{ useDemoGuardian: true }` lockdown is refused while the fleet
  // is already locked (HTTP 409, the pending auto-restore is left untouched) and for
  // `demoCooldownMs` after any restore completes (HTTP 429), so one visitor cannot keep the
  // shared fleet frozen. Caller-signed lockdowns (self-hosted operators) skip both checks.
  const demoCooldownMs = Math.max(
    0,
    opts.demoLockdownCooldownMs ?? opts.config.demoLockdownCooldownMs ?? DEMO_LOCKDOWN_COOLDOWN_MS
  );
  let lastRestoreCompletedAt: number | null = null;
  let demoLockInFlight = false;

  function markRestoreCompleted() {
    lastRestoreCompletedAt = Date.now();
  }

  function demoCooldownRemainingMs(): number {
    if (demoCooldownMs <= 0 || lastRestoreCompletedAt === null) return 0;
    return Math.max(0, lastRestoreCompletedAt + demoCooldownMs - Date.now());
  }

  const pendingRestoreAt = () => (autoRestore ? new Date(autoRestore.restoreAt).toISOString() : null);

  function autoRestoreStatus() {
    const cooldownMs = demoCooldownRemainingMs();
    return {
      enabled: autoRestoreMs > 0,
      delayMs: autoRestoreMs,
      scheduled: autoRestore !== null,
      restoreAt: pendingRestoreAt(),
      lastRun: lastAutoRestore,
      demoLockdownCooldownMs: demoCooldownMs,
      cooldownActive: cooldownMs > 0,
      cooldownUntil: cooldownMs > 0 ? new Date(Date.now() + cooldownMs).toISOString() : null,
    };
  }

  async function runAutoRestore() {
    autoRestore = null;
    try {
      const fleetManagerId = opts.config.deployment.contracts.fleetManagerId;
      const state = await opts.relay.getState();
      const fleet = state.fleet as { lockdownActive?: boolean; pqNonce?: string } | null | undefined;
      if (!fleetManagerId || !fleet?.lockdownActive) {
        lastAutoRestore = { at: new Date().toISOString(), txHash: null, error: null };
        return;
      }
      const signed = await signWithServerGuardian(true, state);
      const result = await opts.relay.qdayLockdown({ ...signed, restore: true }).finally(invalidateState);
      markRestoreCompleted();
      recordQday(result, true, true);
      lastAutoRestore = { at: new Date().toISOString(), txHash: result.txHash, error: null };
    } catch (err) {
      lastAutoRestore = {
        at: new Date().toISOString(),
        txHash: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Returns the ISO restore time when a server-guardian lockdown is scheduled for auto-restore.
   * An already pending timer is kept as is: a repeated lockdown never pushes `restoreAt` out.
   */
  function maybeScheduleAutoRestore(publicKeyHex: string): string | null {
    const serverPk = serverGuardianPublicKeyHex();
    if (autoRestoreMs <= 0 || !serverPk || publicKeyHex.toLowerCase() !== serverPk) return null;
    if (autoRestore) return pendingRestoreAt();
    const restoreAt = Date.now() + autoRestoreMs;
    const timer = setTimeout(() => void runAutoRestore(), autoRestoreMs);
    // Never keep a process (or a test runner) alive just for the safeguard.
    timer.unref?.();
    autoRestore = { timer, restoreAt };
    return new Date(restoreAt).toISOString();
  }

  type QdayPayload = { publicKeyHex: string; signatureHex: string; nonce: string };
  type QdayResolved =
    | { ok: true; payload: QdayPayload; serverSigned: boolean }
    | { ok: false; status: number; error: string; extra?: Record<string, unknown> };

  /**
   * Resolves the signed guardian payload from the body, or a 400/409/429/503 error. For a demo
   * lockdown it first enforces the cooldown and refuses an already locked fleet.
   */
  async function resolveQdayPayload(body: unknown, restore: boolean): Promise<QdayResolved> {
    if (QdayDemoSchema.safeParse(body).success) {
      if (!serverGuardian()) {
        return {
          ok: false,
          status: 503,
          error: "useDemoGuardian requires PARSEC_FLEET_GUARDIAN_SEED_HEX (or legacy PARSEC_GUARDIAN_SEED_HEX) on this API; send a caller-signed publicKeyHex, signatureHex and nonce instead",
        };
      }
      if (restore) return { ok: true, payload: await signWithServerGuardian(true), serverSigned: true };

      const cooldownMs = demoCooldownRemainingMs();
      if (cooldownMs > 0) {
        const retryAfterSecs = Math.ceil(cooldownMs / 1000);
        return {
          ok: false,
          status: 429,
          error: `The shared demo fleet was restored recently; the demo lockdown can run again in ${retryAfterSecs}s`,
          extra: { code: "LockdownCooldownActive", retryAfterSecs },
        };
      }
      const state = await opts.relay.getState();
      const fleet = state.fleet as { lockdownActive?: boolean } | null | undefined;
      if (fleet?.lockdownActive) {
        return {
          ok: false,
          status: 409,
          error: "Fleet is already in lockdown",
          extra: { code: "FleetAlreadyLocked", restoreAt: pendingRestoreAt() },
        };
      }
      return { ok: true, payload: await signWithServerGuardian(false, state), serverSigned: true };
    }
    const parsed = QdaySignedSchema.safeParse(body);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        error: "Expected { useDemoGuardian: true } or a 1952-byte ML-DSA-65 publicKeyHex, 3309-byte signatureHex, and integer nonce",
      };
    }
    return { ok: true, payload: parsed.data, serverSigned: false };
  }

  function sendQdayError(res: Response, resolved: Extract<QdayResolved, { ok: false }>) {
    const retryAfterSecs = resolved.extra?.retryAfterSecs;
    if (typeof retryAfterSecs === "number") res.setHeader("Retry-After", String(retryAfterSecs));
    return res.status(resolved.status).json({ error: resolved.error, ...resolved.extra });
  }

  async function handleQdayLockdown(req: Request, res: Response) {
    const demo = QdayDemoSchema.safeParse(req.body).success;
    if (demo && demoLockInFlight) {
      // A concurrent demo lockdown is being submitted right now; treat it as already locked.
      return res.status(409).json({
        error: "Fleet is already in lockdown",
        code: "FleetAlreadyLocked",
        restoreAt: pendingRestoreAt(),
      });
    }
    if (demo) demoLockInFlight = true;
    try {
      const resolved = await resolveQdayPayload(req.body, false);
      if (!resolved.ok) return sendQdayError(res, resolved);
      const result = await opts.relay.qdayLockdown({ ...resolved.payload, restore: false }).finally(invalidateState);
      recordQday(result, false);
      const autoRestoreAt = maybeScheduleAutoRestore(resolved.payload.publicKeyHex);
      return res.status(200).json({ ...result, signedBy: resolved.serverSigned ? "server-guardian" : "caller", autoRestoreAt });
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Q-Day lockdown failed",
      });
    } finally {
      if (demo) demoLockInFlight = false;
    }
  }

  async function handleQdayRestore(req: Request, res: Response) {
    try {
      const resolved = await resolveQdayPayload(req.body, true);
      if (!resolved.ok) return sendQdayError(res, resolved);
      const result = await opts.relay.qdayLockdown({ ...resolved.payload, restore: true }).finally(invalidateState);
      cancelAutoRestore();
      markRestoreCompleted();
      recordQday(result, true);
      return res.status(200).json({
        ...result,
        signedBy: resolved.serverSigned ? "server-guardian" : "caller",
        demoLockdownCooldownSecs: Math.ceil(demoCooldownRemainingMs() / 1000),
      });
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Q-Day restore failed",
      });
    }
  }

  app.post("/api/qday/lockdown", rateLimit, handleQdayLockdown);
  app.post("/api/qday/restore", rateLimit, handleQdayRestore);
  // Original paths, kept for existing clients.
  app.post("/api/demo/qday-lockdown", rateLimit, handleQdayLockdown);
  app.post("/api/demo/qday-restore", rateLimit, handleQdayRestore);

  /**
   * Whether the API can sign the shared demo lockdown itself (never exposes a key), plus the key
   * separation between the fleet lockdown guardian (server-held) and the vault custody guardian
   * (offline, never on the hosted API).
   */
  app.get("/api/qday/guardian", (_req, res) => {
    const kp = serverGuardian();
    const dep = opts.config.deployment;
    const pin = (v: string | undefined) => (v && /^[0-9a-fA-F]{64}$/.test(v) ? v.toLowerCase() : null);
    const fleetGuardianPkHashHex = pin(dep.fleetGuardianPkHashHex) ?? (kp ? kp.pkHashHex : null);
    const vaultGuardianPkHashHex = pin(dep.vaultGuardianPkHashHex) ?? pin(dep.guardianPkHashHex);
    const vaultGuardianOnServer = Boolean(opts.config.vaultGuardianSeedHex);
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      serverGuardianConfigured: kp !== null,
      paramSet: kp ? 65 : null,
      pkHashHex: kp ? kp.pkHashHex : null,
      keySeparation:
        fleetGuardianPkHashHex !== null &&
        vaultGuardianPkHashHex !== null &&
        fleetGuardianPkHashHex !== vaultGuardianPkHashHex,
      fleetGuardianPkHashHex,
      vaultGuardianPkHashHex,
      vaultGuardianOnServer,
      scope: ["activate_fleet_lockdown", "restore_fleet_normal"],
      neverSigns: ["pq_rotate_guardian", "pq_withdraw", "propose_fleet_upgrade"],
      autoRestoreMs,
      demoLockdownCooldownMs: demoCooldownMs,
    });
  });
  app.get("/api/demo/qday-auto-restore", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(autoRestoreStatus());
  });

  app.get("/api/webhooks/events", (req, res) => {
    const events = webhooks.list();
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      count: events.length,
      events,
      verification: webhooks.metadata(requestOrigin(req)),
    });
  });

  const WebhookVerifySchema = z.object({
    payloadJson: z.string().min(1).max(65_536),
    signatureHeader: z.string().min(1).max(256),
  });

  app.post("/api/webhooks/verify", rateLimit, (req, res) => {
    const parsed = WebhookVerifySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "Expected { payloadJson: string (max 64 KiB), signatureHeader: \"sha256=<hex>\" }",
      });
    }
    const result = webhooks.signer.verify(parsed.data.payloadJson, parsed.data.signatureHeader);
    return res.status(200).json({ ...result, algorithm: "HMAC-SHA256", header: WEBHOOK_SIGNATURE_HEADER });
  });

  app.post("/api/webhooks/test", rateLimit, async (_req, res) => {
    const xlmPriceUsd = await getMeteringPriceUsd();
    const amountXlm = 20;
    const estimatedUsd = xlmPriceUsd === null ? null : Number((amountXlm * xlmPriceUsd).toFixed(6));
    const event = webhooks.emit({
      eventType: "policy.cap_exceeded",
      source: "test",
      test: true,
      vault: vaultAlphaId(),
      vaultName: VAULT_NAMES[0],
      errorCode: "#13",
      errorName: "TreasuryError::PerTxCapExceeded",
      summary: `Synthetic test alert: an agent spend of ${amountXlm} XLM${
        estimatedUsd === null ? "" : ` (about $${estimatedUsd.toFixed(2)})`
      } exceeds the $1.00 per-transaction cap on Vault Alpha. Nothing was simulated or submitted.`,
      data: { amountXlm, capUsd: 1, xlmPriceUsd, estimatedUsd, synthetic: true },
    });
    res.setHeader(WEBHOOK_SIGNATURE_HEADER, event.signatureHeader);
    return res.status(201).json({ event, verification: webhooks.metadata(requestOrigin(_req)) });
  });

  // Remote Streamable HTTP MCP (stateless JSON-RPC 2.0). Tools run against this process's
  // relay, so they behave exactly like the REST routes (session audit trail and webhooks included).
  function mcpTools(selfOrigin: string): McpToolHandlers {
    const { contracts } = opts.config.deployment;
    const knownVaults = contracts.treasuryVaults.map((contractId, i) => ({
      name: VAULT_NAMES[i] ?? `Vault ${i + 1}`,
      contractId,
    }));
    const publicContracts = {
      priceGuardId: contracts.priceGuardId,
      fleetManagerId: contracts.fleetManagerId,
      channelId: contracts.channelId,
      treasuryVaults: contracts.treasuryVaults,
    };
    return {
      async parsec_network_status() {
        const state = await opts.relay.getState();
        const fleet = state.fleet as { lockdownActive?: boolean } | null | undefined;
        return {
          protocolVersion: 30,
          network: "Stellar Testnet",
          rpcUrl: opts.config.rpcUrl,
          latestLedger: (state.latestLedger as number | null | undefined) ?? null,
          contracts: publicContracts,
          fleetLockdownActive: fleet?.lockdownActive ?? null,
          transport: "streamable-http",
        };
      },
      async parsec_create_muxed_address(args) {
        const wAddress = encodeSubAccountAddress(String(args.contractId), String(args.muxedId));
        const parsed = parseSubAccountAddress(wAddress);
        return { wAddress, contractId: parsed.contractId, muxedId: parsed.muxedId };
      },
      async parsec_decode_muxed_address(args) {
        return decodeSubAccountAddress(String(args.wAddress), knownVaults);
      },
      async parsec_check_price_guard(args) {
        const symbol = String(args.assetSymbol ?? "XLM").toUpperCase();
        let quote: { priceUsd: number; priceE7: string; timestampMedian: string; sourcesUsed: number; spreadBps: number } | null =
          null;
        if (opts.relay.getGuardedPrice) {
          quote = await opts.relay.getGuardedPrice(symbol);
        } else if (symbol === "XLM" || symbol === "USDC") {
          const state = await opts.relay.getState();
          quote = (symbol === "XLM" ? state.priceGuard : state.usdcPriceGuard) as typeof quote;
        }
        if (!quote) throw new Error(`No guarded price available for ${symbol}`);
        return {
          assetSymbol: symbol,
          priceUsd: quote.priceUsd,
          priceE7: quote.priceE7,
          timestampMedian: quote.timestampMedian,
          sourcesUsed: quote.sourcesUsed,
          spreadBps: quote.spreadBps,
          ...(symbol === "USDC" ? { depegHealthy: Math.abs(quote.priceUsd - 1) <= 0.02 } : {}),
        };
      },
      async parsec_stream_mpp_call(args) {
        const prompt = String(args.prompt);
        const maxUsd = Number(args.maxUsd);
        const tokens = typeof args.maxTokens === "number" ? args.maxTokens : 16;
        const challengeRes = await fetch(`${selfOrigin}/api/mpp/inference`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt }),
          signal: AbortSignal.timeout(30_000),
        });
        if (challengeRes.status !== 402) {
          throw new Error(`Expected HTTP 402 challenge, got ${challengeRes.status}`);
        }
        const challenge = (await challengeRes.json()) as { estimatedUsd?: number | null };
        if (challenge.estimatedUsd === null || challenge.estimatedUsd === undefined) {
          throw new Error("The 402 challenge has no live USD estimate; refusing to stream");
        }
        if (challenge.estimatedUsd > maxUsd) {
          throw new Error(`Estimated USD ${challenge.estimatedUsd} exceeds maxUsd ${maxUsd}`);
        }
        const streamRes = await fetch(
          `${selfOrigin}/api/mpp/stream?prompt=${encodeURIComponent(prompt)}&maxTokens=${tokens}`,
          { signal: AbortSignal.timeout(60_000) }
        );
        if (!streamRes.ok) throw new Error(`MPP stream failed with HTTP ${streamRes.status}`);
        const text = await streamRes.text();
        return { challenge, streamedEventsBytes: text.length, maxUsd, ...summarizeMppStream(text) };
      },
      async parsec_simulate_agent_spend(args) {
        return runRedteam((args.attack ?? "over_usd_cap") as RedteamAttack);
      },
      async parsec_simulate_spend(args) {
        const recipient = typeof args.recipient === "string" ? args.recipient : undefined;
        if (recipient && !StrKey.isValidEd25519PublicKey(recipient) && !StrKey.isValidContract(recipient)) {
          throw new Error("recipient must be a valid G... account or C... contract address");
        }
        return runSimulateSpend({ amountXlm: Number(args.amountXlm), ...(recipient ? { recipient } : {}) });
      },
      async parsec_execute_agent_spend(args) {
        const recipient = typeof args.recipient === "string" ? args.recipient : undefined;
        if (recipient && !StrKey.isValidEd25519PublicKey(recipient) && !StrKey.isValidContract(recipient)) {
          throw new Error("recipient must be a valid G... account or C... contract address");
        }
        return runExecuteAgentSpend({ amountXlm: Number(args.amountXlm), ...(recipient ? { recipient } : {}) });
      },
      async parsec_verify_p30_auth() {
        return runVerifyP30Auth();
      },
      async parsec_fleet_status() {
        const state = await opts.relay.getState();
        const vaults = (state.vaults as Array<{ name: string; contractId: string; isLockdownImage: boolean | null }> | undefined) ?? [];
        return {
          status: state.fleet ?? null,
          vaults: vaults.map((v) => ({ name: v.name, contractId: v.contractId, isLockdownImage: v.isLockdownImage })),
        };
      },
    };
  }

  app.get("/mcp", (req, res) => {
    const accept = req.get("accept") ?? "";
    // Streamable HTTP clients open a GET SSE stream only for server-initiated messages; this
    // server is stateless, so those requests get 405 as the specification allows.
    if (/text\/event-stream/i.test(accept) && !/(application\/json|text\/html|\*\/\*)/i.test(accept)) {
      res.setHeader("Allow", "POST");
      return res.status(405).json({ error: "No server-initiated SSE stream. Send JSON-RPC 2.0 requests with POST /mcp." });
    }
    const origin = requestOrigin(req);
    return res.status(200).json({
      server: MCP_SERVER_INFO,
      transport: "streamable-http",
      endpoint: `${origin}/mcp`,
      method: "POST",
      protocolVersions: MCP_HTTP_PROTOCOL_VERSIONS,
      stateless: true,
      capabilities: { tools: { listChanged: false } },
      methods: ["initialize", "notifications/initialized", "ping", "tools/list", "tools/call"],
      tools: mcpToolList(),
      quickTest: `curl -s -X POST ${origin}/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
      clientConfig: { mcpServers: { parsec: { type: "http", url: `${origin}/mcp` } } },
      localStdio: { package: "@parsec/mcp", command: "node packages/mcp/dist/index.js", env: { PARSEC_API_URL: origin } },
    });
  });

  app.post("/mcp", rateLimit, async (req, res) => {
    if (req.body === undefined) {
      return res
        .status(400)
        .json(jsonRpcError(null, JSONRPC_PARSE_ERROR, "Parse error: send a JSON-RPC 2.0 body with Content-Type: application/json"));
    }
    const selfOrigin = `http://127.0.0.1:${req.socket.localPort ?? opts.config.port}`;
    const response = await handleMcpBody(req.body, mcpTools(selfOrigin));
    if (response === null) return res.status(202).end();
    const singleInvalid = !Array.isArray(response) && "error" in response && response.error.code === -32600;
    return res.status(singleInvalid ? 400 : 200).json(response);
  });

  app.delete("/mcp", (_req, res) => {
    res.setHeader("Allow", "GET, POST");
    res.status(405).json({ error: "Stateless MCP server: there is no session to delete." });
  });

  // Live /api/stats telemetry, session heartbeat history and frozen SHA-256 snapshots.
  const liveRuns = new LiveRunsFileCache(opts.config.liveRunsPath);
  const sessionRuns: LiveGuardRun[] = [];
  let sessionRunCounter = 0;
  const snapshots = new SnapshotStore();
  let telemetryCache: { at: number; value: LiveTelemetry } | null = null;
  let ttlCache: { at: number; value: TtlStatus } | null = null;

  async function getTelemetry(errors: string[]): Promise<LiveTelemetry> {
    if (telemetryCache && Date.now() - telemetryCache.at < TELEMETRY_TTL_MS) return telemetryCache.value;
    try {
      let value: LiveTelemetry;
      if (opts.relay.getLiveTelemetry) {
        value = await opts.relay.getLiveTelemetry();
      } else {
        const state = await opts.relay.getState();
        const xlm = state.priceGuard as LiveTelemetry["xlm"] | null | undefined;
        const usdc = state.usdcPriceGuard as (NonNullable<LiveTelemetry["xlm"]> & { depegHealthy?: boolean }) | null | undefined;
        const pick = (q: NonNullable<LiveTelemetry["xlm"]>) => ({
          priceUsd: q.priceUsd,
          priceE7: q.priceE7,
          timestampMedian: String(q.timestampMedian ?? ""),
          sourcesUsed: q.sourcesUsed,
          spreadBps: q.spreadBps,
        });
        value = {
          protocolVersion: (state.protocolVersion as number | undefined) ?? null,
          latestLedger: (state.latestLedger as number | null | undefined) ?? null,
          xlm: xlm ? pick(xlm) : null,
          usdc: usdc ? { ...pick(usdc), depegHealthy: usdc.depegHealthy ?? Math.abs(usdc.priceUsd - 1) <= 0.02 } : null,
        };
      }
      if (value.latestLedger === null) errors.push("telemetry: latest ledger unavailable");
      else telemetryCache = { at: Date.now(), value };
      return value;
    } catch (err) {
      errors.push(`telemetry: ${errText(err)}`);
      return { protocolVersion: null, latestLedger: null, xlm: null, usdc: null };
    }
  }

  async function getTtl(errors: string[]): Promise<TtlStatus | null> {
    if (!opts.relay.getTtlStatus) return null;
    if (ttlCache && Date.now() - ttlCache.at < TTL_STATUS_TTL_MS) return ttlCache.value;
    try {
      const value = await opts.relay.getTtlStatus();
      ttlCache = { at: Date.now(), value };
      return value;
    } catch (err) {
      errors.push(`ttl: ${errText(err)}`);
      return null;
    }
  }

  async function buildStats() {
    const errors: string[] = [];
    const [telemetry, ttl, cursor] = await Promise.all([
      getTelemetry(errors),
      getTtl(errors),
      opts.relay.getChannelCursor().catch((err: unknown) => {
        errors.push(`channel: ${errText(err)}`);
        return null;
      }),
    ]);
    const { contracts } = opts.config.deployment;
    return buildStatsPayload({
      generatedAt: new Date().toISOString(),
      network: opts.config.deployment.network || "testnet",
      telemetry,
      contracts: {
        priceGuardId: contracts.priceGuardId,
        fleetManagerId: contracts.fleetManagerId,
        channelId: contracts.channelId,
        treasuryVaults: contracts.treasuryVaults,
        ...(contracts.redstoneAdapterId ? { redstoneAdapterId: contracts.redstoneAdapterId } : {}),
        ...(contracts.x402VaultId ? { x402VaultId: contracts.x402VaultId } : {}),
        ...(contracts.fleetVaults ? { fleetVaults: contracts.fleetVaults } : {}),
      },
      proofCount: Object.keys(opts.config.deployment.proofs ?? {}).length,
      recorded: liveRuns.load(),
      sessionRuns,
      channel: cursor ? { channelId: opts.config.deployment.activeChannelId || "1", ...cursor } : null,
      sessionSettlements: counters.settlements,
      sessionSpendBlocks: counters.spendBlocks,
      sessionRedteamBlocks: counters.redteamBlocks,
      webhookEvents: webhooks.list().length,
      ttl,
      liveErrors: errors,
    });
  }

  app.get("/api/stats", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(await buildStats());
  });

  app.post("/api/stats/check", rateLimit, async (_req, res) => {
    if (!opts.relay.observeGuard) {
      return res.status(501).json({ error: "This relay does not support live guard checks" });
    }
    try {
      const obs = await opts.relay.observeGuard("api-session");
      sessionRunCounter += 1;
      const run = finalizeLiveGuardRun(obs, sessionRunCounter);
      if (!run.verified) console.error(`[parsec-api] live guard check failed: ${run.passed}/${run.total} checks passed`);
      sessionRuns.unshift(run);
      if (sessionRuns.length > MAX_SESSION_RUNS) sessionRuns.length = MAX_SESSION_RUNS;
      recordSession({
        kind: "guard_check",
        label: `live guard check S${run.run}: ${run.passed}/${run.total} ${run.verified ? "VERIFIED" : "FAILED"}`,
        function: "simulateTransaction",
        contract: vaultAlphaId(),
        txHash: "",
        ledger: run.latestLedger,
        cpuInstructions: null,
        detail: `fingerprint=${run.fingerprint}`,
      });
      const recorded = liveRuns.load().runs.length;
      return res.status(201).json({
        run,
        totals: { recordedRuns: recorded, sessionRuns: sessionRuns.length, totalRuns: recorded + sessionRuns.length },
      });
    } catch (err) {
      return res.status(502).json({ error: errText(err) || "Live guard check failed" });
    }
  });

  app.get("/api/snapshot", async (req, res) => {
    const frozen = snapshots.freeze(await buildStats());
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      sha256: frozen.sha256,
      frozenAt: frozen.frozenAt,
      path: `/api/snapshot/${frozen.sha256}`,
      link: `${requestOrigin(req)}/?view=stats&snapshot=${frozen.sha256}`,
      note: "Frozen in this API process (up to 50 snapshots). Recompute the SHA-256 of the canonical snapshot without its sha256 member to verify it.",
      snapshot: frozen.snapshot,
    });
  });

  app.get("/api/snapshot/:sha256", (req, res) => {
    const sha = String(req.params.sha256 ?? "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha)) {
      return res.status(400).json({ error: "Expected a 64-character hex SHA-256" });
    }
    const found = snapshots.get(sha);
    if (!found) {
      return res.status(404).json({ error: "Snapshot not found in this API process (snapshots are kept in memory)" });
    }
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    return res.status(200).json({ sha256: found.sha256, frozenAt: found.frozenAt, snapshot: found.snapshot });
  });

  // Optional Telegram bot: read-only commands answered from this process's live relay.
  const telegramSender: TelegramSender | null =
    opts.telegramSender !== undefined
      ? opts.telegramSender
      : opts.config.telegramBotToken
        ? new TelegramBotClient(opts.config.telegramBotToken)
        : null;
  const telegramSecret = opts.config.telegramWebhookSecret;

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
    deployment: opts.config.deployment,
    publicOrigin: requestOrigin(req),
    chatType,
    getState: () => opts.relay.getState(),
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

  /** Delivers one reply card; failures are reported, never thrown, so Telegram does not redeliver. */
  async function deliverTelegram(chatId: number | string, reply: TelegramReply): Promise<{ delivered: boolean; deliveryError?: string }> {
    if (!telegramSender) return { delivered: false };
    try {
      await telegramSender.sendMessage(chatId, reply.text, { parseMode: reply.parseMode, replyMarkup: reply.replyMarkup });
      return { delivered: true };
    } catch (err) {
      return { delivered: false, deliveryError: errText(err) };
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
    const indexHtml = path.join(webDistDir, "index.html");
    app.use(express.static(webDistDir, { index: false, maxAge: "1h" }));
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      res.setHeader("Cache-Control", "no-cache");
      return res.sendFile(indexHtml);
    });
  }

  return app;
}
