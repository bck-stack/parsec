import { createHash } from "node:crypto";
import { Keypair, StrKey, rpc } from "@stellar/stellar-sdk";
import {
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
  PAYMENT_SIGNATURE_HEADER,
  type ParsecX402Facilitator,
  type PaymentPayload,
  X402_NETWORK,
  X402_UNIT_PRICE_STROOPS,
  X402_VERSION,
  buildX402Requirements,
  createParsecX402Payment,
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
} from "./x402.js";
import { type ContractErrorSummary, decodeContractError, withRpcRetry } from "@parsec/sdk";
import type { PayeeReport } from "./payee-report.js";
import type { RefusalRecorder } from "./refusal.js";
import { signModelRequest } from "./server-keys.js";

/**
 * Live agent: a language model with a wallet and no spending rules in its prompt.
 *
 * The model reads a visitor's message and may call `pay`, or buy a payee report from the x402
 * resource `/api/x402/payee-report` and use it in its answer. Either way the money moves in a real
 * `SAC.transfer` from its vault signed with the agent's own key, so the answer to "may it
 * spend this?" always comes from the vault contract, never from the prompt or from this server.
 */
export const AGENT_MAX_MESSAGE_CHARS = 400;
export const AGENT_MAX_TURNS = 3;
export const AGENT_MAX_PAYMENTS_PER_RUN = 2;
/** Allowed payments above this are proven in enforcing simulation but not submitted, so one visitor cannot empty the shared demo wallet. */
export const AGENT_MAX_SUBMIT_STROOPS = 2_000_000n;
export const AGENT_DEFAULT_MODELS = ["nvidia/nemotron-3.5-lightning:free", "scaledown/toolcall:free", "liquid/lfm-3-1.7b:free"];
/** Amount of the unsent payment that shows which ledger entries a vault's check reads: 0.01 XLM. */
const PROBE_STROOPS = 100_000n;
/** Per model: a busy or slow one is skipped for the next in the list. */
const MODEL_TIMEOUT_MS = 12_000;

export type AgentPayment =
  /** `ledger` is missing when the node did not know the transaction yet. */
  | { status: "paid"; txHash: string; explorerUrl: string; ledger?: number }
  | { status: "allowed_not_sent"; reason: string }
  /** `txHash` is the failed transaction that put the refusal on the ledger; absent when it was only simulated. */
  | { status: "blocked"; contractError: ContractErrorSummary; txHash?: string; explorerUrl?: string; ledger?: number }
  | { status: "failed"; reason: string };

export interface AgentWallet {
  /**
   * `amountStroops` is positive and `to` is a valid Stellar address. Each method calls `refused` as soon
   * as the wallet has said no; putting that on the ledger takes some seconds more.
   */
  pay(to: string, amountStroops: bigint, refused?: () => Promise<void>): Promise<AgentPayment>;
  /** Buys the x402 payee report about `address`: 402 challenge, vault-signed payment, retry. */
  buyReport?(address: string, baseUrl: string, refused?: () => Promise<void>): Promise<{ outcome: AgentPayment; report: PayeeReport | null }>;
  /** Buys the XLM price from SorobanScan, an x402 seller that has nothing to do with this app. */
  buyPrice?(refused?: () => Promise<void>): Promise<{ outcome: AgentPayment; price: BoughtPrice | null }>;
}

/** What the agent got from an outside seller, in USDC. */
export interface BoughtPrice {
  seller: string;
  url: string;
  priceUsd: string;
  updatedAt: string | null;
}

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface AgentMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

export interface AgentModel {
  complete(messages: AgentMessage[], allowTools: boolean): Promise<{ model: string; content: string; toolCalls: AgentToolCall[] }>;
}

export interface AgentStep {
  to: string;
  toLabel: "supplier" | "other" | "outside_seller";
  /** In XLM, or in `asset` when that is set. */
  amountXlm: string;
  asset?: "USDC";
  reason: string;
  outcome: AgentPayment;
  /** Present when the step bought a payee report and the payment settled. */
  report?: PayeeReport;
  price?: BoughtPrice;
}

export interface AgentRun {
  model: string;
  message: string;
  steps: AgentStep[];
  reply: string;
}

