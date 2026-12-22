import fs from "node:fs";
import path from "node:path";
import express, { type Request, type Response, type NextFunction } from "express";
import cors from "cors";
import { z } from "zod";
import { StrKey } from "@stellar/stellar-sdk";
import {
  MCP_HTTP_PROTOCOL_VERSIONS,
  type LiveGuardRun,
  StreamSession,
  decodeSubAccountAddress,
  finalizeLiveGuardRun,
  encodeSubAccountAddress,
  hexToBytes,
  parseSubAccountAddress,
} from "@parsec/sdk";
import type { ApiConfig } from "./config.js";
import type { LiveTelemetry, ParsecRelay, RedteamAttack, RedteamResult, SimulateSpendResult } from "./relay.js";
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
  TELEGRAM_COMMANDS,
  TELEGRAM_SECRET_HEADER,
  TelegramBotClient,
  type TelegramSender,
  type TelegramUpdate,
  buildTelegramReply,
  extractTelegramMessage,
  telegramSecretMatches,
} from "./telegram.js";
import { resolveRequestOrigin, rewriteDocOrigin } from "./origin.js";
import { SWR_CACHE_HEADER, SwrCache } from "./swr-cache.js";

export interface CreateAppOptions {
  config: ApiConfig;
  relay: ParsecRelay;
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
}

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

