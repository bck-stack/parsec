import { createHmac, timingSafeEqual } from "node:crypto";
import { type Express, type RequestHandler, type Response } from "express";
import { Address, Contract, Keypair, StrKey, type Transaction, TransactionBuilder, hash, rpc, scValToNative, type xdr } from "@stellar/stellar-sdk";
import {
  type VaultAction,
  type VaultActionCall,
  buildLeakReportMessage,
  buildOpeningOrders,
  buildVaultAction,
  bytesToHex,
  computeDeployedContractId,
  decodeContractError,
  generatePqKeypair,
  hexToBytes,
  mostSpendableUsd,
  readRefusal,
  signPqAction,
  signVaultTransfer,
  withRpcRetry,
} from "@parsec/sdk";
import { z } from "zod";
import type { ApiConfig } from "./config.js";
import type { AuditRecord } from "./discovery.js";
import { persistentKeysOf } from "./lifetime.js";
import { UsageLimit } from "./limits.js";
import { createRefusalRecorder } from "./refusal.js";
import type { ParsecRelay } from "./relay.js";
import { deriveServerKeypair, deriveServerSeed } from "./server-keys.js";
import { firstOperation, sorobanDataOf, submitOperation } from "./submit.js";
import { walletKeys } from "./ttl.js";
import { CONTRACT_ID } from "./vault-routes.js";

/**
 * A vault whose agent key is public.
 *
 * `GET /api/open-key` hands the secret key of a funded vault to everybody. Whoever has it can sign as
 * the agent, and that is all the vault gives them: small payments to one approved shop, up to the
 * 24-hour cap. Reporting the key pays a reward, ends that key for good and starts the next round. The
 * key of the next round is registered beforehand, so there is always one that works.
 *
 * Refused payments are sent by an account that does nothing else. Its transactions are the count of
 * refusals, so the number on the page can be checked on the ledger and survives a restart.
 */
export const OPEN_KEY_LIMITS = { perTxUsd: 0.05, dailyUsd: 0.1 };
/** Paid by the savings of the vault to whoever hands the key in: 2 XLM, well above the ten cents a thief gets, also when XLM falls. */
const REWARD_STROOPS = 20_000_000n;
/** The sponsor adds 20 test XLM until the vault holds this much. */
const HOLDINGS_STROOPS = 600_000_000n;
const POLICY_SECS = 365 * 86_400;
const ALG = "ml-dsa-65";
/** Unsent payment that shows which ledger entries the vault's check reads: 0.01 XLM. */
const PROBE_STROOPS = 100_000n;
const STATUS_TTL_MS = 5_000;
const WINDOW_MS = 10 * 60_000;
const ATTEMPTS_PER_WINDOW = 20;
const ATTEMPTS_PER_DAY = 1_500;
const REPORTS_PER_HOUR = 4;
const REPORTS_PER_DAY = 200;
/** Every round costs a reward and a deposit, so a script that hands in key after key waits until tomorrow. */
export const ROUNDS_PER_DAY = 60;

export interface OpenKeyStatus {
  enabled: true;
  vaultId: string;
  /** Counts the keys: every report ends one round. */
  round: number;
  agentSecret: string;
  agentPublicKey: string;
  /** The one address the key may pay. */
  shop: string;
  limits: typeof OPEN_KEY_LIMITS;
  holdings: { xlm: number; usdc: number; usd: number | null };
  /** What a thief can spend in 24 hours, at the shop above and nowhere else. */
  mostSpendableUsd: number;
  /** What handing the key in earns now: less than was set aside once somebody has spent with it. */
  rewardXlm: number;
  /** Dollar value of `rewardXlm` at the current oracle price, or null when no price is available. */
  rewardUsd: number | null;
  refused: { count: number; account: string };
  /** Today's keys are all handed in; the next one comes then. Null while the key above works. */
  nextKeyAt: string | null;
}

interface Transfer {
  tx: Transaction;
  asset: string;
  from: string;
  payTo: string;
  amount: bigint;
}

