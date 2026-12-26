import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Express, Request, RequestHandler, Response } from "express";
import { Address, Keypair, StrKey, TransactionBuilder, hash as stellarHash, rpc, scValToNative, xdr, type Transaction } from "@stellar/stellar-sdk";
import { z } from "zod";
import { hexToBytes, readRefusal, withRpcRetry } from "@parsec/sdk";
import type { ApiConfig } from "./config.js";
import type { AuditRecord } from "./discovery.js";
import type { ParsecRelay } from "./relay.js";
import { deriveServerSeed } from "./server-keys.js";
import { CONTRACT_ID } from "./vault-routes.js";
import { isStellarAddress } from "./x402.js";

/**
 * Stops an owner's agents after a few refused payments.
 *
 * A refused transaction leaves no trace in a contract, so no contract can count refusals. An owner
 * may leave their stop card here with the rule "after 3 refused payments in one hour".
 *
 * 1. A card can only stop agents. It moves no funds, changes no limit and starts nothing again.
 * 2. The secret is kept sealed with AES-256-GCM under a key of its own and never leaves in an answer.
 * 3. A refusal counts once, only with the signature of the vault's own agent, and only when the vault
 *    refuses that payment on the ledger's own simulation. A shop holds signed payments of its
 *    customers too, but those are allowed, so they stop nobody.
 */

const HEX_64 = /^[0-9a-fA-F]{64}$/;
const ACCOUNT_ID = /^G[A-Z2-7]{55}$/;
const DEFAULT_THRESHOLD = 3;
const DEFAULT_WINDOW_SECS = 3_600;
const MIN_WINDOW_SECS = 60;
const MAX_WINDOW_SECS = 86_400;
const MAX_THRESHOLD = 20;
const MAX_RULES = 500;
const MAX_SEEN_NONCES = 200;
/** An address that is not approved, too much at once, too much in a day. An old price or a stop says nothing about the agent. */
const COUNTED = new Set([10, 13, 14]);

export interface EncryptedSecret {
  ivHex: string;
  tagHex: string;
  ciphertextHex: string;
}

export function deriveCardWrapKey(feePayerSecret?: string): Buffer {
  if (feePayerSecret && StrKey.isValidEd25519SecretSeed(feePayerSecret)) {
    return Buffer.from(deriveServerSeed(feePayerSecret, "auto-stop-cards"));
  }
  return randomBytes(32);
}

export function wrapCardSecret(secretHex: string, key: Buffer): EncryptedSecret {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(secretHex.toLowerCase(), "utf8"), cipher.final()]);
  return {
    ivHex: iv.toString("hex"),
    tagHex: cipher.getAuthTag().toString("hex"),
    ciphertextHex: ct.toString("hex"),
  };
}

export function unwrapCardSecret(wrapped: EncryptedSecret, key: Buffer): string {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(wrapped.ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(wrapped.tagHex, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(wrapped.ciphertextHex, "hex")), decipher.final()]).toString("utf8");
}

