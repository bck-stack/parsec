import type { Express, Request, RequestHandler, Response } from "express";
import { Keypair, hash as sha256 } from "@stellar/stellar-sdk";
import { z } from "zod";
import {
  type SwitchAction,
  type VaultAction,
  type VaultActionCall,
  buildOpeningOrders,
  buildSwitchAction,
  buildVaultAction,
  SPLIT_PRESETS,
  bytesToHex,
  computeDeployedContractId,
  hexToBytes,
  payeeOrders,
  verifyPqAction,
} from "@parsec/sdk";
import type { ApiConfig } from "./config.js";
import type { AuditRecord } from "./discovery.js";
import { UsageLimit } from "./limits.js";
import { CUSTOM_VAULT_DEPOSIT_STROOPS, type ParsecRelay } from "./relay.js";
import { isStellarAddress } from "./x402.js";

/** Caps a visitor may choose for a self-service vault. */
export const CUSTOM_VAULT_MAX_PER_TX_USD = 100;
export const CUSTOM_VAULT_MAX_DAILY_USD = 1_000;
export const CUSTOM_VAULT_MAX_ALLOWLIST = 5;
const DEPLOYS_PER_IP_PER_HOUR = 9;
const DEPLOYS_PER_DAY = 150;
/** 20 test XLM each, from the same sponsor that opens the wallets. */
const TOP_UPS_PER_IP_PER_HOUR = 3;
const TOP_UPS_PER_DAY = 60;
/** Guardian orders (freeze, limits, withdrawals) are paid by the sponsor too, about 0.02 XLM each. */
const ACTIONS_PER_IP_PER_HOUR = 30;
const ACTIONS_PER_DAY = 400;
/** Wrong secrets are refused before anything is sent, so this only bounds stops that work. */
const STOPS_PER_IP_PER_HOUR = 60;
const STOPS_PER_DAY = 2_000;
/** Wallets that one order may name: under a shared cap, or to cancel their pending payments. */
export const SWITCH_MAX_WALLETS = 10;
const HOUR_MS = 3_600_000;

export const CONTRACT_ID = /^C[A-Z2-7]{55}$/;
const ACCOUNT_ID = /^G[A-Z2-7]{55}$/;
const ANY_ADDRESS = /^[GC][A-Z2-7]{55}$/;
/** An account, a contract, or one sub-account of an account. */
const PAYEE = /^(?:[GC][A-Z2-7]{55}|M[A-Z2-7]{68})$/;
const SALT_HEX = /^[0-9a-fA-F]{64}$/;
const HASH_HEX = SALT_HEX;
const ML_DSA_65_PUBLIC_KEY_HEX = /^[0-9a-fA-F]{3904}$/;
const ML_DSA_65_SIGNATURE_HEX = /^[0-9a-fA-F]{6618}$/;

export interface VaultRouteDeps {
  config: ApiConfig;
  relay: ParsecRelay;
  rateLimit: RequestHandler;
  limits?: { perIpPerHour?: number; globalPerDay?: number };
  xlmPriceUsd?: () => Promise<number | null>;
  recordSession: (entry: Omit<AuditRecord, "source" | "timestamp" | "explorerUrl">) => void;
  /** An owner has put these payees on a wallet's list. */
  onApproved?: (payees: string[], ownerPkHashHex: string) => void;
}

/** Turns per visitor and hour, and per day for everybody together. */
function usage(perVisitor: number, perDay: number) {
  const limit = new UsageLimit({ perVisitor, windowMs: HOUR_MS, perDay });
  return (req: Request, turns = 1): boolean => limit.take(req.ip || "local", Date.now(), turns) === null;
}

