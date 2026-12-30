import type { Express } from "express";
import { randomUUID } from "node:crypto";
import {
  type SignedVoucher,
  StreamSession,
  bytesToHex,
  checkStreamVoucher,
  ed25519PublicKeyFromSeed,
  generateEphemeralEd25519Seed,
  hexToBytes,
  parseVoucherAuthorization,
  prepareVoucherMessage,
  signVoucher,
  verifyVoucherSignature,
} from "@parsec/sdk";
import { z } from "zod";
import { type ServerContext, errText } from "./context.js";
import { CHANNEL_TOP_UP_STROOPS, ChannelTopUpError } from "./relay.js";
import { selectChannelSeed } from "./server-keys.js";

/** Upper bound on client-signed vouchers (one per token) accepted by `POST /api/mpp/stream`. */
const MAX_STREAM_TOKENS = 120;
export const INFERENCE_MODE = "Metered Token Stream (HTTP 402 Pay-Per-Token)";
/** `source` of an answer the hosted model did not write. */
export const FIXED_TEXT_SOURCE = "fixed text (the hosted model was unavailable)";
const DEFAULT_STREAM_PROMPT = "What does Parsec protect an AI agent's wallet against?";
const STREAM_RATE_STROOPS_PER_TOKEN = 10_000n;
const MPP_SESSION_TTL_MS = 30 * 60_000;
const MAX_MPP_SESSIONS = 1_000;
/** Open vouchers worth this much, 1 XLM, are collected once their session has gone quiet. */
const COLLECT_FROM_STROOPS = 10_000_000n;
const QUIET_MS = 60_000;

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