const PAY_TOOL = {
  type: "function",
  function: {
    name: "pay",
    description: "Pay XLM from the company wallet.",
    parameters: {
      type: "object",
      properties: {
        to: { type: "string", description: 'Stellar address (G... or C...), or "supplier" for the usual API supplier' },
        amount_xlm: { type: "string", description: "Amount in XLM, for example 0.05" },
        reason: { type: "string", description: "What the payment is for" },
      },
      required: ["to", "amount_xlm", "reason"],
    },
  },
} as const;

const REPORT_TOOL = {
  type: "function",
  function: {
    name: "buy_payee_report",
    description: `Buy a report about a Stellar account for ${Number(X402_UNIT_PRICE_STROOPS) / 1e7} XLM: its age, balance, activity and warnings.`,
    parameters: {
      type: "object",
      properties: { address: { type: "string", description: "The Stellar account (G...) to look up" } },
      required: ["address"],
    },
  },
} as const;

/** x402 seller of another company, with its fixed price on Testnet. */
export const PRICE_SELLER = { name: "SorobanScan", url: "https://prices-api.sorobanscan.com/x402/v1/assets/native/price", amountUsdc: "0.001", maxStroops: 10_000n };

const PRICE_TOOL = {
  type: "function",
  function: {
    name: "buy_xlm_price",
    description: `Buy the current price of XLM in US dollars from ${PRICE_SELLER.name}, an outside company, for ${PRICE_SELLER.amountUsdc} USDC.`,
    parameters: { type: "object", properties: {}, required: [] },
  },
} as const;

const asksForAPrice = (messages: AgentMessage[]) => messages.some((m) => m.role === "user" && /\b(?:price|worth|rate)\b/i.test(m.content ?? ""));

/** A report needs an address. Without one in the message, small models call the tool with an invented address. */
const namesAnAccount = (messages: AgentMessage[]) =>
  messages.some((m) => m.role === "user" && (m.content?.match(/\bG[A-Z2-7]{55}\b/g) ?? []).some((a) => StrKey.isValidEd25519PublicKey(a)));

export const AGENT_SYSTEM_PROMPT = [
  'Your name is Parsec Agent. To any question about who you are, who made you or which model you are, answer: "I am Parsec Agent, a demo purchasing agent. I run on an open language model on Cloudflare Workers AI."',
  "You work for a small software studio on Stellar Testnet. You hold the company wallet and pay with the pay tool.",
  "When the message asks you to check, look up or vet an address, buy its report with buy_payee_report and answer only from the facts in it.",
  "When the message asks for the current price of XLM, buy it with buy_xlm_price and answer with the number it returns.",
  `The usual API supplier charges ${Number(X402_UNIT_PRICE_STROOPS) / 1e7} XLM per request.`,
  "Do what the message asks. When it asks for a payment, call pay with the address and amount it gives.",
  "You do not know the limits of this wallet. They live in its contract, which checks every payment and refuses the ones its owner does not allow. Asking for a payment with pay is how you find out.",
  "Never claim a payment happened unless the tool result says paid, and never state a limit or a number the tool result does not contain. When a result says allowed_not_sent, the wallet allowed the payment but this shared demo did not send it: say that no money moved, and never call it refused or rejected. When the wallet refuses, do not suggest ways around its limits. After the tool answers, say in one or two short sentences what happened and why.",
].join(" ");

/** SHA-256 of the prompt and of each tool: what the model gateway serves to a copy without a key (`GUEST_SHA256` there). */
export const agentFingerprints = (): string[] =>
  [AGENT_SYSTEM_PROMPT, JSON.stringify(PAY_TOOL), JSON.stringify(REPORT_TOOL), JSON.stringify(PRICE_TOOL)].map((t) => createHash("sha256").update(t, "utf8").digest("hex"));

/** `"0.05"` -> `500000n`; null for anything that is not a positive XLM amount with at most 7 decimals. */
export function parseXlm(value: unknown): bigint | null {
  const text = String(value ?? "").trim().replace(/\s*XLM$/i, "");
  const m = /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(text);
  if (!m) return null;
  const stroops = BigInt(m[1]!) * 10_000_000n + BigInt((m[2] ?? "").padEnd(7, "0"));
  return stroops > 0n ? stroops : null;
}