/** The one `transfer` in `transactionXdr`, or null for anything else. */
export function readTransfer(transactionXdr: string, networkPassphrase: string): Transfer | null {
  try {
    const tx = TransactionBuilder.fromXDR(transactionXdr, networkPassphrase) as Transaction;
    const [op, ...more] = tx.operations as unknown as Array<{ type: string; func: { value: xdr.InvokeContractArgs }; auth?: unknown[] }>;
    if (!op || more.length > 0 || op.type !== "invokeHostFunction" || op.auth?.length !== 1) return null;
    const { contractAddress, functionName, args } = op.func.value;
    if (String(functionName) !== "transfer" || args.length !== 3) return null;
    return {
      tx,
      asset: Address.fromScAddress(contractAddress).toString(),
      from: Address.fromScVal(args[0]!).toString(),
      payTo: Address.fromScVal(args[1]!).toString(),
      amount: scValToNative(args[2]!) as bigint,
    };
  } catch {
    return null;
  }
}

type Attempt =
  | { status: "refused"; code: number; name: string; txHash: string | null; explorerUrl: string | null }
  | { status: "paid"; txHash: string; explorerUrl: string }
  | { status: "failed"; reason: string };

/** What marks an attempt as my own test: only the server's secret makes it, so a visitor cannot leave the count. */
export const ownTestToken = (serverSecret: string, vaultId: string): string =>
  createHmac("sha256", deriveServerSeed(serverSecret, "open-key-own-tests")).update(vaultId).digest("hex");

