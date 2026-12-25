import type { Express, Request, RequestHandler, Response } from "express";
import { type AccountCall } from "@parsec/sdk";
import { Address, xdr } from "@stellar/stellar-sdk";
import { z } from "zod";
import type { ApiConfig } from "./config.js";
import type { AuditRecord } from "./discovery.js";
import { UsageLimit } from "./limits.js";
import type { ParsecRelay } from "./relay.js";
import { CONTRACT_ID } from "./vault-routes.js";

const HOUR_MS = 3_600_000;
/** Each is one transaction of the fee payer, and one gift of test money from Friendbot. */
const OPENINGS = { perVisitor: 9, windowMs: HOUR_MS, perDay: 150 };
const CALLS = { perVisitor: 60, windowMs: HOUR_MS, perDay: 1_500 };
/** Limits, a stop card and the rule they go on: more than that is not one order. */
const MAX_CALLS = 3;

const KEY_HEX = z.string().regex(/^[0-9a-f]{64}$/);
const XDR = z.string().regex(/^[A-Za-z0-9+/=]+$/).max(12_000);
const AUTH = z.array(XDR).min(1).max(12);
const Call = z.object({ contract: z.string().regex(CONTRACT_ID), method: z.string().max(32), args: z.array(XDR).max(5) });
const OpenSchema = z.object({ saltHex: KEY_HEX, ownerKeyHex: KEY_HEX, agentKeyHex: KEY_HEX, auth: AUTH });
const CallSchema = z.object({ calls: z.array(Call).min(1).max(MAX_CALLS), auth: AUTH, probe: z.object({ call: Call, auth: AUTH }).optional() });

/** What an account may do at the fee payer's cost: change its own rules, keep its limits and its card, and pay. */
const ON_ITSELF = new Set(["add_context_rule", "add_policy", "remove_policy", "remove_context_rule"]);
const ON_CARD = new Set(["register", "reopen"]);

const parsed = (c: z.infer<typeof Call>): AccountCall => ({ contract: c.contract, method: c.method, args: c.args.map((a) => xdr.ScVal.fromXDR(a, "base64")) });
const entries = (list: string[]) => list.map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, "base64"));