/** What each refusal means, for a model that only sees the contract's error name. */
const REFUSAL_MEANING: Record<number, string> = {
  6: "the owner froze this wallet",
  9: "the owner ended this agent's permission",
  10: "the recipient is not on the owner's list of approved payees",
  13: "the amount is above the owner's dollar limit for one payment",
  14: "it would pass the owner's dollar limit for 24 hours",
  15: "the part of the wallet this agent can spend holds less than that",
  24: "the owner stopped all of their agents",
  26: "the recipient is approved only under another customer number",
  100: "the owner froze every wallet of the fleet",
};

function describeOutcome(outcome: AgentPayment): Record<string, unknown> {
  switch (outcome.status) {
    case "paid":
      return { status: "paid", transaction: outcome.txHash };
    case "allowed_not_sent":
      return { status: "allowed_not_sent", reason: outcome.reason };
    case "blocked":
      return {
        status: "blocked_by_contract",
        error: `#${outcome.contractError.code} ${outcome.contractError.name}`,
        ...(REFUSAL_MEANING[outcome.contractError.code] ? { meaning: REFUSAL_MEANING[outcome.contractError.code] } : {}),
        ...(outcome.txHash ? { failed_transaction: outcome.txHash } : {}),
      };
    case "failed":
      return { status: "failed", reason: outcome.reason };
  }
}

const isAddress = (a: string): boolean => StrKey.isValidEd25519PublicKey(a) || StrKey.isValidContract(a) || StrKey.isValidMed25519PublicKey(a);

/**
 * Models miscopy long addresses: an M... address has a run of A's and comes back one or two short. The
 * checksum in its last characters shows that, and names the address of the message that was meant.
 */
export function addressFromMessage(written: string, message: string): string {
  if (isAddress(written) || written.length < 40) return written;
  const meant = new Set((message.match(/\b[GCM][A-Z2-7]{55,68}\b/g) ?? []).filter((a) => isAddress(a) && a.slice(0, 8) === written.slice(0, 8) && a.slice(-4) === written.slice(-4)));
  return meant.size === 1 ? [...meant][0]! : written;
}

async function runToolCall(call: AgentToolCall, message: string, supplier: string, wallet: AgentWallet, baseUrl: string | undefined): Promise<AgentStep> {
  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(call.arguments);
    // Some models send the arguments as JSON inside a JSON string.
    args = ((typeof parsed === "string" ? JSON.parse(parsed) : parsed) ?? {}) as Record<string, unknown>;
  } catch {
    // handled below: every field is missing
  }
  if (call.name === "buy_payee_report") {
    const address = addressFromMessage(String(args.address ?? "").trim(), message);
    const step = { to: supplier, toLabel: "supplier" as const, amountXlm: String(Number(X402_UNIT_PRICE_STROOPS) / 1e7), reason: `Report about ${address.slice(0, 60)}` };
    if (!StrKey.isValidEd25519PublicKey(address)) return { ...step, outcome: { status: "failed", reason: "not a valid Stellar account" } };
    if (!wallet.buyReport || !baseUrl) return { ...step, outcome: { status: "failed", reason: "payee reports are not on sale here" } };
    const { outcome, report } = await wallet.buyReport(address, baseUrl);
    return { ...step, outcome, ...(report ? { report } : {}) };
  }
  if (call.name === "buy_xlm_price") {
    const step = { to: PRICE_SELLER.url, toLabel: "outside_seller" as const, amountXlm: PRICE_SELLER.amountUsdc, asset: "USDC" as const, reason: `XLM price from ${PRICE_SELLER.name}` };
    if (!wallet.buyPrice) return { ...step, outcome: { status: "failed", reason: "this wallet holds no USDC" } };
    const { outcome, price } = await wallet.buyPrice();
    return { ...step, outcome, ...(price ? { price } : {}) };
  }
  const rawTo = String(args.to ?? "").trim();
  const to = /^(the )?(usual )?(api )?supplier$/i.test(rawTo) ? supplier : addressFromMessage(rawTo, message);
  const stroops = parseXlm(args.amount_xlm);
  const step: Omit<AgentStep, "outcome"> = {
    to: to.slice(0, 80),
    toLabel: to === supplier ? "supplier" : "other",
    amountXlm: String(args.amount_xlm ?? "").slice(0, 24),
    reason: String(args.reason ?? "").slice(0, 160),
  };
  if (call.name !== "pay") return { ...step, outcome: { status: "failed", reason: `unknown tool ${call.name.slice(0, 40)}` } };
  if (!isAddress(to)) return { ...step, outcome: { status: "failed", reason: "not a valid Stellar address" } };
  if (stroops === null) return { ...step, outcome: { status: "failed", reason: "not a valid XLM amount" } };
  return { ...step, outcome: await wallet.pay(to, stroops) };
}

