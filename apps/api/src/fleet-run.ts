import { type Express, type RequestHandler } from "express";
import { Address, Contract, type Keypair, SorobanDataBuilder, TransactionBuilder, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { contractErrorCodeFromEvents, decodeContractError, parseContractErrorCode, sendSigned, withFreshSequence, withRpcRetry } from "@parsec/sdk";
import type { ApiConfig } from "./config.js";
import type { AuditRecord } from "./discovery.js";
import type { ParsecRelay } from "./relay.js";
import { deriveServerKeypair } from "./server-keys.js";

/**
 * Several agents pay at the same time, each from its own fleet vault and its own Stellar account, and
 * one signed order to the fleet manager stops them all.
 *
 * The runner knows nothing about a freeze. It keeps asking each vault contract for the next payment;
 * the answer turns from a receipt into error #100 in the ledger that carries the order.
 */
export type FleetPayment =
  | { status: "paid"; txHash: string; ledger: number }
  /** `txHash` is set when the payment was already on its way and failed on the ledger. */
  | { status: "refused"; code: number; name: string; txHash?: string; ledger?: number }
  | { status: "failed"; reason: string };

/** One answer of a vault: a payment, or a refusal. A refusal has a transaction only when it reached the ledger. */
export interface FleetMark {
  ledger: number;
  paid: boolean;
  txHash: string | null;
}

export interface FleetAgentState {
  vaultId: string;
  agent: string;
  paid: number;
  lastTxHash: string | null;
  lastLedger: number | null;
  refusal: { code: number; name: string; txHash: string | null } | null;
  /** Every answer of this run, oldest first. */
  marks: FleetMark[];
}

export interface FleetRunState {
  running: boolean;
  startedAt: string;
  /** When the latest payment succeeded. */
  lastPaidAt: string | null;
  payments: number;
  agents: FleetAgentState[];
}

/** 0.01 XLM per payment: hundreds of rounds fit into what one vault holds for its agent. */
export const FLEET_PAYMENT_STROOPS = 100_000n;
const RUN_MS = 60_000;
/** Pause of an agent after a refusal or an error, so a frozen agent asks again calmly. */
const RETRY_MS = 4_000;
const STARTS_PER_WINDOW = 10;
const WINDOW_MS = 10 * 60_000;
const RUNS_PER_DAY = 250;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class FleetRunner {
  private state: FleetRunState | null = null;

  constructor(
    private readonly agents: ReadonlyArray<{ vaultId: string; agent: string }>,
    private readonly pay: (index: number) => Promise<FleetPayment>,
    private readonly opts: { runMs?: number; retryMs?: number; onDone?: (state: FleetRunState) => void } = {}
  ) {}

  current(): FleetRunState | null {
    return this.state;
  }

  /** Starts a run, or returns the one that is going on: every visitor watches the same agents. */
  start(): FleetRunState {
    if (this.state?.running) return this.state;
    const state: FleetRunState = {
      running: true,
      startedAt: new Date().toISOString(),
      lastPaidAt: null,
      payments: 0,
      agents: this.agents.map((a) => ({ ...a, paid: 0, lastTxHash: null, lastLedger: null, refusal: null, marks: [] })),
    };
    this.state = state;
    const until = Date.now() + (this.opts.runMs ?? RUN_MS);
    void Promise.all(state.agents.map((a, i) => this.keepPaying(state, a, i, until))).then(() => {
      state.running = false;
      this.opts.onDone?.(state);
    });
    return state;
  }

  private async keepPaying(state: FleetRunState, agent: FleetAgentState, index: number, until: number): Promise<void> {
    while (Date.now() < until) {
      const result = await this.pay(index).catch((e: unknown): FleetPayment => ({ status: "failed", reason: e instanceof Error ? e.message : String(e) }));
      if (result.status === "paid") {
        agent.paid += 1;
        agent.lastTxHash = result.txHash;
        agent.lastLedger = result.ledger;
        agent.marks.push({ ledger: result.ledger, paid: true, txHash: result.txHash });
        agent.refusal = null;
        state.payments += 1;
        state.lastPaidAt = new Date().toISOString();
        continue;
      }
      if (result.status === "refused") {
        // Keep the transaction that failed on the ledger; later refusals stop in the simulation.
        const txHash = result.txHash ?? (agent.refusal?.code === result.code ? agent.refusal.txHash : null);
        agent.refusal = { code: result.code, name: result.name, txHash };
        if (result.ledger !== undefined) agent.marks.push({ ledger: result.ledger, paid: false, txHash: result.txHash ?? null });
      } else {
        console.warn(`[parsec-api] fleet agent ${index + 1} could not pay: ${result.reason}`);
      }
      await sleep(this.opts.retryMs ?? RETRY_MS);
    }
  }
}

/** Stroops on top of the simulated resource fee, for reading one more entry. */
const EXTRA_ENTRY_FEE = 20_000n;

/**
 * Adds the freeze image to what the transaction may read. A freeze can reach the ledger while a payment
 * is on its way: the vault then runs that image, and without its code in the footprint the network
 * stops the call before the contract can answer #100.
 */
export function alsoReadCode(data: SorobanDataBuilder, wasmHash: string): SorobanDataBuilder {
  const code = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash, "hex") }));
  const fee = BigInt(data.build().resourceFee);
  return data.setReadOnly([...data.getReadOnly(), code]).setResourceFee(fee + EXTRA_ENTRY_FEE);
}