const usd = z.number().positive().finite();
const LimitsShape = {
  perTxUsd: usd.max(CUSTOM_VAULT_MAX_PER_TX_USD),
  dailyUsd: usd.max(CUSTOM_VAULT_MAX_DAILY_USD),
  agent: z.string().regex(ACCOUNT_ID),
  allowlist: z.array(z.string().regex(ANY_ADDRESS)).min(1).max(CUSTOM_VAULT_MAX_ALLOWLIST),
  expiresAt: z.string().regex(/^\d+$/),
};
const walletList = z.array(z.string().regex(CONTRACT_ID)).max(SWITCH_MAX_WALLETS);
const NONCE = z.string().regex(/^\d{1,18}$/);
/** Wallets that fit into one opening transaction. */
export const MAX_NEW_WALLETS = 3;
const SPLITS = Object.keys(SPLIT_PRESETS) as [keyof typeof SPLIT_PRESETS, ...Array<keyof typeof SPLIT_PRESETS>];
const DeploySchema = z.object({
  /** The visitor's switch. With a salt it is new and opens together with the wallets. */
  killSwitch: z.object({
    contractId: z.string().regex(CONTRACT_ID),
    saltHex: z.string().regex(SALT_HEX).optional(),
    /** SHA-256 of the secret on the card that stops this new switch. */
    cardHashHex: z.string().regex(HASH_HEX).optional(),
  }),
  /** Signed `set_shared_cap` that puts the new wallets under the cap of the others. */
  sharedCap: z.object({ capUsd: usd.max(CUSTOM_VAULT_MAX_DAILY_USD), nonce: NONCE, signatureHex: z.string().regex(ML_DSA_65_SIGNATURE_HEX) }).optional(),
  guardianPublicKeyHex: z.string().regex(ML_DSA_65_PUBLIC_KEY_HEX),
  wallets: z
    .array(
      z.object({
        contractId: z.string().regex(CONTRACT_ID),
        saltHex: z.string().regex(SALT_HEX),
        ...LimitsShape,
        allowlist: z.array(z.string().regex(PAYEE)).min(1).max(CUSTOM_VAULT_MAX_ALLOWLIST),
        split: z.enum(SPLITS).default("conservative"),
        /** One signature per order of `buildOpeningOrders`, for the nonces from 0. */
        signatures: z.array(z.string().regex(ML_DSA_65_SIGNATURE_HEX)).min(1).max(5 + CUSTOM_VAULT_MAX_ALLOWLIST),
      })
    )
    .min(1)
    .max(MAX_NEW_WALLETS),
});
const STROOPS = z.string().regex(/^[1-9]\d{0,17}$/);
const ASSET = z.enum(["XLM", "USDC"]).default("XLM");
const signedOrder = <T extends z.ZodType>(action: T) =>
  z.object({
    nonce: NONCE,
    guardianPublicKeyHex: z.string().regex(ML_DSA_65_PUBLIC_KEY_HEX),
    signatureHex: z.string().regex(ML_DSA_65_SIGNATURE_HEX),
    action,
  });