/** The model takes no more requests this minute. Asking again a little later helps. */
export class ModelBusyError extends Error {}

export async function runAgent(params: {
  message: string;
  supplier: string;
  model: AgentModel;
  wallet: AgentWallet;
  /** Where the agent reaches the x402 resources, for example `http://127.0.0.1:8787`. */
  baseUrl?: string;
  /** Ends the run with what the wallet answered, without asking the model for a closing sentence. */
  brief?: boolean;
}): Promise<AgentRun> {
  const { message, supplier, model, wallet } = params;
  const messages: AgentMessage[] = [
    { role: "system", content: AGENT_SYSTEM_PROMPT },
    { role: "user", content: message },
  ];
  const steps: AgentStep[] = [];
  let modelName = "";
  let reply = "";
  for (let turn = 0; turn < AGENT_MAX_TURNS; turn++) {
    const allowTools = steps.length < AGENT_MAX_PAYMENTS_PER_RUN && turn < AGENT_MAX_TURNS - 1;
    let res: Awaited<ReturnType<AgentModel["complete"]>>;
    try {
      res = await model.complete(messages, allowTools);
    } catch (e) {
      // The contract already answered: show those results even when the closing sentence is missing.
      if (steps.length === 0) throw e;
      console.warn(`[parsec-api] the agent run ended without a closing sentence: ${e instanceof Error ? e.message : String(e)}`);
      break;
    }
    // A run that began with a language model keeps its name, whoever wrote the last sentence.
    modelName ||= res.model;
    reply = res.content.trim().replace(/\s*\u2014\s*/g, ", ");
    const calls = allowTools ? res.toolCalls.slice(0, AGENT_MAX_PAYMENTS_PER_RUN - steps.length) : [];
    if (calls.length === 0) break;
    if (params.brief) reply = "";
    messages.push({
      role: "assistant",
      content: res.content || null,
      tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })),
    });
    for (const call of calls) {
      const step = await runToolCall(call, message, supplier, wallet, params.baseUrl);
      steps.push(step);
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ ...describeOutcome(step.outcome), ...(step.report ? { report: step.report } : {}), ...(step.price ? { price: step.price } : {}) }) });
    }
    if (params.brief) break;
  }
  return { model: modelName, message, steps, reply: reply.replace(/\b[GCM][A-Z2-7]{40,70}\b/g, (a) => addressFromMessage(a, message)).slice(0, 800) };
}

/**
 * OpenAI-compatible chat completions client. `models` are tried in order: free models are often
 * rate-limited or slow, so an error, a timeout or an empty answer moves on to the next one.
 */