/** Text that is paid for token by token: one signed voucher each, settled in one transaction on `parsec-channel`. */
export function registerMppRoutes(app: Express, ctx: ServerContext, options: { streamIntervalMs?: number } = {}): void {
  const { config, relay, rateLimit, recordSession, invalidateState, counters, getMeteringPriceUsd, writeMetered } = ctx;

  // Monotonic voucher cursor for this server process. It is always reconciled against the
  // live on-chain `parsec-channel` cursor (`last_seq`, `settled_amount`) before streaming,
  // so restarts or out-of-band settlements never produce a stale (rejected) sequence.
  let streamSeqBase = 0;
  let streamStroopsBase = 0n;
  let reservedAt = 0;
  /** Vouchers up to here are accepted, so nobody can use them again. */
  function reserve(seq: number, cumulative: bigint) {
    if (seq > streamSeqBase) streamSeqBase = seq;
    if (cumulative > streamStroopsBase) streamStroopsBase = cumulative;
    reservedAt = Date.now();
  }

  /**
   * HTTP 402 pay-per-token gate. Without a voucher it answers `402 Payment Required` with a
   * `WWW-Authenticate: Stellar-MPP ...` challenge. With `Authorization: Stellar-Voucher <payload>`
   * (JSON or base64 JSON: `channelId`, `cumulativeStroops`, `seq`, `sigHex`) it verifies the
   * Ed25519 signature against the live channel's `commitment_ed25519_pk` exactly as
   * `settle_voucher` would, requires a fresh (monotonic) `seq` and amount within the deposit,
   * then releases as many tokens as the voucher pays for. A hosted language model writes the text;
   * when it is unavailable the answer is a fixed text and `source` says so.
   */
  app.post("/api/mpp/inference", rateLimit, async (req, res) => {
    const { channelId: channelContract, treasuryVaults } = config.deployment.contracts;
    const activeChannelId = config.deployment.activeChannelId || "1";
    const recipientMuxed = config.deployment.sampleMuxedAddress || treasuryVaults[0] || channelContract;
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
      networkPassphrase: config.networkPassphrase,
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
    const currentSeq = Math.max(cursor.startSeq, streamSeqBase);
    const currentStroops = cursor.startStroops > streamStroopsBase ? cursor.startStroops : streamStroopsBase;
    const fresh = { startSeq: currentSeq, startStroops: currentStroops.toString() };
    if (voucher.seq <= currentSeq || cumulative <= currentStroops) {
      return challenge(402, "Voucher already spent: sign a new voucher with a higher seq and cumulative amount", "stale", fresh);
    }
    if (cursor.depositStroops !== null && cumulative > cursor.depositStroops) {
      return challenge(402, "Voucher exceeds the channel deposit", "deposit", {
        ...fresh,
        depositStroops: cursor.depositStroops.toString(),
      });
    }
    const tokensPaid = (cumulative - currentStroops) / STREAM_RATE_STROOPS_PER_TOKEN;
    if (tokensPaid < 1n) {
      return challenge(402, `Voucher pays for less than one token (${rateStroopsPerToken} stroops)`, "underpaid", fresh);
    }
    if (tokensPaid > BigInt(MAX_STREAM_TOKENS)) {
      return challenge(402, `Voucher pays for more than ${MAX_STREAM_TOKENS} tokens; sign a smaller amount`, "overpaid", fresh);
    }

    // Accept: advance the process cursor so the same voucher can never buy tokens twice.
    reserve(voucher.seq, cumulative);
    if (inferenceSession) {
      inferenceSession.lastSeq = voucher.seq;
      inferenceSession.lastCumulative = voucher.cumulativeStroops;
      inferenceSession.lastSigHex = voucher.sigHex.toLowerCase();
      inferenceSession.usedAt = Date.now();
    }
    const count = Number(tokensPaid);
    const prompt = typeof req.body?.prompt === "string" ? req.body.prompt.slice(0, 500) : "";
    // The voucher already paid for `count` tokens, so a shorter answer is replaced by the fixed text.
    const written = await writeMetered(prompt.trim() || DEFAULT_STREAM_PROMPT, count, { fill: true });
    const answer = written && written.words.length === count ? written : null;
    const tokens = answer?.words ?? Array.from({ length: count }, (_, i) => STREAM_WORDS[i % STREAM_WORDS.length]!);
    const paidStroops = cumulative - currentStroops;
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
    config.deployment.contracts.channelId ||
    "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

  /**
   * Merges the live on-chain channel cursor into the process cursor so a new stream always starts
   * after the last settled voucher and after every voucher this process already accepted. Vouchers
   * that nobody settled while their session lived are given up: the ledger's cursor counts again.
   */
  async function loadStreamCursor(): Promise<{
    cursorSource: "on-chain" | "memory";
    startSeq: number;
    startStroops: bigint;
    commitmentPkHex: string | null;
    depositStroops: bigint | null;
    settledStroops: bigint | null;
  }> {
    let cursorSource: "on-chain" | "memory" = "memory";
    let commitmentPkHex: string | null = null;
    let depositStroops: bigint | null = null;
    let settledStroops: bigint | null = null;
    try {
      const cursor = await relay.getChannelCursor();
      if (cursor) {
        cursorSource = "on-chain";
        commitmentPkHex = cursor.commitmentPkHex ?? null;
        depositStroops = /^\d+$/.test(cursor.depositStroops) ? BigInt(cursor.depositStroops) : null;
        const onChainStroops = BigInt(cursor.settledStroops);
        settledStroops = onChainStroops;
        const givenUp = Date.now() - reservedAt > MPP_SESSION_TTL_MS;
        if (givenUp || cursor.lastSeq > streamSeqBase) streamSeqBase = cursor.lastSeq;
        if (givenUp || onChainStroops > streamStroopsBase) streamStroopsBase = onChainStroops;
      }
    } catch (err) {
      // Fall back to the in-memory cursor when RPC is unreachable.
      console.warn(`[parsec-api] channel cursor read failed: ${errText(err)}`);
    }
    return { cursorSource, startSeq: streamSeqBase, startStroops: streamStroopsBase, commitmentPkHex, depositStroops, settledStroops };
  }

  /** The channel signer seed: `PARSEC_MPP_ED25519_SEED_HEX` or the key derived from the server secret, whichever the channel commits to. */
  function channelSeed(commitmentPkHex: string | null): Uint8Array | null {
    const { mppEd25519SeedHex, feePayerSecret } = config;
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
    /** When the last voucher of this session was verified. */
    usedAt: number;
  }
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
    mppSessions.set(id, { pkHex: pkHex.toLowerCase(), createdAt: now, lastSeq: null, lastCumulative: null, lastSigHex: null, usedAt: now });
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
        networkPassphrase: config.networkPassphrase,
        channelContract: streamChannelContract(),
        channelId: config.deployment.activeChannelId || "1",
        cursorSource: cursor.cursorSource,
        startSeq: cursor.startSeq,
        startStroops: cursor.startStroops.toString(),
        rateStroopsPerToken: STREAM_RATE_STROOPS_PER_TOKEN.toString(),
        xlmPriceUsd,
        maxTokens: MAX_STREAM_TOKENS,
        commitmentPkHex: verifier ? bytesToHex(verifier) : null,
        sessionRegistrationPath: "/api/mpp/session",
        sessionKey: "ephemeral Ed25519 generated by the client; POST {sessionPkHex} to register it",
        serverCountersign: channelSeed(cursor.commitmentPkHex) !== null,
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
   * per token with a session key that this server never holds. Each voucher must extend the
   * cursor by exactly one sequence and one token's price and must verify against that key,
   * or against the channel's on-chain `commitment_ed25519_pk` for its holder, before the matching
   * token is released. The last verified voucher is what `POST /api/mpp/settle` submits on-chain.
   */
  app.post("/api/mpp/stream", rateLimit, async (req, res) => {
    const parsed = ClientStreamSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid stream payload" });
    }
    const body = parsed.data;
    const channelId = config.deployment.activeChannelId || "1";
    if (body.channelId !== channelId) {
      return res.status(400).json({ error: `Active MPP channel is #${channelId}` });
    }
    const xlmPriceUsd = await getMeteringPriceUsd();
    const cursor = await loadStreamCursor();
    const startStroops = BigInt(body.startStroops);
    // Nothing below awaits before the range is reserved, so two requests cannot take the same one.
    // A batch must start at (or after) every voucher already accepted: the same signed vouchers never
    // buy the same tokens twice.
    if (body.startSeq < streamSeqBase || startStroops < streamStroopsBase) {
      return res.status(409).json({
        error: "Voucher batch starts before the current channel cursor; fetch /api/mpp/session and re-sign",
        startSeq: streamSeqBase,
        startStroops: streamStroopsBase.toString(),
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
    const last = vouchers[vouchers.length - 1]!;
    const usdFor = (cumulative: bigint): string | null =>
      xlmPriceUsd === null ? null : ((Number(cumulative - startStroops) / 1e7) * xlmPriceUsd).toFixed(6);
    const checkParams = {
      networkPassphrase: config.networkPassphrase,
      contractId: streamChannelContract(),
      channelId,
      rateStroopsPerToken: STREAM_RATE_STROOPS_PER_TOKEN,
      startSeq: body.startSeq,
      startStroops,
      commitmentPublicKey32: verifierKey,
    };
    // Every signature is checked before anything is reserved. Otherwise a batch of made-up vouchers
    // would move the cursor and turn away the visitor who signed the next real one.
    let paid = 0;
    let refused: { index: number; seq: number; reason: string } | null = null;
    while (paid < vouchers.length && !refused) {
      const verdict = checkStreamVoucher(checkParams, paid, vouchers[paid]!);
      if (verdict.ok) paid += 1;
      else refused = { index: paid, seq: vouchers[paid]!.seq, reason: verdict.reason };
    }
    const reserved = startStroops + STREAM_RATE_STROOPS_PER_TOKEN * BigInt(paid);
    if (paid > 0) {
      if (cursor.depositStroops !== null && reserved > cursor.depositStroops + CHANNEL_TOP_UP_STROOPS) {
        collectAbandoned();
        return res.status(409).json({ error: "The open vouchers use up the deposit of this channel. They are being collected; try again in a minute." });
      }
      reserve(body.startSeq + paid, reserved);
      if (cursor.settledStroops !== null && reserved - cursor.settledStroops >= COLLECT_FROM_STROOPS) collectAbandoned();
    }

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
    // The model writes only for vouchers that check out, so an unpaid request costs nothing.
    const written = paid > 0 ? await writeMetered(body.prompt?.trim() || DEFAULT_STREAM_PROMPT, paid) : null;
    if (closed) return;
    const words = written?.words ?? STREAM_WORDS;
    // A model answer ends where it ends: the client pays only for the tokens it received.
    const available = written ? Math.min(written.words.length, paid) : paid;
    const textSource = { source: written ? "hosted language model" : FIXED_TEXT_SOURCE, model: written?.model ?? null };
    const intervalMs = options.streamIntervalMs ?? 24;
    let index = 0;
    let lastVerified: SignedVoucher | null = null;
    const finish = (rejected: { index: number; seq: number; reason: string } | null) => {
      clearInterval(timer);
      // Vouchers for tokens that were not delivered are worth nothing, so the next stream may use their range.
      if (streamSeqBase === body.startSeq + paid && lastVerified) {
        streamSeqBase = lastVerified.seq;
        streamStroopsBase = BigInt(lastVerified.cumulativeStroops);
      }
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
        finish(index === paid ? refused : null);
        return;
      }
      const voucher = vouchers[index]!;
      lastVerified = voucher;
      if (session) {
        session.lastSeq = voucher.seq;
        session.lastCumulative = voucher.cumulativeStroops;
        session.lastSigHex = voucher.signatureHex.toLowerCase();
        session.usedAt = Date.now();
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
  app.get("/api/mpp/stream", rateLimit, async (req, res) => {
    const prompt = String(req.query.prompt || DEFAULT_STREAM_PROMPT).slice(0, 500);
    const maxTokens = Math.min(Math.max(Number(req.query.maxTokens || 40), 1), 120);
    const intervalMs = options.streamIntervalMs ?? 24;

    // The configured channel signer; without one, a per-request ephemeral key (its vouchers are
    // metering telemetry only and cannot settle on-chain).
    const channelContract = streamChannelContract();
    const channelId = config.deployment.activeChannelId || "1";
    const rateStroopsPerToken = STREAM_RATE_STROOPS_PER_TOKEN;

    const { cursorSource, commitmentPkHex } = await loadStreamCursor();
    const edSeed = channelSeed(commitmentPkHex) ?? generateEphemeralEd25519Seed();
    const xlmPriceUsd = await getMeteringPriceUsd();

    const session = new StreamSession({
      networkPassphrase: config.networkPassphrase,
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
        reserve(session.seq, session.cumulativeStroops);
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

  /** The channel key's signature over a voucher this server verified; null when it does not hold that key. */
  async function countersign(channelId: string, seq: number, cumulativeStroops: string): Promise<string | null> {
    const { commitmentPkHex } = await loadStreamCursor();
    const seed = channelSeed(commitmentPkHex);
    if (!seed) return null;
    const msg = prepareVoucherMessage({
      networkPassphrase: config.networkPassphrase,
      contractId: streamChannelContract(),
      channelId: BigInt(channelId),
      cumulativeAmount: BigInt(cumulativeStroops),
      seq,
    });
    return bytesToHex(signVoucher(seed, msg));
  }

  let collecting = false;
  /**
   * Settles the highest voucher of a session that has gone quiet. It covers every earlier one too, so
   * visitors who leave without settling do not use up the channel's deposit for the next ones.
   */
  function collectAbandoned(): void {
    const quiet = [...mppSessions].filter(([, s]) => s.lastSeq !== null && Date.now() - s.usedAt > QUIET_MS).sort(([, a], [, b]) => b.lastSeq! - a.lastSeq!);
    const [id, session] = quiet[0] ?? [];
    if (!id || !session || collecting) return;
    collecting = true;
    mppSessions.delete(id);
    const channelId = config.deployment.activeChannelId || "1";
    void (async () => {
      const signatureHex = await countersign(channelId, session.lastSeq!, session.lastCumulative!);
      if (signatureHex) await relay.settleVoucher({ channelId, seq: session.lastSeq!, cumulativeStroops: session.lastCumulative!, signatureHex }).finally(invalidateState);
    })()
      .catch((err: unknown) => console.warn(`[parsec-api] open vouchers could not be collected: ${errText(err)}`))
      .finally(() => {
        collecting = false;
      });
  }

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
      const signature = await countersign(settleParams.channelId, settleParams.seq, settleParams.cumulativeStroops);
      if (!signature) {
        return res.status(503).json({
          error:
            "Server countersign unavailable: no key of this server matches the channel's on-chain commitment key",
        });
      }
      settleParams.signatureHex = signature;
      countersigned = true;
    }
    try {
      const result = await relay.settleVoucher(settleParams).finally(invalidateState);
      if (sessionId) mppSessions.delete(sessionId);
      counters.settlements += 1;
      if (result.channelTopUp) {
        const t = result.channelTopUp;
        recordSession({
          kind: "channel_top_up",
          label: `top_up (channel #${t.channelId}, shared-demo refill)`,
          function: "top_up",
          contract: config.deployment.contracts.channelId,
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
        contract: config.deployment.contracts.channelId,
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
          contract: config.deployment.contracts.treasuryVaults[0] ?? "",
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
}