const ActionSchema = signedOrder(
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("freeze") }),
    z.object({ type: z.literal("unfreeze") }),
    z.object({ type: z.literal("set_limits"), ...LimitsShape }),
    /** The limits and the list stay with the owner: only the number made from them comes here. */
    z.object({ type: z.literal("set_hidden_limits"), agent: LimitsShape.agent, rootHex: z.string().regex(HASH_HEX), expiresAt: LimitsShape.expiresAt }),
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
    /** 0 takes the reward back. */
    z.object({ type: z.literal("leak_reward"), agent: z.string().regex(ACCOUNT_ID), asset: ASSET, amountStroops: z.string().regex(/^(0|[1-9]\d{0,17})$/) }),
    z.object({ type: z.literal("follow_switch"), killSwitch: z.string().regex(CONTRACT_ID).nullable() }),
  ])
);
const SwitchActionSchema = signedOrder(
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("freeze_all") }),
    z.object({ type: z.literal("resume_all"), newCardHashHex: z.string().regex(HASH_HEX).nullish() }),
    z.object({ type: z.literal("set_card"), cardHashHex: z.string().regex(HASH_HEX) }),
    z.object({ type: z.literal("set_shared_cap"), capUsd: usd.max(CUSTOM_VAULT_MAX_DAILY_USD).nullable(), wallets: walletList }),
  ])
).extend({ cancelPendingOn: walletList.optional() });
const U64 = z.string().regex(/^\d{1,19}$/);
const hexOf = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`));
const ShowSchema = z.object({
  rootHex: z.string().regex(HASH_HEX),
  to: z.string().regex(ANY_ADDRESS),
  perPaymentUsdE7: U64,
  perDayUsdE7: U64,
  proof: z.object({ a: hexOf(64), b: hexOf(128), c: hexOf(64) }),
});
type SignedOrder = z.infer<typeof ActionSchema> | z.infer<typeof SwitchActionSchema>;
type Limits = z.infer<z.ZodObject<typeof LimitsShape>>;

const usdE7 = (n: number) => BigInt(Math.round(n * 1e7));
const pkHashHex = (pk: Uint8Array) => bytesToHex(new Uint8Array(sha256(Buffer.from(pk))));

/** Why nobody can work under these terms, or null. */
function termProblem(l: Pick<Limits, "agent" | "expiresAt">): string | null {
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = Number(l.expiresAt);
  if (expiresAt <= nowSec || expiresAt > nowSec + 90 * 86_400) return "expiresAt must be within the next 90 days";
  return isStellarAddress(l.agent) ? null : `Invalid Stellar address ${l.agent}`;
}

/** Why these limits cannot be used, or null. */
function limitsProblem(l: Limits): string | null {
  if (l.dailyUsd < l.perTxUsd) return "dailyUsd must be at least perTxUsd";
  const problem = termProblem(l);
  if (problem) return problem;
  try {
    payeeOrders("", l.allowlist);
  } catch (e) {
    return (e as Error).message;
  }
  return null;
}

const policyOf = (l: Limits, hidden?: { contractId: string; rootHex: string }) => ({
  agent: l.agent,
  dailyUsdCapE7: usdE7(l.dailyUsd),
  perTxUsdCapE7: usdE7(l.perTxUsd),
  minIntervalSecs: 0n,
  allowlist: l.allowlist,
  ...(hidden ? { hidden } : {}),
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
  const { priceGuardId, xlmSacId, usdcSacId, batchId, stopCardId, hiddenLimitsId } = deployment.contracts;
  const tokenIds = { XLM: xlmSacId, USDC: usdcSacId };
  const perIpPerHour = deps.limits?.perIpPerHour ?? DEPLOYS_PER_IP_PER_HOUR;
  const globalPerDay = deps.limits?.globalPerDay ?? DEPLOYS_PER_DAY;
  const mayDeploy = usage(perIpPerHour, globalPerDay);
  const mayTopUp = usage(TOP_UPS_PER_IP_PER_HOUR, TOP_UPS_PER_DAY);
  const mayAct = usage(ACTIONS_PER_IP_PER_HOUR, ACTIONS_PER_DAY);
  const mayStop = usage(STOPS_PER_IP_PER_HOUR, STOPS_PER_DAY);

  /** The fee payer that deploys self-service vaults (contract IDs derive from it); null when there is none. */
  const deployer = ((): string | null => {
    try {
      const secret = config.feePayerSecret || config.local?.feePayerSecret;
      return secret ? Keypair.fromSecret(secret).publicKey() : null;
    } catch {
      return null;
    }
  })();

  const canOpen = Boolean(relay.openWallets && relay.readSwitch && deployer && xlmSacId && batchId && deployment.wasmHashes.treasury && deployment.wasmHashes.killSwitch);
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

  const switchOfWallet = new Map<string, string>();
  const pendingBySwitch = new Map<string, Map<string, number>>();
  const trackApproval = (switchId: string | null | undefined, walletId: string, validUntilSecs: number) => {
    if (!switchId) return;
    let map = pendingBySwitch.get(switchId);
    if (!map) {
      map = new Map();
      pendingBySwitch.set(switchId, map);
    }
    map.set(walletId, Math.max(map.get(walletId) ?? 0, validUntilSecs));
  };
  const openApprovalWallets = (switchId: string): string[] => {
    const map = pendingBySwitch.get(switchId);
    if (!map) return [];
    const now = Math.floor(Date.now() / 1000);
    const active: string[] = [];
    for (const [walletId, until] of map) {
      if (until > now) active.push(walletId);
      else map.delete(walletId);
    }
    if (map.size === 0) pendingBySwitch.delete(switchId);
    return active;
  };
  const clearApprovals = (switchId: string, walletIds: string[]) => {
    const map = pendingBySwitch.get(switchId);
    if (!map) return;
    for (const id of walletIds) map.delete(id);
    if (map.size === 0) pendingBySwitch.delete(switchId);
  };

  app.get("/api/vaults/deploy-custom", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      deployer,
      networkPassphrase,
      priceGuardId,
      xlmSacId,
      usdcSacId,
      stopCardId: stopCardId ?? null,
      hiddenLimitsId: hiddenLimitsId ?? null,
      treasuryWasmHash: deployment.wasmHashes.treasury,
      killSwitchWasmHash: deployment.wasmHashes.killSwitch,
      splits: SPLIT_PRESETS,
      walletsPerRequest: MAX_NEW_WALLETS,
      depositStroops: CUSTOM_VAULT_DEPOSIT_STROOPS.toString(),
      guardianAlgorithm: "ml-dsa-65",
      /** Median of the price guard, for what a balance is worth. */
      xlmUsd: (await deps.xlmPriceUsd?.()) ?? null,
      limits: { maxPerTxUsd: CUSTOM_VAULT_MAX_PER_TX_USD, maxDailyUsd: CUSTOM_VAULT_MAX_DAILY_USD, maxAllowlist: CUSTOM_VAULT_MAX_ALLOWLIST, perIpPerHour, globalPerDay },
      sign: "buildOpeningOrders of @parsec/sdk: the agent's policy, XLM, USDC, who counts plain transfers, the shared cap, and any sub-account rules, at the nonces from 0",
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
    const { wallets, killSwitch, sharedCap } = body;
    const problem = wallets.map(limitsProblem).find(Boolean);
    if (problem) return res.status(400).json({ error: problem });
    const idFor = (saltHex: string) => computeDeployedContractId({ deployer: deployer!, salt: hexToBytes(saltHex), networkPassphrase });
    const wrong = [...wallets, killSwitch].find((c) => c.saltHex && idFor(c.saltHex) !== c.contractId);
    if (wrong) return res.status(400).json({ error: "A contract ID does not match the sponsor and its salt", expectedContractId: idFor(wrong.saltHex!) });
    const pk = hexToBytes(body.guardianPublicKeyHex);
    const opened = wallets.map((w) => ({ ...w, calls: openingOrders(w.contractId, policyOf(w)) }));
    const sigOk = opened.every((w) => w.signatures.length === w.calls.length && w.calls.every((o, i) => verifyPqAction(hexToBytes(w.signatures[i]!), pk, "ml-dsa-65", o.message)));
    if (!sigOk) return res.status(401).json({ error: "ML-DSA-65 signatures do not verify for these wallets, policies and nonces" });
    let switchOrder: { call: VaultActionCall; nonce: bigint; signature: Uint8Array } | undefined;
    if (sharedCap) {
      const nonce = BigInt(sharedCap.nonce);
      const call = buildSwitchAction({ networkPassphrase, contractId: killSwitch.contractId, nonce, action: { type: "set_shared_cap", capUsdE7: usdE7(sharedCap.capUsd), wallets: wallets.map((w) => w.contractId) } });
      const signature = hexToBytes(sharedCap.signatureHex);
      if (!verifyPqAction(signature, pk, "ml-dsa-65", call.message)) return res.status(401).json({ error: "The signature for the shared cap does not verify" });
      switchOrder = { call, nonce, signature };
    }
    try {
      if (!killSwitch.saltHex) {
        const existing = await relay.readSwitch!(killSwitch.contractId);
        if (existing?.pkHashHex !== pkHashHex(pk)) return res.status(403).json({ error: "That kill switch does not belong to this key" });
        if (existing.sharedCap && !sharedCap) return res.status(409).json({ error: "These wallets share one cap, so a new one has to join it", nonce: existing.nonce });
        if (sharedCap && sharedCap.nonce !== existing.nonce) return res.status(409).json({ error: "The switch has moved on to another nonce", nonce: existing.nonce });
      }
      if (!mayDeploy(req, wallets.length)) {
        return res.status(429).json({ error: "Wallet limit reached; try again later", perIpPerHour, globalPerDay });
      }
      const done = await relay.openWallets!({
        guardianPublicKey: pk,
        killSwitch,
        ...(switchOrder ? { switchOrder } : {}),
        wallets: opened.map((w) => ({
          contractId: w.contractId,
          saltHex: w.saltHex,
          split: SPLIT_PRESETS[w.split],
          orders: w.calls.map((call, i) => ({ call, signature: hexToBytes(w.signatures[i]!) })),
        })),
      });
      for (const w of wallets) {
        switchOfWallet.set(w.contractId, killSwitch.contractId);
        record(w.contractId, "run", done, `per_tx_usd=${w.perTxUsd}; daily_usd=${w.dailyUsd}; kill_switch=${killSwitch.contractId}`);
      }
      return res.status(201).json({ ...done, guardianPkHashHex: pkHashHex(pk), wallets: opened.map((w) => ({ contractId: w.contractId, nextNonce: String(w.calls.length) })) });
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "The wallets could not be opened" });
    }
  });

  /** Checks one signed order against the contract it is for, then submits it. */
  async function submitOrder(
    req: Request,
    res: Response,
    order: SignedOrder,
    contractId: string,
    call: VaultActionCall,
    readOwner: (id: string) => Promise<{ pkHashHex: string; nonce: string; fleetManager?: string | null } | null>,
    cancelPendingOn: string[] = [],
    onSuccess?: (owner: { pkHashHex: string; nonce: string; fleetManager?: string | null }) => void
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
      if (!mayAct(req)) return res.status(429).json({ error: "Order limit reached; try again later" });
      const nonce = BigInt(order.nonce);
      const done = await relay.submitVaultAction!({ contractId, call, nonce, publicKey: pk, signature, ...(cancelPendingOn.length ? { cancelPendingOn } : {}) });
      onSuccess?.(owner);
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
        case "set_hidden_limits": {
          if (!hiddenLimitsId) return res.status(503).json({ error: "Hidden limits are not configured on this API" });
          const problem = termProblem(wanted);
          if (problem) return res.status(400).json({ error: problem });
          const { agent, rootHex, expiresAt } = wanted;
          action = { type: "set_limits", policy: policyOf({ agent, expiresAt, perTxUsd: 0, dailyUsd: 0, allowlist: [] }, { contractId: hiddenLimitsId, rootHex }) };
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
        case "leak_reward":
          action = { type: "leak_reward", agent: wanted.agent, tokenId: tokenIds[wanted.asset], amountStroops: BigInt(wanted.amountStroops) };
          break;
        default:
          action = wanted;
      }
      call = buildVaultAction({ networkPassphrase, contractId, nonce: BigInt(parsed.data.nonce), action });
    } catch {
      // Right length and alphabet, wrong checksum.
      return res.status(400).json({ error: "The order names an address that is not a valid Stellar address" });
    }
    return submitOrder(req, res, parsed.data, contractId, call, relay.readVaultGuardian.bind(relay), [], (owner) => {
      if (wanted.type === "approve_payment") trackApproval(switchOfWallet.get(contractId) ?? owner.fleetManager, contractId, Number(wanted.validUntil));
      if (wanted.type === "set_limits") deps.onApproved?.(wanted.allowlist, owner.pkHashHex);
    });
  });

  /** One signature that stops, or lets go, every wallet following the switch. */
  app.post("/api/switches/:contractId/actions", rateLimit, async (req, res) => {
    const contractId = String(req.params.contractId ?? "");
    const parsed = SwitchActionSchema.safeParse(req.body);
    if (!CONTRACT_ID.test(contractId) || !parsed.success) {
      return res.status(400).json({ error: "Expected /api/switches/<C...>/actions with a signed freeze_all, resume_all, set_card or set_shared_cap" });
    }
    if (!relay.submitVaultAction || !relay.readSwitch || !deployer) return res.status(503).json({ error: "Kill switches are not configured on this API" });
    const { action: wanted, cancelPendingOn } = parsed.data;
    let action: SwitchAction;
    let call: VaultActionCall;
    try {
      switch (wanted.type) {
        case "set_card":
          // Always the shared contract: the fee payer pays for no call into code it does not know.
          if (!stopCardId) return res.status(503).json({ error: "Stop cards are not configured on this API" });
          action = { type: "set_card", card: { contractId: stopCardId, hashHex: wanted.cardHashHex } };
          break;
        case "set_shared_cap":
          action = { type: "set_shared_cap", capUsdE7: wanted.capUsd === null ? null : usdE7(wanted.capUsd), wallets: wanted.wallets };
          break;
        default:
          action = wanted;
      }
      call = buildSwitchAction({ networkPassphrase, contractId, nonce: BigInt(parsed.data.nonce), action });
    } catch {
      return res.status(400).json({ error: "The order names an address that is not a valid Stellar address" });
    }
    return submitOrder(req, res, parsed.data, contractId, call, relay.readSwitch.bind(relay), cancelPendingOn, () => {
      if (cancelPendingOn?.length) clearApprovals(contractId, cancelPendingOn);
    });
  });

  /** A proof that the hidden limits of some wallet allow one recipient. The contract checks it. */
  app.post("/api/hidden-limits", rateLimit, async (req, res) => {
    const parsed = ShowSchema.safeParse(req.body);
    if (!parsed.success || !isStellarAddress(parsed.data.to)) return res.status(400).json({ error: "Expected rootHex, to, perPaymentUsdE7, perDayUsdE7 and a proof with a, b and c in hex" });
    if (!relay.showLimits || !hiddenLimitsId || !deployer) return res.status(503).json({ error: "Hidden limits are not configured on this API" });
    if (!mayAct(req)) return res.status(429).json({ error: "Order limit reached; try again later" });
    const { rootHex, to, perPaymentUsdE7, perDayUsdE7, proof } = parsed.data;
    try {
      const done = await relay.showLimits({ rootHex, to, shown: { perPaymentUsdE7: BigInt(perPaymentUsdE7), perDayUsdE7: BigInt(perDayUsdE7) }, proof });
      record(hiddenLimitsId, "show", done, `to=${to}; per_payment_usd_e7=${perPaymentUsdE7}; per_day_usd_e7=${perDayUsdE7}`);
      return res.status(201).json(done);
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "The contract did not accept the proof" });
    }
  });

  /** The card of any contract or account, whoever wrote it. */
  app.get("/api/stop-cards/:owner", rateLimit, async (req, res) => {
    const owner = String(req.params.owner ?? "");
    if (!isStellarAddress(owner)) return res.status(400).json({ error: "Expected /api/stop-cards/<C... or G...>" });
    if (!relay.readStopCard || !stopCardId) return res.status(503).json({ error: "Stop cards are not configured on this API" });
    try {
      const card = await relay.readStopCard(owner);
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({ owner, stopCardId, card });
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "The card could not be read" });
    }
  });

  /** Uses a card. The secret on it is all it takes, and stopping is all it does. */
  app.post("/api/stop-cards/:owner/stop", rateLimit, async (req, res) => {
    const owner = String(req.params.owner ?? "");
    const secretHex = z.string().regex(HASH_HEX).safeParse((req.body as { secretHex?: unknown } | undefined)?.secretHex);
    if (!isStellarAddress(owner) || !secretHex.success) return res.status(400).json({ error: "Expected /api/stop-cards/<C... or G...>/stop with the secret from the card" });
    if (!relay.readStopCard || !relay.stopByCard || !stopCardId || !deployer) return res.status(503).json({ error: "Stop cards are not configured on this API" });
    try {
      const card = await relay.readStopCard(owner);
      if (!card) return res.status(404).json({ error: "This address has no stop card" });
      if (card.hashHex !== pkHashHex(hexToBytes(secretHex.data))) return res.status(403).json({ error: "This card was replaced by a newer one" });
      if (card.stoppedAt !== null) return res.status(200).json({ owner, stoppedAt: card.stoppedAt, already: true });
      if (!mayStop(req)) return res.status(429).json({ error: "Too many stops from here; use the command on the card" });
      const pending = openApprovalWallets(owner);
      const done = pending.length ? await relay.stopByCard(owner, secretHex.data, pending) : await relay.stopByCard(owner, secretHex.data);
      if (pending.length) clearApprovals(owner, pending);
      record(stopCardId, "stop", done, `owner=${owner}; by stop card${pending.length ? `; cancel_pending=${pending.length}` : ""}`);
      return res.status(200).json({ owner, ...done, already: false });
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "The stop did not go through" });
    }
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
      if (!mayTopUp(req)) return res.status(429).json({ error: "You topped up a few times already; try again in an hour" });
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