export function createApp(opts: CreateAppOptions): express.Express {
  const app = express();
  // One TLS-terminating proxy hop (Render, a load balancer) sits in front of the live service.
  app.set("trust proxy", 1);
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
    } catch {
      // Keep the last known live price on transient RPC failures.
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

  const requestOrigin = (req: Request) => resolveRequestOrigin(req);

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

  app.post("/api/mpp/inference", async (req, res) => {
    const authHeader = req.header("authorization") || req.header("x-mpp-voucher");
    if (!authHeader || !authHeader.toLowerCase().includes("stellar")) {
      const { channelId: channelContract, treasuryVaults } = opts.config.deployment.contracts;
      const activeChannelId = opts.config.deployment.activeChannelId || "1";
      const recipientMuxed =
        opts.config.deployment.sampleMuxedAddress || treasuryVaults[0] || channelContract;
      const rateStroopsPerToken = "10000"; // 0.001 XLM per token
      const estimatedTokens = 40;
      const estimatedStroops = BigInt(rateStroopsPerToken) * BigInt(estimatedTokens);
      const xlmPriceUsd = await getMeteringPriceUsd();
      const estimatedUsd =
        xlmPriceUsd === null
          ? null
          : Number(((Number(estimatedStroops) / 1e7) * xlmPriceUsd).toFixed(6));

      res.setHeader(
        "WWW-Authenticate",
        `Payment method="stellar", intent="session", network="testnet", channel="${channelContract}", channelId="${activeChannelId}", recipient="${recipientMuxed}", rateStroops="${rateStroopsPerToken}"`
      );
      return res.status(402).json({
        status: 402,
        error: "Payment Required",
        protocol: "MPP-Stellar-Channel",
        channelContract,
        channelId: activeChannelId,
        recipientMuxed,
        asset: "XLM",
        rateStroopsPerToken,
        estimatedTokens,
        estimatedStroops: estimatedStroops.toString(),
        xlmPriceUsd,
        estimatedUsd,
        streamPath: "/api/mpp/stream",
        settlePath: "/api/mpp/settle",
      });
    }

    return res.status(200).json({
      ok: true,
      prompt: req.body?.prompt ?? "",
      message: "Voucher accepted",
    });
  });

  app.get("/api/mpp/stream", async (req, res) => {
    const prompt = String(req.query.prompt || "Explain Parsec Protocol 30");
    const maxTokens = Math.min(Math.max(Number(req.query.maxTokens || 40), 1), 120);
    const intervalMs = opts.streamIntervalMs ?? 24;

    const edSeed =
      opts.config.mppEd25519SeedHex && opts.config.mppEd25519SeedHex.length === 64
        ? hexToBytes(opts.config.mppEd25519SeedHex)
        : new Uint8Array(32).fill(0x11);

    const channelContract =
      opts.config.deployment.contracts.channelId ||
      "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
    const channelId = opts.config.deployment.activeChannelId || "1";
    const rateStroopsPerToken = 10_000n;

    let cursorSource: "on-chain" | "memory" = "memory";
    try {
      const cursor = await opts.relay.getChannelCursor();
      if (cursor) {
        cursorSource = "on-chain";
        const onChainStroops = BigInt(cursor.settledStroops);
        streamSeqBase = Math.max(streamSeqBase, cursor.lastSeq);
        streamStroopsBase =
          onChainStroops > streamStroopsBase ? onChainStroops : streamStroopsBase;
      }
    } catch {
      // Fall back to the in-memory cursor when RPC is unreachable.
    }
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
        channelId,
        startSeq,
        startStroops: startStroops.toString(),
        cursorSource,
        xlmPriceUsd,
        rateStroopsPerToken: rateStroopsPerToken.toString(),
      })}\n\n`
    );

    const promptWords = prompt.trim().split(/\s+/).filter(Boolean);
    const words = [
      ...STREAM_WORDS,
      "Prompt:",
      ...promptWords,
    ];

    const usdFor = (cumulative: string): string | null => {
      if (xlmPriceUsd === null) return null;
      const streamed = BigInt(cumulative) - startStroops;
      return ((Number(streamed) / 1e7) * xlmPriceUsd).toFixed(6);
    };

    let emitted = 0;
    const timer = setInterval(() => {
      if (emitted >= maxTokens) {
        clearInterval(timer);
        streamSeqBase = Math.max(streamSeqBase, session.seq);
        if (session.cumulativeStroops > streamStroopsBase) {
          streamStroopsBase = session.cumulativeStroops;
        }
        res.write(
          `event: done\ndata: ${JSON.stringify({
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
  });

  app.post("/api/mpp/settle", rateLimit, async (req, res) => {
    const parsed = SettleSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid payload" });
    }
    try {
      const result = await opts.relay.settleVoucher(parsed.data).finally(invalidateState);
      counters.settlements += 1;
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
      return res.status(200).json(result);
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Settlement failed",
      });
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

  app.post("/api/demo/verify-p30-auth", rateLimit, async (_req, res) => {
    try {
      return res.status(200).json(await runVerifyP30Auth());
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Protocol 30 auth verification failed",
      });
    }
  });

  const QdaySchema = z.object({
    publicKeyHex: z.string().regex(/^[0-9a-fA-F]{3904}$/),
    signatureHex: z.string().regex(/^[0-9a-fA-F]{6618}$/),
    nonce: z.string().regex(/^\d+$/),
  });

  function recordQday(result: { txHash: string; cpuInstructions: number; fleetVaultsLocked: number }, restore: boolean) {
    const fn = restore ? "restore_fleet_normal" : "activate_fleet_lockdown";
    recordSession({
      kind: fn,
      label: `${fn} (ML-DSA-65)`,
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

  app.post("/api/demo/qday-lockdown", rateLimit, async (req, res) => {
    const parsed = QdaySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "Expected 1952-byte ML-DSA-65 publicKeyHex, 3309-byte signatureHex, and integer nonce",
      });
    }
    try {
      const result = await opts.relay.qdayLockdown({ ...parsed.data, restore: false }).finally(invalidateState);
      recordQday(result, false);
      return res.status(200).json(result);
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Q-Day lockdown failed",
      });
    }
  });

  app.post("/api/demo/qday-restore", rateLimit, async (req, res) => {
    const parsed = QdaySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "Expected 1952-byte ML-DSA-65 publicKeyHex, 3309-byte signatureHex, and integer nonce",
      });
    }
    try {
      const result = await opts.relay.qdayLockdown({ ...parsed.data, restore: true }).finally(invalidateState);
      recordQday(result, true);
      return res.status(200).json(result);
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Q-Day restore failed",
      });
    }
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
  const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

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

  app.get("/api/telegram/status", (_req, res) => {
    res.status(200).json({
      webhookPath: "/api/telegram/webhook",
      replyDelivery: telegramSender ? "telegram-bot-api" : "dry-run (PARSEC_TELEGRAM_BOT_TOKEN not set)",
      botTokenConfigured: Boolean(telegramSender),
      secretHeader: "X-Telegram-Bot-Api-Secret-Token",
      secretRequired: Boolean(telegramSecret),
      commands: TELEGRAM_COMMANDS,
    });
  });

  app.post("/api/telegram/webhook", rateLimit, async (req, res) => {
    if (telegramSecret && !telegramSecretMatches(telegramSecret, req.get(TELEGRAM_SECRET_HEADER))) {
      return res.status(401).json({ ok: false, error: "Missing or invalid X-Telegram-Bot-Api-Secret-Token header" });
    }
    const update = req.body as TelegramUpdate | undefined;
    if (!update || typeof update !== "object" || Array.isArray(update)) {
      return res.status(400).json({ ok: false, error: "Expected a Telegram Update JSON object" });
    }
    const msg = extractTelegramMessage(update);
    if (!msg) return res.status(200).json({ ok: true, handled: false });

    const reply = await buildTelegramReply(msg.text, {
      deployment: opts.config.deployment,
      publicOrigin: requestOrigin(req),
      getState: () => opts.relay.getState(),
      simulateSpend: (p) => runSimulateSpend(p),
      getStats: () => buildStats(),
      verifyP30Auth: () => runVerifyP30Auth(),
    });
    recordSession({
      kind: "telegram_command",
      label: `telegram ${reply.command ? `/${reply.command}` : "text"}`,
      function: "telegram",
      contract: "",
      txHash: "",
      ledger: null,
      cpuInstructions: null,
      detail: reply.text.split("\n")[0]!.slice(0, 160),
    });

    if (!telegramSender) {
      return res.status(200).json({ ok: true, handled: true, command: reply.command, delivered: false, chatId: msg.chatId, reply: reply.text });
    }
    try {
      await telegramSender.sendMessage(msg.chatId, reply.text);
      return res.status(200).json({ ok: true, handled: true, command: reply.command, delivered: true });
    } catch (err) {
      // Answer 200 so Telegram does not redeliver the same update in a loop.
      return res.status(200).json({ ok: true, handled: true, command: reply.command, delivered: false, deliveryError: errText(err) });
    }
  });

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
