import type { Express, Request, RequestHandler, Response } from "express";
import { Keypair, hash as sha256 } from "@stellar/stellar-sdk";
import { z } from "zod";
import {
  type VaultAction,
  type VaultActionCall,
  buildOpeningOrders,
  buildSwitchAction,
  buildVaultAction,
  bytesToHex,
  computeDeployedContractId,
  hexToBytes,
  payeeOrders,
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
const DEPLOYS_PER_IP_PER_HOUR = 5;
const DEPLOYS_PER_DAY = 60;
/** 20 test XLM each, from the same sponsor that opens the wallets. */
const TOP_UPS_PER_IP_PER_HOUR = 3;
const TOP_UPS_PER_DAY = 60;
/** Guardian orders (freeze, limits, withdrawals) are paid by the sponsor too, about 0.02 XLM each. */
const ACTIONS_PER_IP_PER_HOUR = 30;
const ACTIONS_PER_DAY = 400;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export const CONTRACT_ID = /^C[A-Z2-7]{55}$/;
const ACCOUNT_ID = /^G[A-Z2-7]{55}$/;
const ANY_ADDRESS = /^[GC][A-Z2-7]{55}$/;
/** An account, a contract, or one sub-account of an account. */
const PAYEE = /^(?:[GC][A-Z2-7]{55}|M[A-Z2-7]{68})$/;
const SALT_HEX = /^[0-9a-fA-F]{64}$/;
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
  saltHex: z.string().regex(SALT_HEX),
  /** The visitor's switch. With a salt it is new and opens together with the wallet. */
  killSwitch: z.object({ contractId: z.string().regex(CONTRACT_ID), saltHex: z.string().regex(SALT_HEX).optional() }),
  contractId: z.string().regex(CONTRACT_ID),
  guardianPublicKeyHex: z.string().regex(ML_DSA_65_PUBLIC_KEY_HEX),
  ...LimitsShape,
  allowlist: z.array(z.string().regex(PAYEE)).min(1).max(CUSTOM_VAULT_MAX_ALLOWLIST),
  /** One signature per order of `buildOpeningOrders`, for the nonces from 0. */
  signatures: z.array(z.string().regex(ML_DSA_65_SIGNATURE_HEX)).min(1).max(4 + CUSTOM_VAULT_MAX_ALLOWLIST),
});
const STROOPS = z.string().regex(/^[1-9]\d{0,17}$/);
const ASSET = z.enum(["XLM", "USDC"]).default("XLM");
const signedOrder = <T extends z.ZodType>(action: T) =>
  z.object({
    nonce: z.string().regex(/^\d{1,18}$/),
    guardianPublicKeyHex: z.string().regex(ML_DSA_65_PUBLIC_KEY_HEX),
    signatureHex: z.string().regex(ML_DSA_65_SIGNATURE_HEX),
    action,
  });
const ActionSchema = signedOrder(
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("freeze") }),
    z.object({ type: z.literal("unfreeze") }),
    z.object({ type: z.literal("set_limits"), ...LimitsShape }),
    z.object({ type: z.literal("withdraw"), to: z.string().regex(ANY_ADDRESS), bucket: z.enum(["ColdPq", "AgentHot"]), asset: ASSET, amountStroops: STROOPS }),
    z.object({
      type: z.literal("set_payee_ids"),
      agent: z.string().regex(ACCOUNT_ID),
      payee: z.string().regex(ANY_ADDRESS),
      ids: z.array(z.string().regex(/^\d{1,20}$/)).max(CUSTOM_VAULT_MAX_ALLOWLIST),
    }),
    z.object({
      type: z.literal("approve_payment"),
      agent: z.string().regex(ACCOUNT_ID),
      to: z.string().regex(PAYEE),
      asset: ASSET,
      amountStroops: STROOPS,
      validUntil: z.string().regex(/^\d{1,12}$/),
    }),
    z.object({ type: z.literal("follow_switch"), killSwitch: z.string().regex(CONTRACT_ID).nullable() }),
  ])
);
const SwitchActionSchema = signedOrder(z.object({ type: z.enum(["freeze_all", "resume_all"]) }));
type SignedOrder = z.infer<typeof ActionSchema> | z.infer<typeof SwitchActionSchema>;
type Limits = z.infer<z.ZodObject<typeof LimitsShape>>;

