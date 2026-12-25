import type { Express } from "express";
import { type LiveGuardRun, finalizeLiveGuardRun } from "@parsec/sdk";
import { type ServerContext, errText } from "./context.js";
import type { LiveTelemetry, NamedPriceSource } from "./relay.js";
import { LiveRunsFileCache, MAX_SESSION_RUNS, SnapshotStore, buildStatsPayload } from "./stats.js";
import type { TtlStatus } from "./ttl.js";

const TELEMETRY_TTL_MS = 10_000;
const TTL_STATUS_TTL_MS = 60_000;
const SOURCES_TTL_MS = 30_000;

/** `/api/stats`: live telemetry, the checks of this session and snapshots under their own SHA-256. */
export function registerStatsRoutes(app: Express, ctx: ServerContext): { buildStats: () => Promise<ReturnType<typeof buildStatsPayload>> } {
  const { config, relay, rateLimit, requestOrigin, recordSession, webhooks, counters } = ctx;
  const vaultAlphaId = () => config.deployment.contracts.treasuryVaults[0] ?? "";

  const liveRuns = new LiveRunsFileCache(config.liveRunsPath);
  const sessionRuns: LiveGuardRun[] = [];
  let sessionRunCounter = 0;
  const snapshots = new SnapshotStore();
  let telemetryCache: { at: number; value: LiveTelemetry } | null = null;
  let sourcesCache: { at: number; value: NamedPriceSource[] } | null = null;
  let ttlCache: { at: number; value: TtlStatus } | null = null;

  async function getTelemetry(errors: string[]): Promise<LiveTelemetry> {
    if (telemetryCache && Date.now() - telemetryCache.at < TELEMETRY_TTL_MS) return telemetryCache.value;
    try {
      let value: LiveTelemetry;
      if (relay.getLiveTelemetry) {
        value = await relay.getLiveTelemetry();
      } else {
        const state = await relay.getState();
        const xlm = state.priceGuard as LiveTelemetry["xlm"] | null | undefined;
        const usdc = state.usdcPriceGuard as (NonNullable<LiveTelemetry["xlm"]> & { depegHealthy?: boolean }) | null | undefined;
        const pick = (q: NonNullable<LiveTelemetry["xlm"]>) => ({
          priceUsd: q.priceUsd,
          priceE7: q.priceE7,
          timestampMedian: String(q.timestampMedian ?? ""),
          sourcesUsed: q.sourcesUsed,
          spreadBps: q.spreadBps,
        });
        value = {
          protocolVersion: (state.protocolVersion as number | undefined) ?? null,
          latestLedger: (state.latestLedger as number | null | undefined) ?? null,
          xlm: xlm ? pick(xlm) : null,
          usdc: usdc ? { ...pick(usdc), depegHealthy: usdc.depegHealthy ?? Math.abs(usdc.priceUsd - 1) <= 0.02 } : null,
        };
      }
      if (value.latestLedger === null) errors.push("telemetry: latest ledger unavailable");
      else telemetryCache = { at: Date.now(), value };
      return value;
    } catch (err) {
      errors.push(`telemetry: ${errText(err)}`);
      return { protocolVersion: null, latestLedger: null, xlm: null, usdc: null };
    }
  }

  async function getTtl(errors: string[]): Promise<TtlStatus | null> {
    if (!relay.getTtlStatus) return null;
    if (ttlCache && Date.now() - ttlCache.at < TTL_STATUS_TTL_MS) return ttlCache.value;
    try {
      const value = await relay.getTtlStatus();
      ttlCache = { at: Date.now(), value };
      return value;
    } catch (err) {
      errors.push(`ttl: ${errText(err)}`);
      return null;
    }
  }

  async function getSources(errors: string[]): Promise<NamedPriceSource[]> {
    if (!relay.getPriceSources) return [];
    if (sourcesCache && Date.now() - sourcesCache.at < SOURCES_TTL_MS) return sourcesCache.value;
    try {
      const value = await relay.getPriceSources();
      sourcesCache = { at: Date.now(), value };
      return value;
    } catch (err) {
      errors.push(`price sources: ${errText(err)}`);
      return [];
    }
  }

  async function buildStats() {
    const errors: string[] = [];
    const [telemetry, priceSources, ttl, cursor] = await Promise.all([
      getTelemetry(errors),
      getSources(errors),
      getTtl(errors),
      relay.getChannelCursor().catch((err: unknown) => {
        errors.push(`channel: ${errText(err)}`);
        return null;
      }),
    ]);
    const { contracts, alarmDrill: drill } = config.deployment;
    return buildStatsPayload({
      generatedAt: new Date().toISOString(),
      network: config.deployment.network || "testnet",
      telemetry,
      priceSources,
      contracts: {
        priceGuardId: contracts.priceGuardId,
        fleetManagerId: contracts.fleetManagerId,
        channelId: contracts.channelId,
        treasuryVaults: contracts.treasuryVaults,
        ...(contracts.redstoneAdapterId ? { redstoneAdapterId: contracts.redstoneAdapterId } : {}),
        ...(contracts.chainlinkAdapterId ? { chainlinkAdapterId: contracts.chainlinkAdapterId } : {}),
        ...(contracts.hiddenLimitsId ? { hiddenLimitsId: contracts.hiddenLimitsId } : {}),
        ...(contracts.usdPolicyId ? { usdPolicyId: contracts.usdPolicyId } : {}),
        ...(contracts.smartAccountVerifierId ? { smartAccountVerifierId: contracts.smartAccountVerifierId } : {}),
        ...(contracts.batchId ? { batchId: contracts.batchId } : {}),
        ...(contracts.stopCardId ? { stopCardId: contracts.stopCardId } : {}),
        ...(contracts.x402VaultId ? { x402VaultId: contracts.x402VaultId } : {}),
        ...(contracts.fleetVaults ? { fleetVaults: contracts.fleetVaults } : {}),
        ...(drill ? { alarmDrill: [drill.stopCardId, drill.killSwitchId, drill.vaultId] } : {}),
      },
      proofCount: Object.keys(config.deployment.proofs ?? {}).length,
      recorded: liveRuns.load(),
      sessionRuns,
      channel: cursor ? { channelId: config.deployment.activeChannelId || "1", ...cursor } : null,
      sessionSettlements: counters.settlements,
      sessionSpendBlocks: counters.spendBlocks,
      sessionRedteamBlocks: counters.redteamBlocks,
      webhookEvents: webhooks.list().length,
      ttl,
      liveErrors: errors,
    });
  }

  app.get("/api/stats", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(await buildStats());
  });

  app.post("/api/stats/check", rateLimit, async (_req, res) => {
    if (!relay.observeGuard) {
      return res.status(501).json({ error: "This relay does not support live guard checks" });
    }
    try {
      const obs = await relay.observeGuard("api-session");
      sessionRunCounter += 1;
      const run = finalizeLiveGuardRun(obs, sessionRunCounter);
      if (!run.verified) console.error(`[parsec-api] live guard check failed: ${run.passed}/${run.total} checks passed`);
      sessionRuns.unshift(run);
      if (sessionRuns.length > MAX_SESSION_RUNS) sessionRuns.length = MAX_SESSION_RUNS;
      recordSession({
        kind: "guard_check",
        label: `live guard check S${run.run}: ${run.passed}/${run.total} ${run.verified ? "VERIFIED" : "FAILED"}`,
        function: "simulateTransaction",
        contract: vaultAlphaId(),
        txHash: "",
        ledger: run.latestLedger,
        cpuInstructions: null,
        detail: `fingerprint=${run.fingerprint}`,
      });
      const recorded = liveRuns.load().runs.length;
      return res.status(201).json({
        run,
        totals: { recordedRuns: recorded, sessionRuns: sessionRuns.length, totalRuns: recorded + sessionRuns.length },
      });
    } catch (err) {
      return res.status(502).json({ error: errText(err) || "Live guard check failed" });
    }
  });

  app.get("/api/snapshot", async (req, res) => {
    const frozen = snapshots.freeze(await buildStats());
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      sha256: frozen.sha256,
      frozenAt: frozen.frozenAt,
      path: `/api/snapshot/${frozen.sha256}`,
      link: `${requestOrigin(req)}/?view=stats&snapshot=${frozen.sha256}`,
      note: "Frozen in this API process (up to 50 snapshots). Recompute the SHA-256 of the canonical snapshot without its sha256 member to verify it.",
      snapshot: frozen.snapshot,
    });
  });

  app.get("/api/snapshot/:sha256", (req, res) => {
    const sha = String(req.params.sha256 ?? "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha)) {
      return res.status(400).json({ error: "Expected a 64-character hex SHA-256" });
    }
    const found = snapshots.get(sha);
    if (!found) {
      return res.status(404).json({ error: "Snapshot not found in this API process (snapshots are kept in memory)" });
    }
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    return res.status(200).json({ sha256: found.sha256, frozenAt: found.frozenAt, snapshot: found.snapshot });
  });

  return { buildStats };
}
