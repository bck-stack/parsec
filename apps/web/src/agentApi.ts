import { useEffect, useState } from "react";
import { askAgain } from "./askAgain.js";
import type { BucketSnapshot } from "./types.js";

export interface AgentInfo {
  enabled: boolean;
  vaultId: string | null;
  /** A local copy still has to deploy its own vault, which the first message does. */
  firstRunSetup?: boolean;
  supplier: string | null;
  /** Another company the agent can buy a price from. */
  outsideSeller?: { name: string; payTo: string } | null;
  strangerExample: string | null;
  maxMessageChars: number;
  systemPrompt: string;
}

export type Outcome =
  | { status: "paid"; txHash: string; explorerUrl: string; ledger?: number }
  | { status: "allowed_not_sent"; reason: string }
  | { status: "blocked"; contractError: { code: number; name: string; qualifiedName: string }; txHash?: string; explorerUrl?: string; ledger?: number }
  | { status: "failed"; reason: string };

export interface PayeeReport {
  address: string;
  exists: boolean;
  ageDays: number | null;
  xlmBalance: string | null;
  recentOperations: number;
  paymentsReceived: number;
  flags: string[];
}

export interface BoughtPrice {
  seller: string;
  url: string;
  priceUsd: string;
  updatedAt: string | null;
}

export interface Step {
  to: string;
  toLabel: "supplier" | "other" | "outside_seller";
  amountXlm: string;
  /** Set when the amount is not in XLM. */
  asset?: "USDC";
  reason: string;
  outcome: Outcome;
  report?: PayeeReport;
  price?: BoughtPrice;
}

export interface AgentRun {
  model: string;
  message: string;
  reply: string;
  vaultId?: string | null;
  steps: Step[];
  buckets?: { before: Partial<BucketSnapshot> | null; after: Partial<BucketSnapshot> | null };
}

const QUEUE_RETRIES = 4;

/** Sends one message to the live agent. `vaultId` is the wallet it pays from; without one it is the demo wallet. `brief` leaves out the closing sentence. */
export async function askAgent(message: string, vaultId?: string, onWait?: () => void, brief = false): Promise<AgentRun> {
  const ask = async () => {
    const res = await fetch("/api/agent/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message, ...(vaultId ? { vaultId } : {}), ...(brief ? { brief } : {}) }),
    });
    return { res, body: (await res.json()) as AgentRun & { error?: string; reason?: string; retryAfterSecs?: number } };
  };
  let { res, body } = await ask();
  // Too many visitors at once: keep the place and ask again, for about a minute.
  for (let i = 0; i < QUEUE_RETRIES && body.reason === "queue"; i++) {
    onWait?.();
    await new Promise((r) => setTimeout(r, (body.retryAfterSecs ?? 15) * 1000));
    ({ res, body } = await ask());
  }
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

/** What the live agent of this API is; null while it is unknown. */
export function useAgentInfo(): AgentInfo | null {
  const [info, setInfo] = useState<AgentInfo | null>(null);
  useEffect(() => {
    let live = true;
    const stop = askAgain(async () => {
      const res = await fetch("/api/agent");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const seen = (await res.json()) as AgentInfo;
      if (live) setInfo(seen);
    });
    return () => {
      live = false;
      stop();
    };
  }, []);
  return info;
}
