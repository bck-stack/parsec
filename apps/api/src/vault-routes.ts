import type { Express, RequestHandler } from "express";
import { Keypair, hash as sha256 } from "@stellar/stellar-sdk";
import { z } from "zod";
import {
  type VaultAction,
  buildCustomVaultGovernanceMessages,
  buildVaultAction,
  bytesToHex,
  computeDeployedContractId,
  hexToBytes,
  verifyPqAction,
} from "@parsec/sdk";
import type { ApiConfig } from "./config.js";
import type { AuditRecord } from "./discovery.js";
import { CUSTOM_VAULT_DEPOSIT_STROOPS, type ParsecRelay } from "./relay.js";
import { isStellarAddress } from "./x402.js";

/** Caps a visitor may choose for a self-service vault. */
export const CUSTOM_VAULT_MAX_PER_TX_USD = 100;
export const CUSTOM_VAULT_MAX_DAILY_USD = 1_000;
export const CUSTOM_VAULT_MAX_ALLOWLIST = 5;
const DEPLOYS_PER_IP_PER_HOUR = 3;
const DEPLOYS_PER_DAY = 40;
/** Guardian orders (freeze, limits, withdrawals) are paid by the sponsor too, about 0.02 XLM each. */
const ACTIONS_PER_IP_PER_HOUR = 30;
const ACTIONS_PER_DAY = 400;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export const CONTRACT_ID = /^C[A-Z2-7]{55}$/;
const ACCOUNT_ID = /^G[A-Z2-7]{55}$/;
const ANY_ADDRESS = /^[GC][A-Z2-7]{55}$/;
const ML_DSA_65_PUBLIC_KEY_HEX = /^[0-9a-fA-F]{3904}$/;
const ML_DSA_65_SIGNATURE_HEX = /^[0-9a-fA-F]{6618}$/;

export interface VaultRouteDeps {
  config: ApiConfig;
  relay: ParsecRelay;
  rateLimit: RequestHandler;
  limits?: { perIpPerHour?: number; globalPerDay?: number };
  recordSession: (entry: Omit<AuditRecord, "source" | "timestamp" | "explorerUrl">) => void;
}

/** Counts what one visitor used in the last hour and everyone together in the last day. */
function usage(perIpPerHour: number, perDay: number) {
  const byIp = new Map<string, number[]>();
  let all: number[] = [];
  return (ip: string): boolean => {
    const now = Date.now();
    const mine = (byIp.get(ip) ?? []).filter((t) => now - t < HOUR_MS);
    all = all.filter((t) => now - t < DAY_MS);
    if (mine.length >= perIpPerHour || all.length >= perDay) return false;
    byIp.set(ip, [...mine, now]);
    all.push(now);
    return true;
  };
}

const usd = z.number().positive().finite();
const LimitsShape = {
  perTxUsd: usd.max(CUSTOM_VAULT_MAX_PER_TX_USD),
  dailyUsd: usd.max(CUSTOM_VAULT_MAX_DAILY_USD),
  agent: z.string().regex(ACCOUNT_ID),
  allowlist: z.array(z.string().regex(ANY_ADDRESS)).min(1).max(CUSTOM_VAULT_MAX_ALLOWLIST),
  expiresAt: z.string().regex(/^\d+$/),
};
const DeploySchema = z.object({
  saltHex: z.string().regex(/^[0-9a-fA-F]{64}$/),
  contractId: z.string().regex(CONTRACT_ID),
  guardianPublicKeyHex: z.string().regex(ML_DSA_65_PUBLIC_KEY_HEX),
  ...LimitsShape,
  setAgentSigHex: z.string().regex(ML_DSA_65_SIGNATURE_HEX),
  registerTokenSigHex: z.string().regex(ML_DSA_65_SIGNATURE_HEX),
});
const ActionSchema = z.object({
  nonce: z.string().regex(/^\d{1,18}$/),
  guardianPublicKeyHex: z.string().regex(ML_DSA_65_PUBLIC_KEY_HEX),
  signatureHex: z.string().regex(ML_DSA_65_SIGNATURE_HEX),
  action: z.discriminatedUnion("type", [
    z.object({ type: z.literal("freeze") }),
    z.object({ type: z.literal("unfreeze") }),
    z.object({ type: z.literal("set_limits"), ...LimitsShape }),
    z.object({
      type: z.literal("withdraw"),
      to: z.string().regex(ANY_ADDRESS),
      bucket: z.enum(["ColdPq", "AgentHot"]),
      amountStroops: z.string().regex(/^[1-9]\d{0,17}$/),
    }),
  ]),
});
type Limits = z.infer<z.ZodObject<typeof LimitsShape>>;

