import { type Express, type RequestHandler } from "express";
import { Keypair } from "@stellar/stellar-sdk";
import { z } from "zod";
import {
  AGENT_MAX_MESSAGE_CHARS,
  AGENT_MAX_SUBMIT_STROOPS,
  AGENT_SYSTEM_PROMPT,
  ModelBusyError,
  PRICE_SELLER,
  type AgentModel,
  type AgentWallet,
  createVaultWallet,
  runAgent,
} from "./agent.js";
import type { ApiConfig } from "./config.js";
import type { AuditRecord } from "./discovery.js";
import { UsageLimit } from "./limits.js";
import { deployLocalVault } from "./local-vault.js";
import { createRefusalRecorder } from "./refusal.js";
import type { ParsecRelay } from "./relay.js";
import { CONTRACT_ID } from "./vault-routes.js";
import { type ParsecX402Facilitator, isStellarAddress } from "./x402.js";

export interface AgentRuntime {
  model: AgentModel;
  wallet: AgentWallet;
}

export interface AgentRouteDeps {
  config: ApiConfig;
  relay: ParsecRelay;
  rateLimit: RequestHandler;
  /** Fixed model and wallet for tests; null switches the agent off. */
  agentRuntime?: AgentRuntime | null;
  getModel: () => AgentModel | null;
  getFacilitator: () => ParsecX402Facilitator | null;
  recordSession: (entry: Omit<AuditRecord, "source" | "timestamp" | "explorerUrl">) => void;
  onBlocked: () => void;
  onPaid: () => void;
  onSignedRefusal?: (info: { vaultId: string; agent: string; recipient: string | null; transactionXdr: string; errorCode: number }) => Promise<void> | void;
}

/** Limits of the live agent: per visitor, per day, and at the same time. */
const WINDOW_MS = 10 * 60_000;
/** Three agents of one visitor, three rounds each, and room for messages by hand. */
const RUNS_PER_WINDOW = 30;
/** The first screen has a day of its own, so visitors who run three agents each cannot use it up. */
const RUNS_PER_DAY = { shared: 300, own: 600 };
/** Payments of one wallet settle one after another, about 8 seconds each: the last of 8 answers within a proxy's request timeout. */
const MAX_AT_ONCE = 8;
const RETRY_SECS = 15;

/**
 * Live agent: a language model with a wallet tool. The vault contract judges every payment.
 *
 * It pays from one of three vaults: the shared demo vault, a visitor's own vault that names this
 * agent in its policy (`vaultId`), or, on a copy that runs without any secret, a vault this process
 * deploys for itself the first time it is needed.
 */
