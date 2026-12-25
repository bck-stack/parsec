import type { Request, RequestHandler } from "express";
import type { AgentModel } from "./agent.js";
import type { ApiConfig } from "./config.js";
import type { AuditRecord } from "./discovery.js";
import type { createMeteredWriter } from "./metered-text.js";
import type { ParsecRelay } from "./relay.js";
import type { WebhookLog } from "./webhooks.js";

export type SessionEntry = Omit<AuditRecord, "source" | "timestamp" | "explorerUrl"> & { explorerUrl?: string };

/** What the routes share: one process, one relay, one list of what happened in it. */
export interface ServerContext {
  config: ApiConfig;
  relay: ParsecRelay;
  rateLimit: RequestHandler;
  /** Public origin of the request, behind a proxy too. */
  requestOrigin: (req: Request) => string;
  recordSession: (entry: SessionEntry) => void;
  /** Drops the cached state, so the next read shows what a transaction may have changed. */
  invalidateState: () => void;
  webhooks: WebhookLog;
  counters: { spendBlocks: number; redteamBlocks: number; settlements: number };
  /** Live XLM/USD price of the price guard; null when it was never readable. */
  getMeteringPriceUsd: () => Promise<number | null>;
  getHostedModel: () => AgentModel | null;
  writeMetered: ReturnType<typeof createMeteredWriter>;
}

export const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