const pkHashHex = (pk: Uint8Array) => bytesToHex(new Uint8Array(sha256(Buffer.from(pk))));

/** Why these limits cannot be used, or null. */
function limitsProblem(l: Limits): string | null {
  if (l.dailyUsd < l.perTxUsd) return "dailyUsd must be at least perTxUsd";
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = Number(l.expiresAt);
  if (expiresAt <= nowSec || expiresAt > nowSec + 90 * 86_400) return "expiresAt must be within the next 90 days";
  const bad = [l.agent, ...l.allowlist].find((a) => !isStellarAddress(a));
  return bad ? `Invalid Stellar address ${bad}` : null;
}

const policyOf = (l: Limits) => ({
  agent: l.agent,
  dailyUsdCapE7: BigInt(Math.round(l.dailyUsd * 1e7)),
  perTxUsdCapE7: BigInt(Math.round(l.perTxUsd * 1e7)),
  minIntervalSecs: 0n,
  allowlist: l.allowlist,
  expiresAt: BigInt(l.expiresAt),
  revoked: false,
  keySigns: true,
});

/**
 * Self-service vaults. The visitor's browser makes an ML-DSA-65 guardian key, picks USD limits and
 * signs `pq_set_agent_policy` and `pq_register_token` for the contract ID that its salt produces.
 * After the deploy the same key orders freezes, new limits and withdrawals. Every signature is
 * checked here before the sponsor spends a stroop, and again by the contract. The guardian's secret
 * key never reaches this API.
 */