/** One `agent_spend` signed and paid for by the agent's own account. */
export function createFleetPayer(opts: {
  agents: ReadonlyArray<{ vaultId: string; key: Keypair }>;
  payee: string;
  xlmSacId: string;
  rpcUrl: string;
  networkPassphrase: string;
  /** Code the vaults run during a freeze. */
  lockdownWasmHash?: string;
}): (index: number) => Promise<FleetPayment> {
  const server = withRpcRetry(new rpc.Server(opts.rpcUrl));
  const refusal = (code: number | undefined, ledger: number, txHash?: string): FleetPayment | null => {
    if (code === undefined) return null;
    const { name } = decodeContractError(code, "TreasuryError");
    return { status: "refused", code, name, ledger, ...(txHash ? { txHash } : {}) };
  };
  /** Builds, simulates and sends one payment. Returns its hash, or the vault's answer when it refuses. */
  const send = async (index: number): Promise<string | FleetPayment> => {
    const { vaultId, key } = opts.agents[index]!;
    const tx = new TransactionBuilder(await server.getAccount(key.publicKey()), { fee: "100000", networkPassphrase: opts.networkPassphrase })
      .addOperation(
        new Contract(vaultId).call(
          "agent_spend",
          Address.fromString(key.publicKey()).toScVal(),
          Address.fromString(opts.xlmSacId).toScVal(),
          Address.fromString(opts.payee).toScVal(),
          nativeToScVal(FLEET_PAYMENT_STROOPS, { type: "i128" }),
          nativeToScVal("XLM", { type: "symbol" })
        )
      )
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      return refusal(parseContractErrorCode(String(sim.error)), sim.latestLedger) ?? { status: "failed", reason: String(sim.error).split("\n")[0] ?? "simulation failed" };
    }
    if (opts.lockdownWasmHash) sim.transactionData = alsoReadCode(sim.transactionData, opts.lockdownWasmHash);
    const assembled = rpc.assembleTransaction(tx, sim).build();
    assembled.sign(key);
    return (await sendSigned(server, assembled)).hash;
  };
  return async (index) => {
    const hash = await withFreshSequence(() => send(index));
    if (typeof hash !== "string") return hash;
    await sleep(3_000);
    let final = await server.getTransaction(hash);
    for (let i = 0; i < 25 && final.status === "NOT_FOUND"; i++) {
      await sleep(1_000);
      final = await server.getTransaction(hash);
    }
    if (final.status === "SUCCESS") return { status: "paid", txHash: hash, ledger: final.ledger };
    if (final.status === "NOT_FOUND") return { status: "failed", reason: `${hash} did not reach the ledger` };
    const events = (final as { diagnosticEventsXdr?: unknown[] }).diagnosticEventsXdr;
    return refusal(contractErrorCodeFromEvents(events), final.ledger, hash) ?? { status: "failed", reason: `${hash} failed` };
  };
}

/** The latest order to the fleet manager. */
export interface FleetOrder {
  type: "freeze" | "unfreeze";
  txHash: string;
  ledger: number | null;
  at: string;
}

export const FLEET_AGENTS = 8;