function sha256Hex(value: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export type VerifiedRefusal =
  | {
      ok: true;
      vaultId: string;
      agent: string;
      nonce: string;
      recipient: string | null;
      asset: string | null;
    }
  | { ok: false; reason: string };

/**
 * Cryptographically verifies that `transactionXdr` contains a Soroban authorization entry for
 * `expectedVaultId` carrying a valid Ed25519 signature by `expectedAgent` over the exact
 * `HashIdPreimage::SorobanAuthorization` payload hash.
 */
export function verifySignedAgentRefusal(params: {
  transactionXdr: string;
  networkPassphrase: string;
  expectedVaultId: string;
  expectedAgent: string;
}): VerifiedRefusal {
  const { transactionXdr, networkPassphrase, expectedVaultId, expectedAgent } = params;
  let tx: Transaction;
  try {
    tx = TransactionBuilder.fromXDR(transactionXdr, networkPassphrase) as Transaction;
  } catch {
    return { ok: false, reason: "invalid_xdr" };
  }
  let authEntries: xdr.SorobanAuthorizationEntry[] = [];
  let recipient: string | null = null;
  let asset: string | null = null;
  try {
    const rawOp = tx.operations[0] as unknown as {
      type?: string;
      auth?: xdr.SorobanAuthorizationEntry[];
      func?: { value?: { contractAddress?: xdr.ScAddress; args?: xdr.ScVal[] } };
    };
    if (!rawOp || rawOp.type !== "invokeHostFunction" || !Array.isArray(rawOp.auth) || rawOp.auth.length === 0) {
      return { ok: false, reason: "missing_soroban_auth" };
    }
    authEntries = rawOp.auth;
    if (rawOp.func?.value?.contractAddress) {
      asset = Address.fromScAddress(rawOp.func.value.contractAddress).toString();
    }
    if (rawOp.func?.value?.args && rawOp.func.value.args.length >= 2) {
      recipient = Address.fromScVal(rawOp.func.value.args[1]!).toString();
    }
  } catch {
    return { ok: false, reason: "missing_soroban_auth" };
  }

  const networkId = stellarHash(Buffer.from(networkPassphrase, "utf8"));
  let expectedKey: Keypair;
  try {
    expectedKey = Keypair.fromPublicKey(expectedAgent);
  } catch {
    return { ok: false, reason: "invalid_agent_key" };
  }

  for (const rawEntry of authEntries) {
    // Handle @stellar/stellar-sdk v17 XDR union/struct objects (property or method forms).
    const entry = rawEntry as unknown as {
      credentials: { switch?: () => { name: string }; address?: xdr.SorobanAddressCredentials | (() => xdr.SorobanAddressCredentials); value?: xdr.SorobanAddressCredentials };
      rootInvocation: xdr.SorobanAuthorizedInvocation;
    };
    const creds = entry.credentials;
    const addrCreds = (typeof creds.address === "function" ? creds.address() : creds.address) as
      | {
          address: xdr.ScAddress;
          nonce: xdr.Int64;
          signatureExpirationLedger: number;
          signature: xdr.ScVal;
        }
      | undefined;
    if (!addrCreds || !addrCreds.address) continue;

    let entryAddress: string;
    try {
      entryAddress = Address.fromScAddress(addrCreds.address).toString();
    } catch {
      continue;
    }
    if (entryAddress !== expectedVaultId) continue;

    const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({
        networkId,
        nonce: addrCreds.nonce,
        signatureExpirationLedger: addrCreds.signatureExpirationLedger,
        invocation: entry.rootInvocation,
      })
    );
    const payloadHash = stellarHash(preimage.toXDR());

    let sigItems: unknown;
    try {
      sigItems = scValToNative(addrCreds.signature);
    } catch {
      return { ok: false, reason: "malformed_signature" };
    }
    if (!Array.isArray(sigItems) || sigItems.length === 0) {
      return { ok: false, reason: "unsigned_entry" };
    }

    for (const item of sigItems) {
      const rec = item as { public_key?: Uint8Array | Buffer; signature?: Uint8Array | Buffer } | null;
      if (!rec?.public_key || !rec?.signature) continue;
      const pkBuf = Buffer.from(rec.public_key);
      const sigBuf = Buffer.from(rec.signature);
      if (pkBuf.length !== 32 || sigBuf.length !== 64) continue;
      let signerPub: string;
      try {
        signerPub = StrKey.encodeEd25519PublicKey(pkBuf);
      } catch {
        continue;
      }
      if (signerPub !== expectedAgent) continue;
      if (expectedKey.verify(payloadHash, sigBuf)) {
        return {
          ok: true,
          vaultId: expectedVaultId,
          agent: expectedAgent,
          nonce: addrCreds.nonce.toString(),
          recipient,
          asset,
        };
      }
    }
    return { ok: false, reason: "bad_signature" };
  }

  return { ok: false, reason: "vault_auth_not_found" };
}

export interface AutoStopTriggerInfo {
  triggeredAt: string;
  refusalCount: number;
  txHash: string;
  explorerUrl: string;
}

export interface AutoStopStatus {
  owner: string;
  active: boolean;
  vaultIds: string[];
  threshold: number;
  windowSecs: number;
  recentRefusals: number;
  triggered: AutoStopTriggerInfo | null;
}