export function registerVaultRoutes(app: Express, deps: VaultRouteDeps): void {
  const { config, relay, rateLimit, recordSession } = deps;
  const { deployment, networkPassphrase } = config;
  const { priceGuardId, xlmSacId } = deployment.contracts;
  const perIpPerHour = deps.limits?.perIpPerHour ?? DEPLOYS_PER_IP_PER_HOUR;
  const globalPerDay = deps.limits?.globalPerDay ?? DEPLOYS_PER_DAY;
  const mayDeploy = usage(perIpPerHour, globalPerDay);
  const mayAct = usage(ACTIONS_PER_IP_PER_HOUR, ACTIONS_PER_DAY);

  /** The fee payer that deploys self-service vaults (contract IDs derive from it); null when there is none. */
  const deployer = ((): string | null => {
    try {
      const secret = config.feePayerSecret || config.local?.feePayerSecret;
      return secret ? Keypair.fromSecret(secret).publicKey() : null;
    } catch {
      return null;
    }
  })();

  app.get("/api/vaults/deploy-custom", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      deployer,
      networkPassphrase,
      priceGuardId,
      xlmSacId,
      treasuryWasmHash: deployment.wasmHashes.treasury,
      split: { coldBps: 7000, reserveBps: 2000, hotBps: 1000 },
      depositStroops: CUSTOM_VAULT_DEPOSIT_STROOPS.toString(),
      guardianAlgorithm: "ml-dsa-65",
      limits: { maxPerTxUsd: CUSTOM_VAULT_MAX_PER_TX_USD, maxDailyUsd: CUSTOM_VAULT_MAX_DAILY_USD, maxAllowlist: CUSTOM_VAULT_MAX_ALLOWLIST, perIpPerHour, globalPerDay },
      sign: [
        "pq_set_agent_policy(policy) at nonce 0, tag set_agent, payload sha256(AgentPolicy XDR)",
        "pq_register_token(XLM SAC, \"XLM\") at nonce 1, tag reg_token",
      ],
      enabled: Boolean(relay.deployCustomVault && deployer && deployment.wasmHashes.treasury),
    });
  });

  app.post("/api/vaults/deploy-custom", rateLimit, async (req, res) => {
    const parsed = DeploySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid payload", path: parsed.error.issues[0]?.path });
    }
    const body = parsed.data;
    if (!relay.deployCustomVault || !deployer || !xlmSacId) {
      return res.status(503).json({ error: "Self-service vault deployment is not configured on this API" });
    }
    const problem = limitsProblem(body);
    if (problem) return res.status(400).json({ error: problem });
    const expected = computeDeployedContractId({ deployer, salt: hexToBytes(body.saltHex), networkPassphrase });
    if (expected !== body.contractId) {
      return res.status(400).json({ error: "contractId does not match the sponsor + salt derivation", expectedContractId: expected });
    }
    const policy = policyOf(body);
    const pk = hexToBytes(body.guardianPublicKeyHex);
    const msgs = buildCustomVaultGovernanceMessages({ networkPassphrase, contractId: expected, policy, xlmSacId });
    const sigOk =
      verifyPqAction(hexToBytes(body.setAgentSigHex), pk, "ml-dsa-65", msgs.setAgentMessage) &&
      verifyPqAction(hexToBytes(body.registerTokenSigHex), pk, "ml-dsa-65", msgs.registerTokenMessage);
    if (!sigOk) return res.status(401).json({ error: "ML-DSA-65 signatures do not verify for this vault, policy and nonces" });
    if (!mayDeploy(req.ip || "local")) {
      return res.status(429).json({ error: "Self-service vault deploy limit reached; try again later", perIpPerHour, globalPerDay });
    }
    try {
      const result = await relay.deployCustomVault({
        saltHex: body.saltHex,
        guardianPkHashHex: pkHashHex(pk),
        guardianPublicKeyHex: body.guardianPublicKeyHex,
        policy,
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
      return res.status(201).json({ ...result, guardianPkHashHex: pkHashHex(pk), perTxUsd: body.perTxUsd, dailyUsd: body.dailyUsd });
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "Vault deployment failed" });
    }
  });

  /** One order by the vault's owner: freeze, unfreeze, new limits for an agent, or a withdrawal. */
  app.post("/api/vaults/custom/:contractId/actions", rateLimit, async (req, res) => {
    const contractId = String(req.params.contractId ?? "");
    const parsed = ActionSchema.safeParse(req.body);
    if (!CONTRACT_ID.test(contractId) || !parsed.success) {
      const issue = parsed.success ? undefined : parsed.error.issues[0];
      return res.status(400).json({ error: issue?.message ?? "Expected /api/vaults/custom/<C...>/actions", path: issue?.path });
    }
    if (!relay.submitVaultAction || !relay.readVaultGuardian || !deployer) {
      return res.status(503).json({ error: "Vault actions are not configured on this API" });
    }
    const { action: wanted, nonce, guardianPublicKeyHex, signatureHex } = parsed.data;
    let action: VaultAction;
    if (wanted.type === "set_limits") {
      const problem = limitsProblem(wanted);
      if (problem) return res.status(400).json({ error: problem });
      action = { type: "set_limits", policy: policyOf(wanted) };
    } else if (wanted.type === "withdraw") {
      if (!isStellarAddress(wanted.to)) return res.status(400).json({ error: `Invalid Stellar address ${wanted.to}` });
      action = { type: "withdraw", to: wanted.to, tokenId: xlmSacId, bucket: wanted.bucket, amountStroops: BigInt(wanted.amountStroops) };
    } else {
      action = wanted;
    }
    const pk = hexToBytes(guardianPublicKeyHex);
    const call = buildVaultAction({ networkPassphrase, contractId, nonce: BigInt(nonce), action });
    if (!verifyPqAction(hexToBytes(signatureHex), pk, "ml-dsa-65", call.message)) {
      return res.status(401).json({ error: "The ML-DSA-65 signature does not verify for this vault, action and nonce" });
    }
    try {
      const guardian = await relay.readVaultGuardian(contractId);
      if (!guardian) return res.status(404).json({ error: "That contract is not a Parsec vault" });
      if (guardian.pkHashHex !== pkHashHex(pk)) return res.status(403).json({ error: "That key is not the guardian of this vault" });
      if (guardian.nonce !== nonce) return res.status(409).json({ error: "This vault has moved on to another nonce", nonce: guardian.nonce });
      if (!mayAct(req.ip || "local")) return res.status(429).json({ error: "Vault action limit reached; try again later" });
      const done = await relay.submitVaultAction({ contractId, call, nonce: BigInt(nonce), publicKey: pk, signature: hexToBytes(signatureHex) });
      recordSession({
        kind: "custom_vault",
        label: `${call.method} (${contractId})`,
        function: call.method,
        contract: contractId,
        txHash: done.txHash,
        ledger: null,
        cpuInstructions: done.cpuInstructions,
        detail: `nonce=${nonce}; signed by the visitor's ML-DSA-65 key`,
      });
      return res.status(200).json({ ...done, method: call.method, nextNonce: String(BigInt(nonce) + 1n) });
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "The vault refused the action" });
    }
  });

  app.get("/api/vaults/custom/:contractId", rateLimit, async (req, res) => {
    const contractId = String(req.params.contractId ?? "");
    const agent = String(req.query.agent ?? "");
    const recipient = String(req.query.recipient ?? agent);
    if (!CONTRACT_ID.test(contractId) || !isStellarAddress(agent) || !isStellarAddress(recipient)) {
      return res.status(400).json({ error: "Expected /api/vaults/custom/<C...>?agent=<G...>&recipient=<G...>" });
    }
    if (!relay.inspectCustomVault) return res.status(503).json({ error: "Vault inspection is not available on this API" });
    try {
      return res.status(200).json(await relay.inspectCustomVault({ contractId, agent, recipient }));
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "Inspection failed" });
    }
  });
}