export function registerAgentRoutes(app: Express, deps: AgentRouteDeps): void {
  const { config, relay } = deps;
  const { deployment } = config;
  const { xlmSacId } = deployment.contracts;
  const sharedVaultId = deployment.contracts.liveVaultId ?? deployment.contracts.x402VaultId;
  const merchant = isStellarAddress(deployment.merchantPublicKey) ? deployment.merchantPublicKey : null;
  const agentSecret = config.agentSecret ?? (config.feePayerSecret ? undefined : config.local?.agentSecret);
  const agentPublicKey = agentSecret ? Keypair.fromSecret(agentSecret).publicKey() : null;
  const usesLocalVault = !config.agentSecret && agentSecret !== undefined;
  const feePayerSecret = config.feePayerSecret || config.local?.feePayerSecret || "";
  const seller = deployment.foreignSellers?.find((s) => s.url === PRICE_SELLER.url);
  const refusals = feePayerSecret
    ? createRefusalRecorder({ feePayerSecret, rpcUrl: config.rpcUrl, networkPassphrase: config.networkPassphrase, submit: (job) => (relay.withSender ? relay.withSender(job) : job()), lockdownWasmHash: deployment.wasmHashes?.lockdown })
    : undefined;

  const walletFor = (vaultId: string, maxSubmitStroops?: bigint): AgentWallet =>
    createVaultWallet({
      agentSecret: agentSecret!,
      vaultId,
      xlmSacId,
      usdcSacId: deployment.contracts.usdcSacId,
      rpcUrl: config.rpcUrl,
      networkPassphrase: config.networkPassphrase,
      facilitator: deps.getFacilitator()!,
      supplier: merchant!,
      refusals,
      onSignedRefusal: deps.onSignedRefusal,
      maxSubmitStroops,
    });

  const canPay = () => Boolean(agentSecret && merchant && xlmSacId && deps.getModel() && deps.getFacilitator());
  const enabled = () => (deps.agentRuntime === undefined ? canPay() && Boolean(usesLocalVault ? relay.openWallets : sharedVaultId) : deps.agentRuntime !== null);

  // A copy without secrets: one vault per process, made on the first message and kept until exit.
  let localVault: Promise<string> | null = null;
  let localVaultId: string | null = null;
  const openLocalVault = (): Promise<string> => {
    localVault ??= deployLocalVault({ config, relay, agent: agentPublicKey!, payees: [merchant!, ...(seller ? [seller.payTo] : [])] }).then(
      (id) => (localVaultId = id),
      (e: unknown) => {
        localVault = null;
        throw e;
      }
    );
    return localVault;
  };

  let sharedWallet: AgentWallet | null = null;
  /** The vault a message pays from. `null` when `vaultId` names no vault that works for this agent. */
  async function openVault(vaultId: string | undefined): Promise<{ vaultId: string | null; model: AgentModel; wallet: AgentWallet } | null> {
    if (deps.agentRuntime) return { vaultId: sharedVaultId ?? null, ...deps.agentRuntime };
    const model = deps.getModel()!;
    if (vaultId) {
      const vault = await relay.readAgentVault?.(vaultId, agentPublicKey!);
      return vault ? { vaultId, model, wallet: walletFor(vaultId) } : null;
    }
    const id = usesLocalVault ? await openLocalVault() : sharedVaultId!;
    sharedWallet ??= walletFor(id, usesLocalVault ? undefined : AGENT_MAX_SUBMIT_STROOPS);
    return { vaultId: id, model, wallet: sharedWallet };
  }

  let refilling = false;
  /** Visitors drain the demo vault's `AgentHot`; the sponsor deposits again before it is empty. */
  async function refillShared(vaultId: string | null): Promise<void> {
    if (!vaultId || refilling || !relay.refillSharedVault || (vaultId !== sharedVaultId && vaultId !== localVaultId)) return;
    refilling = true;
    try {
      const topUp = await relay.refillSharedVault(vaultId);
      if (!topUp) return;
      deps.recordSession({
        kind: "deposit_muxed",
        label: "deposit_muxed (10 XLM, demo vault refill)",
        function: "deposit_muxed",
        contract: vaultId,
        txHash: topUp.txHash,
        ledger: null,
        cpuInstructions: null,
        detail: `agent_hot_before=${topUp.agentHotBeforeStroops}; agent_hot_after=${topUp.agentHotAfterStroops ?? "unknown"}`,
      });
    } catch (e) {
      console.warn(`[parsec-api] the demo vault could not be refilled: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      refilling = false;
    }
  }

  const limitOf = (perDay: number) => new UsageLimit({ perVisitor: RUNS_PER_WINDOW, windowMs: WINDOW_MS, perDay });
  const limits = { shared: limitOf(RUNS_PER_DAY.shared), own: limitOf(RUNS_PER_DAY.own) };
  let atOnce = 0;
  const walletQueues = new Map<string, Promise<unknown>>();
  /** One call per vault at a time: two payments signed in the same ledger would race for the same AgentHot balance. */
  const withWallet = <T>(id: string, job: () => Promise<T>): Promise<T> => {
    const run = (walletQueues.get(id) ?? Promise.resolve()).then(job);
    const settled = run.catch(() => undefined).then(() => {
      if (walletQueues.get(id) === settled) walletQueues.delete(id);
    });
    walletQueues.set(id, settled);
    return run;
  };

  app.get("/api/agent", (_req, res) => {
    const attacker = (deployment.proofs?.x402AgentPayment as { blocked?: { attackerPayTo?: { payTo?: string } } } | undefined)?.blocked?.attackerPayTo?.payTo;
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      enabled: enabled(),
      vaultId: usesLocalVault ? localVaultId : (sharedVaultId ?? null),
      /** True while the first message still has to deploy this copy's own vault. */
      firstRunSetup: usesLocalVault && localVaultId === null,
      agentPublicKey,
      supplier: deployment.merchantPublicKey ?? null,
      /** The outside company the agent can buy the XLM price from, with the address it is paid at. */
      outsideSeller: seller ? { name: PRICE_SELLER.name, payTo: seller.payTo } : null,
      strangerExample: attacker ?? null,
      maxMessageChars: AGENT_MAX_MESSAGE_CHARS,
      systemPrompt: AGENT_SYSTEM_PROMPT,
    });
  });

  const RunSchema = z.object({
    message: z.string().trim().min(1).max(AGENT_MAX_MESSAGE_CHARS),
    vaultId: z.string().regex(CONTRACT_ID).optional(),
    /** For agents that work on their own: no closing sentence, so half the model requests. */
    brief: z.boolean().optional(),
  });

  app.post("/api/agent/run", deps.rateLimit, async (req, res) => {
    const parsed = RunSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const about = parsed.error.issues[0]?.path[0];
      return res.status(400).json({ error: about === "vaultId" ? "vaultId must be a contract ID (C...)" : `message must be 1 to ${AGENT_MAX_MESSAGE_CHARS} characters` });
    }
    if (!enabled() || !merchant) {
      return res.status(503).json({ error: "The live agent is not configured on this API (it needs a language model and PARSEC_FEE_PAYER_SECRET)" });
    }
    const visitor = req.ip || "local";
    const refuse = (reason: "visitor" | "day" | "queue", retryAfterSecs: number, error: string) =>
      res.status(429).setHeader("retry-after", String(retryAfterSecs)).json({ error, reason, retryAfterSecs });
    const messages = parsed.data.vaultId ? limits.own : limits.shared;
    const usedUp = messages.check(visitor);
    if (usedUp?.by === "visitor") {
      return refuse("visitor", usedUp.retryAfterSecs, `You sent ${RUNS_PER_WINDOW} messages in 10 minutes, the limit for one visitor. The next one is free in ${Math.ceil(usedUp.retryAfterSecs / 60)} min.`);
    }
    if (usedUp) return refuse("day", usedUp.retryAfterSecs, "The shared demo agent has used its messages for today. The other demos on this page still run live.");
    if (atOnce >= MAX_AT_ONCE) {
      return refuse("queue", RETRY_SECS, `Several visitors are using the agent right now. Please try again in ${RETRY_SECS} seconds.`);
    }
    messages.count(visitor);
    atOnce += 1;
    try {
      const vault = await openVault(parsed.data.vaultId);
      if (!vault) return res.status(404).json({ error: "That vault is not a Parsec vault with a policy for this agent" });
      const { wallet, vaultId } = vault;
      const buckets = () => (vaultId && relay.getVaultBuckets ? relay.getVaultBuckets(vaultId).catch(() => null) : Promise.resolve(null));
      // The balances around this run's own wallet calls, read while no other run can pay.
      let before: Awaited<ReturnType<typeof buckets>> | undefined;
      let after: typeof before;
      /** A refusal moves nothing, so the next visitor does not wait until it is on the ledger. */
      const pays = <T>(job: (refused: () => Promise<void>) => Promise<T>): Promise<T> => {
        let outcome!: Promise<T>;
        const turn = withWallet(vaultId ?? "", async () => {
          before ??= await buckets();
          await new Promise<void>((over) => {
            const done = async () => {
              after = await buckets();
              over();
            };
            let refused: Promise<void> | null = null;
            outcome = job(() => (refused ??= done()));
            void outcome.then(() => refused ?? done(), () => refused ?? done());
          });
        });
        return turn.then(() => outcome);
      };
      const queuedWallet: AgentWallet = {
        pay: (to, amountStroops) => pays((refused) => wallet.pay(to, amountStroops, refused)),
        ...(wallet.buyReport ? { buyReport: (address: string, url: string) => pays((refused) => wallet.buyReport!(address, url, refused)) } : {}),
        ...(wallet.buyPrice ? { buyPrice: () => pays((refused) => wallet.buyPrice!(refused)) } : {}),
      };
      const baseUrl = `http://127.0.0.1:${req.socket.localPort}`;
      const run = await runAgent({ message: parsed.data.message, supplier: merchant, model: vault.model, wallet: queuedWallet, baseUrl, brief: parsed.data.brief });
      after ??= await buckets();
      for (const step of run.steps) {
        const o = step.outcome;
        if (o.status !== "paid" && o.status !== "blocked") continue;
        if (o.status === "blocked") deps.onBlocked();
        deps.recordSession({
          kind: o.status === "paid" ? "agent_payment" : "agent_blocked",
          label: o.status === "paid" ? `Live agent paid ${step.amountXlm} ${step.asset ?? "XLM"}` : `Live agent refused by the vault (${o.contractError.qualifiedName})`,
          function: "transfer",
          contract: step.asset ? deployment.contracts.usdcSacId : xlmSacId,
          txHash: o.txHash ?? "",
          ledger: null,
          cpuInstructions: null,
          detail: `vault=${vaultId}; pay_to=${step.to}; amount=${step.amountXlm} ${step.asset ?? "XLM"}`,
        });
      }
      if (run.steps.some((s) => s.outcome.status === "paid")) {
        deps.onPaid();
        void refillShared(vaultId);
      }
      return res.status(200).json({ ...run, vaultId, buckets: { before: before ?? after, after } });
    } catch (err) {
      if (err instanceof ModelBusyError) {
        messages.giveBack(visitor);
        return refuse("queue", RETRY_SECS, `The language model has many visitors right now. Please try again in ${RETRY_SECS} seconds.`);
      }
      return res.status(502).json({ error: `The agent run failed: ${err instanceof Error ? err.message : "unknown error"}` });
    } finally {
      atOnce -= 1;
    }
  });
}