export function registerOpenKeyRoutes(
  app: Express,
  deps: {
    config: ApiConfig;
    relay: ParsecRelay;
    rateLimit: RequestHandler;
    xlmPriceUsd: () => Promise<number | null>;
    recordSession: (entry: Omit<AuditRecord, "source" | "timestamp" | "explorerUrl">) => void;
    onBlocked: () => void;
    /** Find the key when the server starts, so that the first visitor does not wait for it. */
    warm?: boolean;
  }
): void {
  const { config, relay } = deps;
  const { deployment, networkPassphrase } = config;
  const { xlmSacId, usdcSacId, batchId } = deployment.contracts;
  const { treasury } = deployment.wasmHashes;
  const shop = deployment.merchantPublicKey;
  const secret = config.feePayerSecret || config.local?.feePayerSecret;
  const enabled = Boolean(secret && shop && treasury && batchId && relay.openWallets && relay.submitVaultOrders && relay.readAgentKey && relay.reportLeakedKey && relay.fundWithFriendbot);
  const txUrl = (txHash: string) => `https://stellar.expert/explorer/testnet/tx/${txHash}`;

  app.get("/api/open-key", deps.rateLimit, async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!enabled) return res.status(200).json({ enabled: false });
    try {
      return res.status(200).json(await status());
    } catch (e) {
      console.warn(`[parsec-api] the open-key vault could not be read: ${e instanceof Error ? e.message : String(e)}`);
      return res.status(503).json({ error: "The vault with the public key cannot be read right now" });
    }
  });
  if (!enabled) return;

  const sponsor = Keypair.fromSecret(secret!);
  const guardian = generatePqKeypair(ALG, deriveServerSeed(secret!, "open-key-guardian"));
  const agentOf = (round: number) => deriveServerKeypair(secret!, `open-key-${round}`);
  const server = withRpcRetry(new rpc.Server(config.rpcUrl));
  // The same treasury code gives the same address, so a restart finds the vault again.
  const idOf = (what: string) => {
    const salt = new Uint8Array(hash(Buffer.from(`parsec open key ${what} ${treasury}`)));
    return { saltHex: bytesToHex(salt), contractId: computeDeployedContractId({ deployer: sponsor.publicKey(), salt, networkPassphrase }) };
  };
  const wallet = idOf("vault");
  const vaultId = wallet.contractId;
  const signedAt = (nonce: bigint, action: VaultAction) => {
    const call: VaultActionCall = buildVaultAction({ networkPassphrase, contractId: vaultId, nonce, action });
    return { call, nonce, signature: signPqAction(guardian.secretKey, ALG, call.message).signature };
  };
  const policyFor = (round: number) => ({
    agent: agentOf(round).publicKey(),
    dailyUsdCapE7: BigInt(OPEN_KEY_LIMITS.dailyUsd * 1e7),
    perTxUsdCapE7: BigInt(OPEN_KEY_LIMITS.perTxUsd * 1e7),
    minIntervalSecs: 0n,
    allowlist: [shop!],
    expiresAt: BigInt(Math.floor(Date.now() / 1000) + POLICY_SECS),
    revoked: false,
    keySigns: true,
  });
  const rewardFor = (round: number): VaultAction => ({ type: "leak_reward", agent: agentOf(round).publicKey(), tokenId: xlmSacId, amountStroops: REWARD_STROOPS });
  const keyState = (round: number) => relay.readAgentKey!(vaultId, agentOf(round).publicKey());

  /** Number of the last key the vault knows. Keys are registered in order, so it can be searched by halves. */
  async function lastRound(): Promise<number> {
    let known = 1;
    while (await keyState(known * 2)) known *= 2;
    let unknown = known * 2;
    while (unknown - known > 1) {
      const middle = Math.floor((known + unknown) / 2);
      if (await keyState(middle)) known = middle;
      else unknown = middle;
    }
    return known;
  }

  /** Signs `actions` for the next nonces of the vault and sends them in one transaction. */
  async function order(actions: VaultAction[], label: string): Promise<void> {
    const { nonce } = (await relay.readVaultGuardian!(vaultId))!;
    const orders = actions.map((action, i) => signedAt(BigInt(nonce) + BigInt(i), action));
    await relay.submitVaultOrders!({ contractId: vaultId, publicKey: guardian.publicKey, orders, label });
  }
  const register = (round: number) => order([{ type: "set_limits", policy: policyFor(round) }, rewardFor(round)], `Public agent key ${round} registered`);

  async function fill(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      const held = await relay.getVaultBuckets!(vaultId);
      if (!held || BigInt(held.agent_hot) + BigInt(held.cold_pq) + BigInt(held.tax_reserve) >= HOLDINGS_STROOPS) return;
      await relay.topUpWallet!(vaultId);
    }
  }

  async function open(): Promise<void> {
    const orders = buildOpeningOrders({
      networkPassphrase,
      contractId: vaultId,
      policy: policyFor(1),
      tokens: [
        { tokenId: xlmSacId, symbol: "XLM" },
        { tokenId: usdcSacId, symbol: "USDC" },
      ],
      reconciler: sponsor.publicKey(),
    });
    await relay.openWallets!({
      guardianPublicKey: guardian.publicKey,
      killSwitch: idOf("switch"),
      wallets: [{ ...wallet, orders: orders.map((call) => ({ call, signature: signPqAction(guardian.secretKey, ALG, call.message).signature })) }],
    });
    console.log(`[parsec-api] the vault with the public agent key is ${vaultId}`);
  }

  let round = 0;
  let preparing: Promise<void> | null = null;
  /** Finds the current round and has the key of the next one ready. */
  function ready(): Promise<void> {
    preparing ??= (async () => {
      if (!(await relay.readVaultGuardian!(vaultId).catch(() => null))) await open();
      const last = await lastRound();
      round = (await keyState(last))!.revoked ? last + 1 : last > 1 && !(await keyState(last - 1))!.revoked ? last - 1 : last;
      if (round > last) await register(round);
      else if (!(await keyState(round))!.reward) await order([rewardFor(round)], "Reward for the public agent key set aside");
      const agents = [round, round + 1].map((r) => agentOf(r).publicKey());
      relay.keepAlive?.([new Contract(idOf("switch").contractId).getFootprint(), ...walletKeys(vaultId, { tokens: [xlmSacId, usdcSacId], agents })]);
      void prepareNext();
    })().catch((e: unknown) => {
      preparing = null;
      throw e;
    });
    return preparing;
  }

  let nextReady: Promise<void> = Promise.resolve();
  function prepareNext(): Promise<void> {
    const next = round + 1;
    nextReady = (async () => {
      if (!(await keyState(next))) await register(next);
      await fill();
    })().catch((e: unknown) => console.warn(`[parsec-api] the next public key is not ready: ${e instanceof Error ? e.message : String(e)}`));
    return nextReady;
  }

  /** The current key was handed in, here or by somebody who called the contract directly. */
  let moving: Promise<void> | null = null;
  const rounds = new UsageLimit({ perVisitor: ROUNDS_PER_DAY, windowMs: 86_400_000, perDay: ROUNDS_PER_DAY });
  function nextRound(): Promise<void> {
    moving ??= (async () => {
      await nextReady;
      if (!(await keyState(round))?.revoked || rounds.take("round")) return;
      if (!(await keyState(round + 1))) await register(round + 1);
      round += 1;
      cached = null;
      void prepareNext();
    })().finally(() => {
      moving = null;
    });
    return moving;
  }

  // Two accounts for refused payments: visitors' attempts, and my own tests, which are not counted.
  const refusalAccounts = (["open-key-refusals", "open-key-own-tests"] as const).map((role) => {
    const key = deriveServerKeypair(secret!, role);
    let queue: Promise<unknown> = Promise.resolve();
    let funded: Promise<void> | null = null;
    const submit = <T>(job: () => Promise<T>): Promise<T> => {
      const run = queue
        .then(() => (funded ??= server.getAccount(key.publicKey()).then(() => undefined, () => relay.fundWithFriendbot!(key.publicKey()))))
        .then(job);
      queue = run.catch(() => undefined);
      return run;
    };
    return { key, recorder: createRefusalRecorder({ feePayerSecret: key.secret(), rpcUrl: config.rpcUrl, networkPassphrase, submit }) };
  });

  /** Transactions the account has sent: a new account starts at its ledger number shifted by 32 bits. */
  async function refusalCount(): Promise<number> {
    const account = await server.getAccount(refusalAccounts[0]!.key.publicKey()).catch(() => null);
    return account ? Number(BigInt(account.sequenceNumber()) & 0xffffffffn) : 0;
  }

  let cached: { at: number; value: Promise<OpenKeyStatus> } | null = null;
  function status(): Promise<OpenKeyStatus> {
    if (cached && Date.now() - cached.at < STATUS_TTL_MS) return cached.value;
    const value = readStatus();
    cached = { at: Date.now(), value };
    value.catch(() => {
      cached = null;
    });
    return value;
  }
  async function readStatus(): Promise<OpenKeyStatus> {
    await ready();
    if ((await keyState(round))?.revoked) await nextRound();
    const [xlm, usdc, price, key, count] = await Promise.all([
      relay.getVaultBuckets!(vaultId),
      relay.getVaultBuckets!(vaultId, usdcSacId),
      deps.xlmPriceUsd(),
      keyState(round),
      refusalCount(),
    ]);
    const units = (n: string | bigint | undefined) => Number(n ?? 0) / 1e7;
    const total = (b: typeof xlm) => units(b?.agent_hot) + units(b?.cold_pq) + units(b?.tax_reserve);
    const agent = agentOf(round);
    const holdings = { xlm: total(xlm) + units(key?.reward?.amountStroops), usdc: total(usdc) };
    return {
      enabled: true,
      vaultId,
      round,
      agentSecret: agent.secret(),
      agentPublicKey: agent.publicKey(),
      shop: shop!,
      limits: OPEN_KEY_LIMITS,
      holdings: { ...holdings, usd: price === null ? null : holdings.xlm * price + holdings.usdc },
      // Without a price the cap is the answer: the vault pays nothing it cannot price.
      mostSpendableUsd: mostSpendableUsd([
        { dailyCapsUsd: [OPEN_KEY_LIMITS.dailyUsd], agentBalanceUsd: price === null ? Number.POSITIVE_INFINITY : units(xlm?.agent_hot) * price + units(usdc?.agent_hot) },
      ]),
      rewardXlm: units(key?.reward?.earnedStroops),
      rewardUsd: price === null ? null : units(key?.reward?.earnedStroops) * price,
      refused: { count, account: refusalAccounts[0]!.key.publicKey() },
      nextKeyAt: key?.revoked ? new Date(Date.now() + (rounds.check("round")?.retryAfterSecs ?? 0) * 1000).toISOString() : null,
    };
  }

  /** Small payment to the shop that shows which entries the vault's check reads. It is never sent. */
  const probe = (asset: string) => async () => {
    const { transaction, preflight } = await signVaultTransfer({
      transfer: { asset, payTo: shop!, amount: PROBE_STROOPS.toString(), maxTimeoutSeconds: 60 },
      vaultId,
      agent: agentOf(round),
      rpcUrl: config.rpcUrl,
      networkPassphrase,
    });
    return preflight.ok ? transaction : null;
  };

  async function attempt(transfer: Transfer, transactionXdr: string, own: boolean): Promise<Attempt> {
    const sim = await server.simulateTransaction(transfer.tx);
    if (rpc.Api.isSimulationError(sim)) {
      const { vaultErrorCode, tokenError } = readRefusal(sim.events, vaultId);
      if (vaultErrorCode === null) return { status: "failed", reason: tokenError ?? String(sim.error).split("\n")[0] ?? "simulation failed" };
      const { name } = decodeContractError(vaultErrorCode, "TreasuryError");
      const { recorder } = refusalAccounts[own ? 1 : 0]!;
      const sent = await recorder.record({ vaultId, agent: agentOf(round).publicKey(), transactionXdr, probe: probe(transfer.asset) }).catch((e: unknown) => {
        console.warn(`[parsec-api] a refused payment could not be put on the ledger: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      });
      return { status: "refused", code: vaultErrorCode, name, txHash: sent?.txHash ?? null, explorerUrl: sent?.explorerUrl ?? null };
    }
    const data = sorobanDataOf(rpc.assembleTransaction(transfer.tx, sim).build());
    const { hash: txHash, final } = await relay.withSender!((sender) => submitOperation({ server, payer: sender, networkPassphrase, operation: firstOperation(transfer.tx), data }));
    if (final.status === "SUCCESS") relay.keepAlive?.(persistentKeysOf(data));
    return final.status === "SUCCESS" ? { status: "paid", txHash, explorerUrl: txUrl(txHash) } : { status: "failed", reason: `transaction ${txHash} ended as ${final.status}` };
  }

  const attempts = new UsageLimit({ perVisitor: ATTEMPTS_PER_WINDOW, windowMs: WINDOW_MS, perDay: ATTEMPTS_PER_DAY });
  const AttemptSchema = z.object({ transaction: z.string().min(1).max(20_000), ownTest: z.string().max(100).optional() });
  const ownToken = Buffer.from(ownTestToken(secret!, vaultId));
  const isOwnTest = (token: string | undefined) => token !== undefined && token.length === ownToken.length && timingSafeEqual(Buffer.from(token), ownToken);

  app.post("/api/open-key/attempts", deps.rateLimit, async (req, res) => {
    const parsed = AttemptSchema.safeParse(req.body ?? {});
    const transfer = parsed.success ? readTransfer(parsed.data.transaction, networkPassphrase) : null;
    if (!parsed.success || !transfer || transfer.from !== vaultId || ![xlmSacId, usdcSacId].includes(transfer.asset) || transfer.amount <= 0n) {
      return res.status(400).json({ error: "transaction must be one signed transfer of XLM or USDC out of the vault with the public key" });
    }
    if (attempts.take(req.ip || "local")) {
      return res.status(429).json({ error: "This page has sent enough of your attempts for now. The key works in your own tools too." });
    }
    try {
      await ready();
      const result = await attempt(transfer, parsed.data.transaction, isOwnTest(parsed.data.ownTest));
      cached = null;
      if (result.status !== "failed") {
        if (result.status === "refused") deps.onBlocked();
        deps.recordSession({
          kind: result.status === "paid" ? "open_key_payment" : "open_key_refused",
          label: result.status === "paid" ? "Payment to the shop with the public key" : `Payment with the public key refused (#${result.code} ${result.name})`,
          function: "transfer",
          contract: transfer.asset,
          txHash: result.txHash ?? "",
          ledger: null,
          cpuInstructions: null,
          detail: `vault=${vaultId}; pay_to=${transfer.payTo}; amount_stroops=${transfer.amount}`,
        });
      }
      return res.status(200).json(result);
    } catch (e) {
      return res.status(502).json({ error: `The attempt could not be sent: ${e instanceof Error ? e.message : "unknown error"}` });
    }
  });

  const reports = new UsageLimit({ perVisitor: REPORTS_PER_HOUR, windowMs: 3_600_000, perDay: REPORTS_PER_DAY });
  const ReportSchema = z.object({
    vaultId: z.string().regex(CONTRACT_ID),
    agent: z.string().refine((a) => StrKey.isValidEd25519PublicKey(a), "agent must be the G... address of the leaked key"),
    finder: z.string().refine((a) => StrKey.isValidEd25519PublicKey(a) || StrKey.isValidContract(a), "finder must be a G... or C... address"),
    signatureHex: z.string().regex(/^[0-9a-f]{128}$/i),
  });

  const xlmOf = (tokenId: string | undefined, stroops: string | undefined) => (tokenId === xlmSacId ? Number(stroops) / 1e7 : 0);

  /** Whether a wallet knows this key, whether it still pays, and what its finder gets. */
  app.get("/api/leaked-keys/:vaultId/:agent", deps.rateLimit, async (req, res) => {
    const vault = String(req.params.vaultId ?? "");
    const agent = String(req.params.agent ?? "");
    if (!StrKey.isValidContract(vault) || !StrKey.isValidEd25519PublicKey(agent)) return res.status(400).json({ error: "Expected /api/leaked-keys/<C...>/<G...>" });
    try {
      const key = await relay.readAgentKey!(vault, agent);
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json(key ? { known: true, revoked: key.revoked, rewardXlm: xlmOf(key.reward?.tokenId, key.reward?.earnedStroops), setAsideXlm: xlmOf(key.reward?.tokenId, key.reward?.amountStroops) } : { known: false, revoked: false, rewardXlm: 0, setAsideXlm: 0 });
    } catch (e) {
      return res.status(502).json({ error: `The wallet could not be read: ${e instanceof Error ? e.message : "unknown error"}` });
    }
  });

  const tooLate = (res: Response) => res.status(409).json({ error: "Somebody handed this key in already. It cannot pay any more." });

  /** Hands in a leaked key of any Parsec vault. The network fee is on this server. */
  app.post("/api/leaked-keys", deps.rateLimit, async (req, res) => {
    const parsed = ReportSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid payload" });
    const { agent, finder, signatureHex } = parsed.data;
    const message = buildLeakReportMessage({ networkPassphrase, contractId: parsed.data.vaultId, finder });
    if (!Keypair.fromPublicKey(agent).verify(Buffer.from(message), Buffer.from(hexToBytes(signatureHex)))) return res.status(401).json({ error: "The signature is not from that key over this vault and this finder" });
    const visitor = req.ip || "local";
    if (reports.check(visitor)) return res.status(429).json({ error: "You handed in several keys already. Try again in an hour." });
    try {
      const key = await relay.readAgentKey!(parsed.data.vaultId, agent);
      if (!key) return res.status(404).json({ error: "That contract is not a Parsec vault that knows this key" });
      if (key.revoked) return tooLate(res);
      reports.count(visitor);
      if (StrKey.isValidEd25519PublicKey(finder) && !(await server.getAccount(finder).catch(() => null))) await relay.fundWithFriendbot!(finder);
      const { reward, ...sent } = await relay.reportLeakedKey!({ contractId: parsed.data.vaultId, agent, finder, signatureHex });
      const rewardXlm = xlmOf(reward?.tokenId, reward?.amountStroops);
      deps.recordSession({
        kind: "leaked_key_reported",
        label: "Leaked agent key handed in",
        function: "report_leaked_key",
        contract: parsed.data.vaultId,
        txHash: sent.txHash,
        ledger: null,
        cpuInstructions: null,
        detail: `agent=${agent}; finder=${finder}; reward_xlm=${rewardXlm}`,
      });
      if (parsed.data.vaultId === vaultId) await nextRound().catch((e: unknown) => console.warn(`[parsec-api] the next round did not start: ${e instanceof Error ? e.message : String(e)}`));
      return res.status(200).json({ ...sent, rewardXlm });
    } catch (e) {
      // Two people can find the same key at the same moment. The ledger takes the first report.
      if ((await relay.readAgentKey!(parsed.data.vaultId, agent).catch(() => null))?.revoked) return tooLate(res);
      return res.status(502).json({ error: `The report could not be sent: ${e instanceof Error ? e.message : "unknown error"}` });
    }
  });

  // Not with a sponsor of this process alone: a copy started without keys opens its vault for the first visitor.
  if (deps.warm && config.feePayerSecret) void status().catch((e: unknown) => console.warn(`[parsec-api] the open-key vault is not ready: ${e instanceof Error ? e.message : String(e)}`));
}