interface StoredRule {
  owner: string;
  vaultIds: string[];
  agent: string;
  threshold: number;
  windowSecs: number;
  cardHashHex: string;
  /** Gone as soon as the card is used. */
  encryptedSecret: EncryptedSecret | null;
  refusalTimestamps: number[];
  seenNonces: string[];
  inFlightNonces: Set<string>;
  triggered: AutoStopTriggerInfo | null;
  stopping: boolean;
}

export interface AutoStopWatcherOptions {
  networkPassphrase: string;
  relay: Pick<ParsecRelay, "readStopCard" | "stopByCard">;
  wrapKey: Buffer;
  /** The code with which the vault refuses this signed payment now; null when it does not refuse it. */
  refusalCode: (transactionXdr: string, vaultId: string) => Promise<number | null>;
  onStopped?: (info: { owner: string; txHash: string; count: number; windowSecs: number }) => void;
}

export interface RefusalResult {
  counted: boolean;
  ignoredReason?: string;
  count: number;
  threshold: number;
  triggered: AutoStopTriggerInfo | null;
}

type Failed = { ok: false; statusCode: number; error: string };

export class AutoStopWatcher {
  private readonly rules = new Map<string, StoredRule>();

  constructor(private readonly opts: AutoStopWatcherOptions) {}

  private recent(rule: StoredRule, nowMs: number): number[] {
    return rule.refusalTimestamps.filter((ts) => ts >= nowMs - rule.windowSecs * 1_000);
  }

  public getStatus(owner: string, nowMs = Date.now()): AutoStopStatus | null {
    const rule = this.rules.get(owner);
    if (!rule) return null;
    return {
      owner,
      active: rule.encryptedSecret !== null && rule.triggered === null,
      vaultIds: [...rule.vaultIds],
      threshold: rule.threshold,
      windowSecs: rule.windowSecs,
      recentRefusals: this.recent(rule, nowMs).length,
      triggered: rule.triggered && { ...rule.triggered },
    };
  }

  /** Takes a card in. The same card again only renews the rule, for example with one more wallet; what was counted stays. */
  public async enroll(params: { owner: string; vaultIds: string[]; agent: string; cardSecretHex: string; threshold?: number; windowSecs?: number }): Promise<{ ok: true; status: AutoStopStatus } | Failed> {
    const { owner, vaultIds, agent, cardSecretHex } = params;
    if (!this.opts.relay.readStopCard || !this.opts.relay.stopByCard) return { ok: false, statusCode: 503, error: "Stop cards are not configured on this API" };
    const card = await this.opts.relay.readStopCard(owner);
    if (!card) return { ok: false, statusCode: 404, error: "This address has no stop card on chain" };
    if (card.stoppedAt !== null) return { ok: false, statusCode: 409, error: "This stop card was already used" };
    const cardHashHex = sha256Hex(hexToBytes(cardSecretHex));
    if (!safeHexEqual(card.hashHex.toLowerCase(), cardHashHex)) return { ok: false, statusCode: 403, error: "Card secret does not match the active stop card on chain" };

    const before = this.rules.get(owner);
    const known = before?.cardHashHex === cardHashHex ? before : null;
    if (!before && this.rules.size >= MAX_RULES) return { ok: false, statusCode: 503, error: "This server keeps no more stop cards right now" };
    this.rules.set(owner, {
      owner,
      vaultIds: [...new Set(vaultIds)],
      agent,
      threshold: params.threshold ?? DEFAULT_THRESHOLD,
      windowSecs: params.windowSecs ?? DEFAULT_WINDOW_SECS,
      cardHashHex,
      encryptedSecret: wrapCardSecret(cardSecretHex, this.opts.wrapKey),
      refusalTimestamps: known?.refusalTimestamps ?? [],
      seenNonces: known?.seenNonces ?? [],
      inFlightNonces: known?.inFlightNonces ?? new Set(),
      triggered: null,
      stopping: false,
    });
    return { ok: true, status: this.getStatus(owner)! };
  }