const pkHashHex = (pk: Uint8Array) => bytesToHex(new Uint8Array(sha256(Buffer.from(pk))));

/** Why these limits cannot be used, or null. */
function limitsProblem(l: Limits): string | null {
  if (l.dailyUsd < l.perTxUsd) return "dailyUsd must be at least perTxUsd";
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = Number(l.expiresAt);
  if (expiresAt <= nowSec || expiresAt > nowSec + 90 * 86_400) return "expiresAt must be within the next 90 days";
  if (!isStellarAddress(l.agent)) return `Invalid Stellar address ${l.agent}`;
  try {
    payeeOrders("", l.allowlist);
  } catch (e) {
    return (e as Error).message;
  }
  return null;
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
 * Self-service wallets. The visitor's browser makes an ML-DSA-65 key, picks dollar limits and signs
 * the opening orders for the contract IDs its salts produce. The same key later freezes, limits,
 * approves and empties each wallet, and turns the one switch that all of them follow. Every
 * signature is checked here before the sponsor spends a stroop, and again by the contract. The
 * secret key never reaches this API.
 */
export function registerVaultRoutes(app: Express, deps: VaultRouteDeps): void {
  const { config, relay, rateLimit, recordSession } = deps;
  const { deployment, networkPassphrase } = config;
  const { priceGuardId, xlmSacId, usdcSacId, batchId } = deployment.contracts;
  const tokenIds = { XLM: xlmSacId, USDC: usdcSacId };
  const perIpPerHour = deps.limits?.perIpPerHour ?? DEPLOYS_PER_IP_PER_HOUR;
  const globalPerDay = deps.limits?.globalPerDay ?? DEPLOYS_PER_DAY;
  const mayDeploy = usage(perIpPerHour, globalPerDay);
  const mayTopUp = usage(TOP_UPS_PER_IP_PER_HOUR, TOP_UPS_PER_DAY);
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

  const canOpen = Boolean(relay.openWallet && relay.readSwitch && deployer && xlmSacId && batchId && deployment.wasmHashes.treasury && deployment.wasmHashes.killSwitch);
  const openingOrders = (contractId: string, policy: ReturnType<typeof policyOf>) =>
    buildOpeningOrders({
      networkPassphrase,
      contractId,
      policy,
      tokens: [
        { tokenId: xlmSacId, symbol: "XLM" },
        { tokenId: usdcSacId, symbol: "USDC" },
      ],
      reconciler: deployer!,
    });
  const record = (contract: string, method: string, tx: { txHash: string; cpuInstructions?: number }, detail: string) =>
    recordSession({
      kind: "custom_vault",
      label: `${method} (${contract})`,
      function: method,
      contract,
      txHash: tx.txHash,
      ledger: null,
      cpuInstructions: tx.cpuInstructions ?? null,
      detail,
    });

  app.get("/api/vaults/deploy-custom", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      deployer,
      networkPassphrase,
      priceGuardId,
      xlmSacId,
      usdcSacId,
      treasuryWasmHash: deployment.wasmHashes.treasury,
      killSwitchWasmHash: deployment.wasmHashes.killSwitch,
      split: { coldBps: 7000, reserveBps: 2000, hotBps: 1000 },
      depositStroops: CUSTOM_VAULT_DEPOSIT_STROOPS.toString(),
      guardianAlgorithm: "ml-dsa-65",
      limits: { maxPerTxUsd: CUSTOM_VAULT_MAX_PER_TX_USD, maxDailyUsd: CUSTOM_VAULT_MAX_DAILY_USD, maxAllowlist: CUSTOM_VAULT_MAX_ALLOWLIST, perIpPerHour, globalPerDay },
      sign: "buildOpeningOrders of @parsec/sdk: the agent's policy, XLM, USDC, who counts plain transfers, and any sub-account rules, at the nonces from 0",
      enabled: canOpen,
    });
  });

  app.post("/api/vaults/deploy-custom", rateLimit, async (req, res) => {
    const parsed = DeploySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid payload", path: parsed.error.issues[0]?.path });
    }
    const body = parsed.data;
    if (!canOpen) return res.status(503).json({ error: "Self-service wallets are not configured on this API" });
    const problem = limitsProblem(body);
    if (problem) return res.status(400).json({ error: problem });
    const idFor = (saltHex: string) => computeDeployedContractId({ deployer: deployer!, salt: hexToBytes(saltHex), networkPassphrase });
    const { killSwitch } = body;
    if (idFor(body.saltHex) !== body.contractId || (killSwitch.saltHex && idFor(killSwitch.saltHex) !== killSwitch.contractId)) {
      return res.status(400).json({ error: "A contract ID does not match the sponsor and its salt", expectedContractId: idFor(body.saltHex) });
    }
    const pk = hexToBytes(body.guardianPublicKeyHex);
    const orders = openingOrders(body.contractId, policyOf(body));
    const sigOk = body.signatures.length === orders.length && orders.every((o, i) => verifyPqAction(hexToBytes(body.signatures[i]!), pk, "ml-dsa-65", o.message));
    if (!sigOk) return res.status(401).json({ error: "ML-DSA-65 signatures do not verify for this wallet, policy and nonces" });
    try {
      if (!killSwitch.saltHex) {
        const existing = await relay.readSwitch!(killSwitch.contractId);
        if (existing?.pkHashHex !== pkHashHex(pk)) return res.status(403).json({ error: "That kill switch does not belong to this key" });
      }
      if (!mayDeploy(req.ip || "local")) {
        return res.status(429).json({ error: "Wallet limit reached; try again later", perIpPerHour, globalPerDay });
      }
      const result = await relay.openWallet!({
        contractId: body.contractId,
        saltHex: body.saltHex,
        guardianPublicKey: pk,
        killSwitch,
        orders: orders.map((call, i) => ({ call, signature: hexToBytes(body.signatures[i]!) })),
      });
      for (const t of result.txs) record(result.contractId, "run", t, `per_tx_usd=${body.perTxUsd}; daily_usd=${body.dailyUsd}; kill_switch=${result.killSwitchId}`);
      return res.status(201).json({ ...result, guardianPkHashHex: pkHashHex(pk), nextNonce: String(orders.length), perTxUsd: body.perTxUsd, dailyUsd: body.dailyUsd });
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "The wallet could not be opened" });
    }
  });

  /** Checks one signed order against the contract it is for, then submits it. */
  async function submitOrder(
    req: Request,
    res: Response,
    order: SignedOrder,
    contractId: string,
    call: VaultActionCall,
    readOwner: (id: string) => Promise<{ pkHashHex: string; nonce: string } | null>
  ) {
    const pk = hexToBytes(order.guardianPublicKeyHex);
    const signature = hexToBytes(order.signatureHex);
    if (!verifyPqAction(signature, pk, "ml-dsa-65", call.message)) {
      return res.status(401).json({ error: "The ML-DSA-65 signature does not verify for this contract, action and nonce" });
    }
    try {
      const owner = await readOwner(contractId);
      if (!owner) return res.status(404).json({ error: "That contract is not a Parsec contract" });
      if (owner.pkHashHex !== pkHashHex(pk)) return res.status(403).json({ error: "That key does not own this contract" });
      if (owner.nonce !== order.nonce) return res.status(409).json({ error: "This contract has moved on to another nonce", nonce: owner.nonce });
      if (!mayAct(req.ip || "local")) return res.status(429).json({ error: "Order limit reached; try again later" });
      const nonce = BigInt(order.nonce);
      const done = await relay.submitVaultAction!({ contractId, call, nonce, publicKey: pk, signature });
      record(contractId, call.method, done, `nonce=${nonce}; signed by the visitor's ML-DSA-65 key`);
      return res.status(200).json({ ...done, method: call.method, nextNonce: String(nonce + 1n) });
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "The contract refused the order" });
    }
  }

  /** One order by the owner of a wallet. */
  app.post("/api/vaults/custom/:contractId/actions", rateLimit, async (req, res) => {
    const contractId = String(req.params.contractId ?? "");
    const parsed = ActionSchema.safeParse(req.body);
    if (!CONTRACT_ID.test(contractId) || !parsed.success) {
      const issue = parsed.success ? undefined : parsed.error.issues[0];
      return res.status(400).json({ error: issue?.message ?? "Expected /api/vaults/custom/<C...>/actions", path: issue?.path });
    }
    if (!relay.submitVaultAction || !relay.readVaultGuardian || !deployer) {
      return res.status(503).json({ error: "Wallet orders are not configured on this API" });
    }
    const { action: wanted } = parsed.data;
    let action: VaultAction;
    let call: VaultActionCall;
    try {
      switch (wanted.type) {
        case "set_limits": {
          const problem = limitsProblem(wanted);
          if (problem) return res.status(400).json({ error: problem });
          action = { type: "set_limits", policy: policyOf(wanted) };
          break;
        }
        case "withdraw":
          action = { type: "withdraw", to: wanted.to, tokenId: tokenIds[wanted.asset], bucket: wanted.bucket, amountStroops: BigInt(wanted.amountStroops) };
          break;
        case "set_payee_ids":
          action = { ...wanted, ids: wanted.ids.map(BigInt) };
          break;
        case "approve_payment": {
          const { agent, to, asset, amountStroops, validUntil } = wanted;
          action = { type: "approve_payment", payment: { agent, to, tokenId: tokenIds[asset], amountStroops: BigInt(amountStroops), validUntil: BigInt(validUntil) } };
          break;
        }
        default:
          action = wanted;
      }
      call = buildVaultAction({ networkPassphrase, contractId, nonce: BigInt(parsed.data.nonce), action });
    } catch {
      // Right length and alphabet, wrong checksum.
      return res.status(400).json({ error: "The order names an address that is not a valid Stellar address" });
    }
    return submitOrder(req, res, parsed.data, contractId, call, relay.readVaultGuardian.bind(relay));
  });

  /** One signature that stops, or lets go, every wallet following the switch. */
  app.post("/api/switches/:contractId/actions", rateLimit, async (req, res) => {
    const contractId = String(req.params.contractId ?? "");
    const parsed = SwitchActionSchema.safeParse(req.body);
    if (!CONTRACT_ID.test(contractId) || !parsed.success) {
      return res.status(400).json({ error: "Expected /api/switches/<C...>/actions with a signed freeze_all or resume_all" });
    }
    if (!relay.submitVaultAction || !relay.readSwitch || !deployer) return res.status(503).json({ error: "Kill switches are not configured on this API" });
    const call = buildSwitchAction({ networkPassphrase, contractId, nonce: BigInt(parsed.data.nonce), action: parsed.data.action });
    return submitOrder(req, res, parsed.data, contractId, call, relay.readSwitch.bind(relay));
  });

  app.get("/api/switches/:contractId", rateLimit, async (req, res) => {
    const contractId = String(req.params.contractId ?? "");
    if (!CONTRACT_ID.test(contractId)) return res.status(400).json({ error: "Expected /api/switches/<C...>" });
    if (!relay.readSwitch) return res.status(503).json({ error: "Kill switches are not configured on this API" });
    const state = await relay.readSwitch(contractId).catch(() => null);
    if (!state) return res.status(404).json({ error: "That contract is not a Parsec kill switch" });
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ contractId, ...state });
  });

  /** Money for a wallet: `test_xlm` adds 20 test XLM, `collect` counts what others sent to its address. */
  app.post("/api/vaults/custom/:contractId/deposits", rateLimit, async (req, res) => {
    const contractId = String(req.params.contractId ?? "");
    const kind = z.enum(["test_xlm", "collect"]).safeParse((req.body as { type?: unknown } | undefined)?.type);
    if (!CONTRACT_ID.test(contractId) || !kind.success) return res.status(400).json({ error: 'Expected /api/vaults/custom/<C...>/deposits with type "test_xlm" or "collect"' });
    if (!relay.topUpWallet || !relay.collectDeposits || !relay.readVaultGuardian || !deployer) return res.status(503).json({ error: "Deposits are not configured on this API" });
    try {
      if (!(await relay.readVaultGuardian(contractId))) return res.status(404).json({ error: "That contract is not a Parsec contract" });
      if (kind.data === "collect") {
        const deposits = await relay.collectDeposits(contractId);
        for (const d of deposits) record(contractId, "reconcile_direct_muxed_deposit", d, `asset=${d.asset}; amount=${d.amountStroops}`);
        return res.status(200).json({ deposits });
      }
      if (!mayTopUp(req.ip || "local")) return res.status(429).json({ error: "You topped up a few times already; try again in an hour" });
      const done = await relay.topUpWallet(contractId);
      record(contractId, "deposit_muxed", done, `amount=${CUSTOM_VAULT_DEPOSIT_STROOPS}`);
      return res.status(200).json(done);
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "The deposit failed" });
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