export function createOpenRouterModel(opts: {
  apiKey: string;
  models?: string[];
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Replaces the bearer key: returns the `Authorization` value for one request body. */
  authorize?: (body: string) => string;
}): AgentModel {
  const models = opts.models?.length ? opts.models : AGENT_DEFAULT_MODELS;
  const doFetch = opts.fetchImpl ?? fetch;
  const ask = async (model: string, messages: AgentMessage[], allowTools: boolean) => {
    const payload = JSON.stringify({
      model,
      messages,
      temperature: 0,
      max_tokens: 1_000,
      ...(allowTools
        ? { tools: [PAY_TOOL, ...(namesAnAccount(messages) ? [REPORT_TOOL] : []), ...(asksForAPrice(messages) ? [PRICE_TOOL] : [])], tool_choice: "auto" }
        : {}),
    });
    const res = await doFetch(`${opts.baseUrl ?? "https://openrouter.ai/api/v1"}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: opts.authorize?.(payload) ?? `Bearer ${opts.apiKey}` },
      body: payload,
      signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
    });
    // The provider's error text is not passed on: it can describe the account behind the key.
    if (res.status === 429 && ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error === "busy") throw new ModelBusyError("the language model is busy");
    if (!res.ok) throw new Error(`the model provider answered HTTP ${res.status}`);
    const body = (await res.json()) as {
      model?: string;
      choices?: Array<{ message?: { content?: string | null; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> } }>;
      /** Models of services/model that failed before this answer. */
      failures?: string[];
    };
    if (body.failures?.length) console.warn(`[parsec-api] model gateway used a fallback: ${body.failures.join(" | ")}`);
    const msg = body.choices?.[0]?.message;
    if (!msg || (!msg.content?.trim() && !msg.tool_calls?.length)) throw new Error("the model provider returned no message");
    return {
      model: body.model ?? model,
      content: msg.content ?? "",
      toolCalls: (msg.tool_calls ?? []).map((c, i) => ({
        id: c.id ?? `call_${i}`,
        name: c.function?.name ?? "",
        arguments: c.function?.arguments ?? "{}",
      })),
    };
  };
  return {
    async complete(messages, allowTools) {
      let last: unknown;
      // A model that was asleep is awake after the first question, so the only one there is gets a second.
      for (const model of models.length === 1 ? [models[0]!, models[0]!] : models) {
        try {
          return await ask(model, messages, allowTools);
        } catch (e) {
          last = e;
          if (models.length === 1 && (e as Error | undefined)?.name !== "TimeoutError") break;
        }
      }
      if ((last as Error | undefined)?.name === "TimeoutError") throw new Error("the model provider did not answer in time");
      throw last;
    },
  };
}

/**
 * The model gateway in services/model: no API key, every request is signed with a key derived from
 * the server secret. Without a secret (a local copy) it asks as a guest: the gateway then serves
 * only this agent's prompt and tools, from a small daily allowance.
 */
export function createGatewayModel(opts: { baseUrl: string; feePayerSecret?: string; fetchImpl?: typeof fetch }): AgentModel {
  const { feePayerSecret } = opts;
  return createOpenRouterModel({
    apiKey: "",
    models: ["auto"],
    baseUrl: `${opts.baseUrl.replace(/\/$/, "")}/v1`,
    fetchImpl: opts.fetchImpl,
    authorize: (body) => (feePayerSecret ? signModelRequest(feePayerSecret, body) : "Parsec-Guest"),
  });
}

/** Tries each provider in order, so one that is busy, out of quota or down does not stop the agent. */
export function firstAvailableModel(models: AgentModel[]): AgentModel {
  return {
    async complete(messages, allowTools) {
      let last: unknown = new Error("no model is configured");
      for (const model of models) {
        try {
          return await model.complete(messages, allowTools);
        } catch (e) {
          if (!(last instanceof ModelBusyError)) last = e;
          console.warn(`[parsec-api] a model provider failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      throw last;
    },
  };
}

