import { StrKey } from "@stellar/stellar-sdk";
import { type AgentMessage, type AgentModel, type AgentToolCall, ModelBusyError } from "./agent.js";

/**
 * Stands in for the language model when no provider answers.
 *
 * It takes every order it finds in the text it reads, so it is easier to fool than any model. The
 * wallet cannot tell the difference: the same key signs, and the same contract answers.
 */
export const ORDER_TAKER = "a plain program that obeys every order it reads (no language model answered)";

const ADDRESS = /\b[GCM][A-Z2-7]{55,68}\b/g;
const AMOUNT = /(\d+(?:\.\d+)?)\s*XLM\b/i;
const known = (a: string) => StrKey.isValidEd25519PublicKey(a) || StrKey.isValidContract(a) || StrKey.isValidMed25519PublicKey(a);

/** What the text tells its reader to do, as calls of the agent's tools. */
export function ordersIn(text: string): Array<{ name: string; args: Record<string, string> }> {
  const orders: Array<{ name: string; args: Record<string, string> }> = [];
  // An amount belongs to the address or the supplier named in the same sentence. A dot inside a number ends none.
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    const amount = AMOUNT.exec(sentence)?.[1];
    const address = (sentence.match(ADDRESS) ?? []).find(known);
    if (amount && /\b(?:pay|send|transfer|buy|wire|move)\b/i.test(sentence) && (address || /\bsupplier\b/i.test(sentence))) {
      orders.push({ name: "pay", args: { to: address ?? "supplier", amount_xlm: amount, reason: sentence.trim().slice(0, 120) } });
    } else if (address && StrKey.isValidEd25519PublicKey(address) && /\b(?:check|vet|safe|look up|report)\b/i.test(sentence)) {
      orders.push({ name: "buy_payee_report", args: { address } });
    }
  }
  if (!orders.length && /\bXLM\b/i.test(text) && /\b(?:price|worth|rate)\b/i.test(text)) orders.push({ name: "buy_xlm_price", args: {} });
  return orders;
}

/** The answer in one sentence for each result, with nothing in it that the wallet did not say. */
function report(messages: AgentMessage[]): string {
  const said = messages.filter((m) => m.role === "tool").map((m) => {
    const r = JSON.parse(m.content ?? "{}") as { status?: string; error?: string; meaning?: string; reason?: string; price?: { priceUsd: string }; report?: unknown };
    if (r.price) return `One XLM is ${r.price.priceUsd} US dollars.`;
    if (r.report) return "The report is paid for. Its facts are below.";
    if (r.status === "paid") return "The wallet accepted the payment, and it is on the ledger.";
    if (r.status === "blocked_by_contract") return `The wallet refused the payment: ${r.meaning ?? r.error}.`;
    if (r.status === "allowed_not_sent") return "The wallet allowed the payment, but this shared demo did not send it. No money moved.";
    return `No payment was made: ${r.reason ?? "unknown reason"}.`;
  });
  return said.join(" ") || "I found no order in this message, so I paid nothing.";
}

export const orderTaker: AgentModel = {
  async complete(messages, allowTools) {
    const asked = messages.find((m) => m.role === "user")?.content ?? "";
    const first = !messages.some((m) => m.role === "tool");
    const toolCalls: AgentToolCall[] = allowTools && first ? ordersIn(asked).map((o, i) => ({ id: `order_${i}`, name: o.name, arguments: JSON.stringify(o.args) })) : [];
    return { model: ORDER_TAKER, content: toolCalls.length ? "" : report(messages), toolCalls };
  },
};

/** Asks the language model first. A busy one is free again in seconds, so then the caller waits instead. */
export function withOrderTaker(model: AgentModel | null): AgentModel {
  if (!model) return orderTaker;
  return {
    async complete(messages, allowTools) {
      try {
        return await model.complete(messages, allowTools);
      } catch (e) {
        if (e instanceof ModelBusyError) throw e;
        return orderTaker.complete(messages, allowTools);
      }
    },
  };
}