  /** Gives the card back: whoever has its secret may end the rule. */
  public revoke(owner: string, cardSecretHex: string): { ok: true } | Failed {
    const rule = this.rules.get(owner);
    if (!rule) return { ok: false, statusCode: 404, error: "No auto-stop rule is active for this address" };
    if (!safeHexEqual(sha256Hex(hexToBytes(cardSecretHex)), rule.cardHashHex)) return { ok: false, statusCode: 403, error: "Only the card itself ends its rule" };
    this.rules.delete(owner);
    return { ok: true };
  }

  /**
   * Counts a refused payment of `vaultId` for every owner who left a card for it, and uses the card
   * when it is one too many. `refusedWith` is the vault's answer when this server has just seen it itself.
   */
  public async recordSignedRefusal(params: { vaultId: string; transactionXdr: string; owner?: string; refusedWith?: number; nowMs?: number }): Promise<RefusalResult> {
    const { vaultId, nowMs = Date.now() } = params;
    let last: RefusalResult = { counted: false, ignoredReason: "no_rule", count: 0, threshold: 0, triggered: null };
    for (const rule of [...this.rules.values()]) {
      if ((params.owner && rule.owner !== params.owner) || !rule.vaultIds.includes(vaultId)) continue;
      const ignoredReason = await this.ignoredFor(rule, params, nowMs);
      if (!ignoredReason && rule.refusalTimestamps.length >= rule.threshold) await this.stop(rule, nowMs);
      last = { counted: !ignoredReason, ...(ignoredReason ? { ignoredReason } : {}), count: rule.refusalTimestamps.length, threshold: rule.threshold, triggered: rule.triggered && { ...rule.triggered } };
    }
    return last;
  }

  /** Counts the refusal and gives null, or says why it does not count. */
  private async ignoredFor(rule: StoredRule, { vaultId, transactionXdr, refusedWith }: { vaultId: string; transactionXdr: string; refusedWith?: number }, nowMs: number): Promise<string | null> {
    const over = () => !rule.encryptedSecret || rule.triggered !== null || rule.stopping;
    if (over()) return "already_stopped";
    const verified = verifySignedAgentRefusal({ transactionXdr, networkPassphrase: this.opts.networkPassphrase, expectedVaultId: vaultId, expectedAgent: rule.agent });
    if (!verified.ok) return verified.reason;
    const nonce = `${vaultId}:${verified.nonce}`;
    if (rule.seenNonces.includes(nonce) || rule.inFlightNonces.has(nonce)) return "duplicate_nonce";
    // Held in-flight while the simulation runs so concurrent copies count once, without letting
    // allowed payments fill and evict counted refusal nonces.
    rule.inFlightNonces.add(nonce);
    let code: number | null;
    try {
      code = refusedWith ?? (await this.opts.refusalCode(transactionXdr, vaultId));
    } finally {
      rule.inFlightNonces.delete(nonce);
    }
    if (code === null || !COUNTED.has(code)) return "not_refused";
    if (over()) return "already_stopped";
    rule.seenNonces.push(nonce);
    if (rule.seenNonces.length > MAX_SEEN_NONCES) rule.seenNonces.shift();
    rule.refusalTimestamps = [...this.recent(rule, nowMs), nowMs];
    return null;
  }

  private async stop(rule: StoredRule, nowMs: number): Promise<void> {
    if (rule.stopping || !rule.encryptedSecret) return;
    rule.stopping = true;
    try {
      const { txHash, explorerUrl } = await this.opts.relay.stopByCard!(rule.owner, unwrapCardSecret(rule.encryptedSecret, this.opts.wrapKey), rule.vaultIds);
      // The secret is on the ledger now.
      rule.encryptedSecret = null;
      const count = rule.refusalTimestamps.length;
      rule.triggered = { triggeredAt: new Date(nowMs).toISOString(), refusalCount: count, txHash, explorerUrl };
      this.opts.onStopped?.({ owner: rule.owner, txHash, count, windowSecs: rule.windowSecs });
    } finally {
      rule.stopping = false;
    }
  }
}

