import type { Express } from "express";
import type { ApiConfig } from "./config.js";
import { type SessionEntry, errText } from "./context.js";
import { type AuditRecord, buildProofAuditRecords, eventAuditRecords, toCsv } from "./discovery.js";
import type { ParsecRelay } from "./relay.js";

const MAX_SESSION_EVENTS = 200;
const AUDIT_EVENTS_TTL_MS = 30_000;

/** What this process relayed and simulated, together with the recorded proofs and recent contract events. */
export function createAuditLog(deps: { config: ApiConfig; relay: ParsecRelay; eventsTimeoutMs?: number }) {
  const { config, relay } = deps;
  const sessionEvents: AuditRecord[] = [];

  function recordSession(entry: SessionEntry) {
    sessionEvents.unshift({
      source: "session",
      timestamp: new Date().toISOString(),
      ...entry,
      explorerUrl: entry.explorerUrl ?? (entry.txHash ? `https://stellar.expert/explorer/testnet/tx/${entry.txHash}` : ""),
    });
    if (sessionEvents.length > MAX_SESSION_EVENTS) sessionEvents.length = MAX_SESSION_EVENTS;
  }

  let eventsCache: { at: number; value: Awaited<ReturnType<typeof loadRpcEvents>> } | null = null;
  async function loadRpcEvents() {
    const { contracts } = config.deployment;
    const contractIds = [contracts.treasuryVaults[0] ?? "", contracts.fleetManagerId].filter(Boolean);
    const timeoutMs = deps.eventsTimeoutMs ?? 12_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        relay.getRecentContractEvents({ contractIds, limit: 100 }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`getEvents timed out after ${timeoutMs} ms`)), timeoutMs);
        }),
      ]);
      return {
        status: "ok" as const,
        contracts: contractIds,
        startLedger: result.startLedger,
        latestLedger: result.latestLedger,
        reason: null,
        records: eventAuditRecords(result.events).slice(0, 50),
      };
    } catch (err) {
      return {
        status: "unavailable" as const,
        contracts: contractIds,
        startLedger: null,
        latestLedger: null,
        reason: `${errText(err)}. Soroban RPC keeps about 7 days of events; the deployment proofs above remain verifiable on Horizon and stellar.expert.`,
        records: [] as AuditRecord[],
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async function getRpcEvents() {
    if (eventsCache && Date.now() - eventsCache.at < AUDIT_EVENTS_TTL_MS) return eventsCache.value;
    const value = await loadRpcEvents();
    if (value.status === "ok") eventsCache = { at: Date.now(), value };
    return value;
  }

  async function buildAuditLog() {
    const proofs = buildProofAuditRecords(config.deployment);
    const rpcEvents = await getRpcEvents();
    const session = [...sessionEvents];
    return {
      generatedAt: new Date().toISOString(),
      network: config.deployment.network,
      protocolVersion: 30,
      counts: { proofs: proofs.length, session: session.length, rpcEvents: rpcEvents.records.length },
      proofs,
      session,
      rpcEvents,
      records: [...session, ...rpcEvents.records, ...proofs],
    };
  }

  function registerAuditRoutes(app: Express): void {
    app.get("/api/audit-log", async (_req, res) => {
      res.status(200).json(await buildAuditLog());
    });

    app.get("/api/audit-log.csv", async (_req, res) => {
      const log = await buildAuditLog();
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="parsec-audit-log.csv"');
      res.status(200).send(toCsv(log.records));
    });
  }

  return { recordSession, registerAuditRoutes };
}