/** The keys of the hosted fleet agents. Each is registered on one vault only. */
export const fleetAgentKeys = (feePayerSecret: string): Keypair[] =>
  Array.from({ length: FLEET_AGENTS }, (_, i) => deriveServerKeypair(feePayerSecret, `fleet-agent-${i + 1}`));

export function registerFleetRunRoutes(
  app: Express,
  deps: {
    config: ApiConfig;
    relay: ParsecRelay;
    rateLimit: RequestHandler;
    recordSession: (entry: Omit<AuditRecord, "source" | "timestamp" | "explorerUrl">) => void;
    /** Latest freeze or unfreeze this API submitted. */
    lastOrder: () => FleetOrder | null;
    /** Fixed payer for tests. */
    pay?: (index: number) => Promise<FleetPayment>;
  }
): void {
  const { config, relay } = deps;
  const { deployment } = config;
  const registered = deployment.fleetAgents ?? [];
  const payee = deployment.merchantPublicKey;
  const keys = config.feePayerSecret ? fleetAgentKeys(config.feePayerSecret) : [];
  const holdsKeys = registered.length > 0 && registered.every((a, i) => keys[i]?.publicKey() === a.agent);
  const enabled = Boolean(payee && config.fleetGuardianSeedHex && (deps.pay || holdsKeys));

  /** Tops up, one after another, the vaults whose agent balance ran low. */
  const refill = async () => {
    for (const { vaultId } of registered) {
      await relay.refillSharedVault?.(vaultId).catch((e: unknown) => console.warn(`[parsec-api] fleet vault refill failed: ${e instanceof Error ? e.message : String(e)}`));
    }
  };
  const runner = enabled
    ? new FleetRunner(
        registered,
        deps.pay ??
          createFleetPayer({
            agents: registered.map((a, i) => ({ vaultId: a.vaultId, key: keys[i]! })),
            payee: payee!,
            xlmSacId: deployment.contracts.xlmSacId,
            rpcUrl: config.rpcUrl,
            networkPassphrase: config.networkPassphrase,
            lockdownWasmHash: deployment.wasmHashes?.lockdown,
          }),
        {
          onDone: (run) => {
            const last = run.agents.find((a) => a.lastTxHash);
            if (last) {
              deps.recordSession({
                kind: "fleet_agents_run",
                label: `${run.agents.length} fleet agents made ${run.payments} payments`,
                function: "agent_spend",
                contract: last.vaultId,
                txHash: last.lastTxHash!,
                ledger: null,
                cpuInstructions: null,
                detail: `payments=${run.payments}; refused=${run.agents.filter((a) => a.refusal).length}`,
              });
            }
            void refill();
          },
        }
      )
    : null;

  const view = () => ({
    enabled,
    paymentXlm: Number(FLEET_PAYMENT_STROOPS) / 1e7,
    fleetSize: deployment.fleetSize ?? deployment.contracts.fleetVaults?.length ?? null,
    agents: registered,
    run: runner?.current() ?? null,
    lastOrder: deps.lastOrder(),
  });
  const starts = new Map<string, number[]>();
  const today: number[] = [];

  app.get("/api/fleet/agents", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(view());
  });

  app.post("/api/fleet/agents/run", deps.rateLimit, (req, res) => {
    if (!runner) return res.status(503).json({ error: "The fleet agents are not configured on this API (they need PARSEC_FEE_PAYER_SECRET and PARSEC_FLEET_GUARDIAN_SEED_HEX)" });
    if (!runner.current()?.running) {
      const now = Date.now();
      const ip = req.ip || "local";
      const recent = (starts.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
      while (today.length > 0 && now - today[0]! > 86_400_000) today.shift();
      const first = recent.length >= STARTS_PER_WINDOW ? recent[0]! + WINDOW_MS : today.length >= RUNS_PER_DAY ? today[0]! + 86_400_000 : null;
      if (first !== null) {
        const retryAfterSecs = Math.ceil((first - now) / 1000);
        return res.status(429).setHeader("retry-after", String(retryAfterSecs)).json({ error: `These agents have run often enough for now. The next start is free in ${Math.ceil(retryAfterSecs / 60)} min.`, retryAfterSecs });
      }
      starts.set(ip, [...recent, now]);
      today.push(now);
    }
    runner.start();
    return res.status(200).json(view());
  });
}