const EnrollSchema = z.object({
  owner: z.string().refine(isStellarAddress, "owner must be a Stellar address"),
  vaultIds: z.array(z.string().regex(CONTRACT_ID)).min(1).max(10),
  agent: z.string().regex(ACCOUNT_ID),
  cardSecretHex: z.string().regex(HEX_64),
  threshold: z.number().int().min(1).max(MAX_THRESHOLD).optional(),
  windowSecs: z.number().int().min(MIN_WINDOW_SECS).max(MAX_WINDOW_SECS).optional(),
});

const RevokeSchema = z.object({ cardSecretHex: z.string().regex(HEX_64) });

const RefusalReportSchema = z.object({
  vaultId: z.string().regex(CONTRACT_ID),
  transactionXdr: z.string().min(16).max(32_000),
});

export function registerAutoStopRoutes(
  app: Express,
  deps: {
    config: ApiConfig;
    relay: ParsecRelay;
    rateLimit: RequestHandler;
    recordSession: (entry: Omit<AuditRecord, "source" | "timestamp" | "explorerUrl">) => void;
    /** Replaces the simulation on the ledger in tests. */
    refusalCode?: AutoStopWatcherOptions["refusalCode"];
  }
): AutoStopWatcher {
  const { config } = deps;
  const watcher = new AutoStopWatcher({
    networkPassphrase: config.networkPassphrase,
    relay: deps.relay,
    wrapKey: deriveCardWrapKey(config.feePayerSecret || config.local?.feePayerSecret),
    refusalCode:
      deps.refusalCode ??
      (async (transactionXdr, vaultId) => {
        const sim = await withRpcRetry(new rpc.Server(config.rpcUrl)).simulateTransaction(TransactionBuilder.fromXDR(transactionXdr, config.networkPassphrase));
        return rpc.Api.isSimulationError(sim) ? readRefusal(sim.events, vaultId).vaultErrorCode : null;
      }),
    onStopped: ({ owner, txHash, count, windowSecs }) =>
      deps.recordSession({
        kind: "auto_stop",
        label: `Stop card used for ${owner} after ${count} refused payments`,
        function: "stop",
        contract: config.deployment.contracts.stopCardId ?? "",
        txHash,
        ledger: null,
        cpuInstructions: null,
        detail: `owner=${owner}; refused=${count}; window_secs=${windowSecs}`,
      }),
  });

  /** Reads the address in the path, and answers 400 without a valid one. */
  const ownerOf = (req: Request, res: Response): string | null => {
    const owner = String(req.params.owner ?? "");
    res.setHeader("Cache-Control", "no-store");
    if (isStellarAddress(owner)) return owner;
    res.status(400).json({ error: "Expected /api/auto-stop/<C... or G...>" });
    return null;
  };

  app.post("/api/auto-stop", deps.rateLimit, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const parsed = EnrollSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: "Expected owner, vaultIds, agent, cardSecretHex, optional threshold (1-20) and windowSecs (60-86400)" });
    }
    try {
      const result = await watcher.enroll(parsed.data);
      return result.ok ? res.status(201).json(result.status) : res.status(result.statusCode).json({ error: result.error });
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "The stop card could not be read" });
    }
  });

  app.get("/api/auto-stop/:owner", deps.rateLimit, (req, res) => {
    const owner = ownerOf(req, res);
    if (owner) res.status(200).json(watcher.getStatus(owner) ?? { owner, active: false, triggered: null });
  });

  app.delete("/api/auto-stop/:owner", deps.rateLimit, (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    const parsed = RevokeSchema.safeParse(req.body ?? {});
    if (!parsed.success) return void res.status(400).json({ error: "Expected cardSecretHex" });
    const result = watcher.revoke(owner, parsed.data.cardSecretHex);
    res.status(result.ok ? 200 : result.statusCode).json(result.ok ? { owner, revoked: true } : { error: result.error });
  });

  app.post("/api/auto-stop/:owner/refusals", deps.rateLimit, async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    const parsed = RefusalReportSchema.safeParse(req.body ?? {});
    if (!parsed.success) return void res.status(400).json({ error: "Expected vaultId and the signed transactionXdr that the vault refused" });
    try {
      res.status(200).json(await watcher.recordSignedRefusal({ owner, ...parsed.data }));
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : "The refusal could not be checked" });
    }
  });

  return watcher;
}