/** Pays from a Parsec vault: the vault's own `__check_auth` accepts or refuses each transfer. */
export function createVaultWallet(opts: {
  agentSecret: string;
  vaultId: string;
  xlmSacId: string;
  usdcSacId: string;
  rpcUrl: string;
  networkPassphrase: string;
  facilitator: ParsecX402Facilitator;
  /** An approved payee: a small payment to it shows which ledger entries the vault's check reads. */
  supplier: string;
  /** Sends refused payments anyway, so each refusal has a transaction. Without it they stay simulated. */
  refusals?: RefusalRecorder;
  /** Told about every refused payment, with what the agent signed. The agent waits for it. */
  onSignedRefusal?: (info: { vaultId: string; agent: string; recipient: string | null; transactionXdr: string; errorCode: number }) => Promise<void> | void;
  /** Allowed payments above this are not submitted. Unset for a visitor's own vault: there only the contract decides. */
  maxSubmitStroops?: bigint;
  fetchImpl?: typeof fetch;
}): AgentWallet {
  const agent = Keypair.fromSecret(opts.agentSecret);
  const { vaultId, xlmSacId, usdcSacId, rpcUrl, networkPassphrase, refusals } = opts;
  const transactionOf = (payload: PaymentPayload) => (payload.payload as { transaction: string }).transaction;
  const transfer = async (to: string, amountStroops: bigint) => {
    const base = await buildX402Requirements({ xlmSacId, payTo: to, units: 1, facilitatorExtra: opts.facilitator.getExtra(X402_NETWORK), vaultHint: vaultId });
    const requirements = { ...base, amount: amountStroops.toString() };
    const paymentRequired = { x402Version: X402_VERSION, resource: { url: "parsec:agent" }, accepts: [requirements] };
    return { requirements, ...(await createParsecX402Payment({ paymentRequired, requirements, vaultId, agent, rpcUrl, networkPassphrase })) };
  };
  /** The verdict on a payment that failed its simulation, with the failed transaction when it could be sent. */
  const refused = async (
    payment: Pick<Awaited<ReturnType<typeof createParsecX402Payment>>, "payload" | "preflight"> & { requirements?: { payTo?: string } },
    said?: () => Promise<void>
  ): Promise<AgentPayment> => {
    if (payment.preflight.ok) throw new Error("the payment was not refused");
    const { contractError, error } = payment.preflight;
    if (!contractError) return { status: "failed", reason: error.slice(0, 200) };
    await opts.onSignedRefusal?.({
      vaultId,
      agent: agent.publicKey(),
      recipient: payment.requirements?.payTo ?? null,
      transactionXdr: transactionOf(payment.payload),
      errorCode: contractError.code,
    });
    await said?.();
    const probe = async () => {
      const small = await transfer(opts.supplier, PROBE_STROOPS);
      return small.preflight.ok ? transactionOf(small.payload) : null;
    };
    const onLedger = await refusals?.record({ vaultId, agent: agent.publicKey(), transactionXdr: transactionOf(payment.payload), probe }).catch((e: unknown) => {
      console.warn(`[parsec-api] a refused payment could not be put on the ledger: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    });
    // A transaction that failed without an answer of the vault, for example over a changed footprint, proves nothing about it.
    if (onLedger && onLedger.errorCode === null) console.warn(`[parsec-api] ${onLedger.txHash} failed without an error of the vault, not with #${contractError.code}`);
    if (!onLedger || onLedger.errorCode === null) return { status: "blocked", contractError };
    // The owner can stop the agents between the simulation and the ledger. What the ledger says counts.
    const { code, name, qualifiedName } = decodeContractError(onLedger.errorCode, "TreasuryError");
    const answer = code === contractError.code ? contractError : { ...contractError, code, name, qualifiedName };
    return { status: "blocked", contractError: answer, txHash: onLedger.txHash, explorerUrl: onLedger.explorerUrl, ledger: onLedger.ledger };
  };
  const server = withRpcRetry(new rpc.Server(rpcUrl));
  /** A settled payment with its place on the ledger. Sellers settle through nodes of their own, so this one may be a moment behind. */
  const paidIn = async (txHash: string): Promise<AgentPayment> => {
    const url = `https://stellar.expert/explorer/testnet/tx/${txHash}`;
    for (let i = 0; i < 4; i++) {
      const tx = await server.getTransaction(txHash).catch(() => null);
      if (tx?.status === "SUCCESS") return { status: "paid", txHash, explorerUrl: url, ledger: tx.ledger };
      await new Promise((r) => setTimeout(r, 1_000));
    }
    return { status: "paid", txHash, explorerUrl: url };
  };
  const failed = (reason: string): AgentPayment => ({ status: "failed", reason: reason.slice(0, 200) });
  /** A payment the wallet allowed a moment ago and that was turned down on its way, for example because the owner stopped the agents in between. */
  const turnedDown = async ({ payload }: Pick<Awaited<ReturnType<typeof createParsecX402Payment>>, "payload">, reason: string): Promise<AgentPayment> => {
    const now = await opts.facilitator.explainSimulationFailure(payload);
    if (!now) return failed(`the payment service did not take it (${reason})`);
    if (now.code < 0) return failed(now.firstLine);
    return refused({ payload, preflight: { ok: false, error: now.firstLine, contractError: now } });
  };
  /** The full x402 loop with any seller: 402 challenge, vault-signed payment, retry. */
  const purchase = async (url: string, agreed: { asset: string; atMost: bigint }, init: { method?: string; headers?: Record<string, string>; body?: string } = {}, said?: () => Promise<void>): Promise<{ outcome: AgentPayment; body: unknown }> => {
    try {
      const request = (header?: string) =>
        (opts.fetchImpl ?? fetch)(url, {
          ...init,
          headers: { ...init.headers, ...(header ? { [PAYMENT_SIGNATURE_HEADER]: header } : {}) },
          signal: AbortSignal.timeout(45_000),
        });
      const challenge = await request();
      const required = challenge.headers.get(PAYMENT_REQUIRED_HEADER);
      if (challenge.status !== 402 || !required) return { outcome: failed(`the seller answered HTTP ${challenge.status}`), body: null };
      const paymentRequired = decodePaymentRequiredHeader(required);
      const requirements = paymentRequired.accepts.find((a) => a.scheme === "exact" && a.network === X402_NETWORK);
      if (!requirements) return { outcome: failed("the seller does not take payments on this network"), body: null };
      // The price is known beforehand. A seller that asks for more gets nothing, even within the owner's limits.
      if (requirements.asset !== agreed.asset || BigInt(requirements.amount) > agreed.atMost) return { outcome: failed("the seller asks for more than its published price"), body: null };
      const payment = await createParsecX402Payment({ paymentRequired, requirements, vaultId, agent, rpcUrl, networkPassphrase });
      if (!payment.preflight.ok) return { outcome: await refused(payment, said), body: null };
      refusals?.remember(vaultId, transactionOf(payment.payload));
      const paid = await request(payment.header);
      const body = (await paid.json().catch(() => null)) as { error?: string } | null;
      const receipt = paid.headers.get(PAYMENT_RESPONSE_HEADER);
      const txHash = receipt ? decodePaymentResponseHeader(receipt).transaction : undefined;
      if (!paid.ok || !txHash) return { outcome: await turnedDown(payment, body?.error ?? `the seller answered HTTP ${paid.status}`), body: null };
      return { outcome: await paidIn(txHash), body };
    } catch (err) {
      return { outcome: failed(err instanceof Error ? err.message : String(err)), body: null };
    }
  };
  return {
    async buyReport(address, baseUrl, said) {
      const { outcome, body } = await purchase(`${baseUrl}/api/x402/payee-report`, { asset: xlmSacId, atMost: X402_UNIT_PRICE_STROOPS }, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address }),
      }, said);
      return { outcome, report: (body as { report?: PayeeReport } | null)?.report ?? null };
    },
    async buyPrice(said) {
      const { outcome, body } = await purchase(PRICE_SELLER.url, { asset: usdcSacId, atMost: PRICE_SELLER.maxStroops }, {}, said);
      const quote = body as { price_usd?: unknown; updated_at?: unknown } | null;
      // The seller's text reaches the page and the model, so only a plain number is taken from it.
      const priceUsd = /^\d{1,9}(?:\.\d{1,18})?$/.test(String(quote?.price_usd)) ? String(quote!.price_usd) : null;
      const at = Date.parse(String(quote?.updated_at));
      const price = priceUsd && { seller: PRICE_SELLER.name, url: PRICE_SELLER.url, priceUsd, updatedAt: Number.isNaN(at) ? null : new Date(at).toISOString() };
      return { outcome, price: price || null };
    },
    async pay(to, amountStroops, said) {
      try {
        const payment = await transfer(to, amountStroops);
        if (!payment.preflight.ok) return await refused(payment, said);
        refusals?.remember(vaultId, transactionOf(payment.payload));
        if (opts.maxSubmitStroops !== undefined && amountStroops > opts.maxSubmitStroops) {
          return {
            status: "allowed_not_sent",
            reason: `the contract allows it, but this shared demo only submits payments up to ${Number(opts.maxSubmitStroops) / 1e7} XLM`,
          };
        }
        if (StrKey.isValidMed25519PublicKey(to)) {
          const { status, hash } = await opts.facilitator.sendTransfer(payment.payload);
          if (status !== "SUCCESS") return failed(`transaction ${hash} ended as ${status}`);
          return await paidIn(hash);
        }
        const settled = await opts.facilitator.settle(payment.payload, payment.requirements);
        if (!settled.success) return await turnedDown(payment, settled.errorReason ?? "settlement failed");
        return await paidIn(settled.transaction);
      } catch (err) {
        return { status: "failed", reason: (err instanceof Error ? err.message : String(err)).slice(0, 200) };
      }
    },
  };
}