/** Accounts that somebody made with OpenZeppelin's contracts: opening one to try, and passing on what its keys signed. */
export function registerSmartAccountRoutes(
  app: Express,
  { config, relay, rateLimit, recordSession }: { config: ApiConfig; relay: ParsecRelay; rateLimit: RequestHandler; recordSession: (entry: Omit<AuditRecord, "source" | "timestamp" | "explorerUrl">) => void }
): void {
  const { contracts, wasmHashes, sponsorPublicKey, merchantPublicKey, proofs } = config.deployment;
  const { usdPolicyId, stopCardId, priceGuardId, xlmSacId, usdcSacId, smartAccountVerifierId } = contracts;
  const openings = new UsageLimit(OPENINGS);
  const callsMade = new UsageLimit(CALLS);
  const stranger = (proofs?.x402AgentPayment as { blocked?: { attackerPayTo?: { payTo?: string } } } | undefined)?.blocked?.attackerPayTo?.payTo ?? null;
  const ready = Boolean(relay.callAsSmartAccount && usdPolicyId && stopCardId);

  const usedUp = (req: Request, res: Response, limit: UsageLimit): boolean => {
    const over = limit.take(req.ip || "local");
    if (over) res.status(429).setHeader("retry-after", String(over.retryAfterSecs)).json({ error: "Enough for now; try again later", retryAfterSecs: over.retryAfterSecs });
    return over !== null;
  };

  const mayCall = (accountId: string, c: AccountCall): boolean => {
    if (c.contract === accountId) return ON_ITSELF.has(c.method);
    const about = (i: number) => c.args[i]?.type === "scvAddress" && Address.fromScVal(c.args[i]).toString() === accountId;
    if (c.contract === usdPolicyId) return c.method === "set_terms" && about(2);
    if (c.contract === stopCardId) return ON_CARD.has(c.method) && about(0);
    return (c.contract === xlmSacId || c.contract === usdcSacId) && c.method === "transfer" && about(0);
  };

  /** Everything a program needs to build and sign such a call with `@parsec/sdk`. */
  app.get("/api/smart-accounts", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      enabled: ready,
      canOpen: ready && Boolean(relay.openSmartAccount && smartAccountVerifierId && wasmHashes.smartAccount),
      networkPassphrase: config.networkPassphrase,
      deployer: sponsorPublicKey ?? null,
      verifierId: smartAccountVerifierId ?? null,
      accountWasmHash: wasmHashes.smartAccount ?? null,
      usdPolicyId: usdPolicyId ?? null,
      stopCardId: stopCardId ?? null,
      priceGuardId,
      tokens: [{ code: "XLM", contractId: xlmSacId }, { code: "USDC", contractId: usdcSacId }],
      payee: merchantPublicKey ?? null,
      stranger,
    });
  });

  app.post("/api/smart-accounts", rateLimit, async (req, res) => {
    const body = OpenSchema.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "Expected { saltHex, ownerKeyHex, agentKeyHex, auth: [base64 SorobanAuthorizationEntry] }" });
    if (!relay.openSmartAccount || !ready) return res.status(503).json({ error: "Such accounts are not configured on this API" });
    let auth: xdr.SorobanAuthorizationEntry[];
    try {
      auth = entries(body.data.auth);
    } catch {
      return res.status(400).json({ error: "auth is not a list of SorobanAuthorizationEntry" });
    }
    if (usedUp(req, res, openings)) return;
    try {
      const done = await relay.openSmartAccount({ ...body.data, auth });
      recordSession({ kind: "smart_account", label: "An account from OpenZeppelin's contracts was opened to try Parsec's limits on", function: "run", contract: done.contractId, txHash: done.txHash, ledger: null, cpuInstructions: null, detail: "" });
      return res.status(200).json(done);
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "The account was not opened" });
    }
  });

  app.post("/api/smart-accounts/:accountId/calls", rateLimit, async (req, res) => {
    const accountId = String(req.params.accountId ?? "");
    const body = CallSchema.safeParse(req.body);
    if (!CONTRACT_ID.test(accountId) || !body.success) return res.status(400).json({ error: "Expected /api/smart-accounts/<C...>/calls with { calls: [{ contract, method, args }], auth } in base64 XDR" });
    if (!relay.callAsSmartAccount || !ready) return res.status(503).json({ error: "Such accounts are not configured on this API" });
    let asked: Parameters<NonNullable<ParsecRelay["callAsSmartAccount"]>>[0];
    try {
      const { calls, auth, probe } = body.data;
      asked = { accountId, calls: calls.map(parsed), auth: entries(auth), ...(probe ? { probe: { call: parsed(probe.call), auth: entries(probe.auth) } } : {}) };
    } catch {
      return res.status(400).json({ error: "args or auth is not valid XDR" });
    }
    if (![...asked.calls, ...(asked.probe ? [asked.probe.call] : [])].every((c) => mayCall(accountId, c))) {
      return res.status(403).json({ error: "This API pays only for an account's own rules, limits, stop card and payments in XLM or USDC" });
    }
    if (usedUp(req, res, callsMade)) return;
    try {
      const done = await relay.callAsSmartAccount(asked);
      if (done.txHash) {
        const first = asked.calls[0]!;
        recordSession({
          kind: "smart_account",
          label: done.status === "done" ? "A smart account of somebody else was changed or paid" : "A payment of a smart account was refused",
          function: first.method,
          contract: accountId,
          txHash: done.txHash,
          ledger: done.status === "done" ? done.ledger : null,
          cpuInstructions: null,
          detail: done.status === "done" ? "" : (done.refusal?.qualifiedName ?? ""),
        });
      }
      return res.status(200).json(done);
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "The call did not go through" });
    }
  });
}
