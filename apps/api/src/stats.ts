import fs from "node:fs";
import {
  CANONICALIZATION_NOTE,
  HEARTBEAT_FINGERPRINT_FIELDS,
  type LiveGuardRun,
  fingerprint,
  sealStatsPayload,
  verifyLiveGuardRun,
} from "@parsec/sdk";
import type { NamedPriceSource } from "./relay.js";
import type { TtlStatus } from "./ttl.js";

export const MAX_SESSION_RUNS = 100;
export const MAX_RUN_LOG = 100;
export const MAX_SNAPSHOTS = 50;

export interface LoadedLiveRuns {
  path: string | null;
  runs: LiveGuardRun[];
  error: string | null;
}

/** Reads `deployments/live-runs.json` (re-read only when its mtime changes). */
export class LiveRunsFileCache {
  private cached: { mtimeMs: number; value: LoadedLiveRuns } | null = null;

  constructor(private readonly filePath: string | undefined) {}

  load(): LoadedLiveRuns {
    const p = this.filePath;
    if (!p || !fs.existsSync(p)) return { path: p ?? null, runs: [], error: "deployments/live-runs.json not found; run pnpm heartbeat" };
    try {
      const mtimeMs = fs.statSync(p).mtimeMs;
      if (this.cached && this.cached.mtimeMs === mtimeMs) return this.cached.value;
      const raw = JSON.parse(fs.readFileSync(p, "utf8")) as { runs?: unknown };
      const runs = Array.isArray(raw.runs) ? (raw.runs as LiveGuardRun[]) : [];
      const value = { path: p, runs, error: null };
      this.cached = { mtimeMs, value };
      return value;
    } catch (err) {
      return { path: p, runs: [], error: `live-runs.json unreadable: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
}

export interface RunLogEntry {
  id: string;
  source: LiveGuardRun["source"];
  finishedAt: string;
  latestLedger: number;
  xlmUsd: number;
  usdcUsd: number;
  passed: number;
  total: number;
  verified: boolean;
  fingerprint: string;
  fingerprintValid: boolean;
}

export function runLogEntry(run: LiveGuardRun, prefix: string): RunLogEntry {
  return {
    id: `${prefix}${run.run}`,
    source: run.source,
    finishedAt: run.finishedAt,
    latestLedger: run.latestLedger,
    xlmUsd: run.prices?.XLM?.priceUsd ?? 0,
    usdcUsd: run.prices?.USDC?.priceUsd ?? 0,
    passed: run.passed,
    total: run.total,
    verified: run.verified,
    fingerprint: run.fingerprint,
    fingerprintValid: verifyLiveGuardRun(run).valid,
  };
}

export interface StatsInputs {
  generatedAt: string;
  network: string;
  telemetry: {
    protocolVersion: number | null;
    latestLedger: number | null;
    xlm: { priceUsd: number; priceE7: string; timestampMedian: string; sourcesUsed: number; spreadBps: number } | null;
    usdc: { priceUsd: number; priceE7: string; timestampMedian: string; sourcesUsed: number; spreadBps: number; depegHealthy: boolean } | null;
  };
  priceSources?: NamedPriceSource[];
  contracts: {
    priceGuardId: string;
    fleetManagerId: string;
    channelId: string;
    treasuryVaults: string[];
    redstoneAdapterId?: string;
    chainlinkAdapterId?: string;
    hiddenLimitsId?: string;
    usdPolicyId?: string;
    smartAccountVerifierId?: string;
    batchId?: string;
    stopCardId?: string;
    x402VaultId?: string;
    fleetVaults?: string[];
    /** The stop card for drills with its switch and wallet. */
    alarmDrill?: string[];
  };
  proofCount: number;
  recorded: LoadedLiveRuns;
  sessionRuns: LiveGuardRun[];
  channel: { channelId: string; lastSeq: number; settledStroops: string; depositStroops: string } | null;
  sessionSettlements: number;
  sessionSpendBlocks: number;
  sessionRedteamBlocks: number;
  webhookEvents: number;
  ttl: TtlStatus | null;
  liveErrors: string[];
}

/** Builds the `/api/stats` payload and seals it with `sha256` over its canonical JSON. */
export function buildStatsPayload(i: StatsInputs) {
  const recorded = i.recorded.runs;
  const recordedValid = recorded.filter((r) => verifyLiveGuardRun(r).valid);
  const allRuns = [...recorded, ...i.sessionRuns];
  const ledgers = allRuns.map((r) => r.latestLedger).filter((n) => Number.isFinite(n));
  const capBlocks = allRuns.filter((r) => r.simulations?.block20Xlm && !r.simulations.block20Xlm.allowed).length;
  const runLog = [
    ...i.sessionRuns.map((r) => runLogEntry(r, "S")),
    ...[...recorded].reverse().map((r) => runLogEntry(r, "#")),
  ].slice(0, MAX_RUN_LOG);
  const deployedContracts = new Set(Object.values(i.contracts).flat().filter(Boolean));
  const prices = { XLM: i.telemetry.xlm, USDC: i.telemetry.usdc };

  return sealStatsPayload({
    schema: "parsec-stats/v1",
    generatedAt: i.generatedAt,
    network: i.network,
    protocolVersion: i.telemetry.protocolVersion,
    latestLedger: i.telemetry.latestLedger,
    contracts: { deployed: deployedContracts.size, ids: i.contracts },
    proofs: { count: i.proofCount, source: "deployments/testnet.json" },
    heartbeat: {
      file: "deployments/live-runs.json",
      fileError: i.recorded.error,
      recordedRuns: recorded.length,
      recordedVerified: recorded.filter((r) => r.verified).length,
      recordedValidFingerprints: recordedValid.length,
      sessionRuns: i.sessionRuns.length,
      sessionVerified: i.sessionRuns.filter((r) => r.verified).length,
      totalRuns: allRuns.length,
      totalVerified: allRuns.filter((r) => r.verified).length,
      firstRunAt: recorded[0]?.startedAt ?? i.sessionRuns[i.sessionRuns.length - 1]?.startedAt ?? null,
      lastRunAt: i.sessionRuns[0]?.finishedAt ?? recorded[recorded.length - 1]?.finishedAt ?? null,
      ledgerRange: ledgers.length ? [Math.min(...ledgers), Math.max(...ledgers)] : null,
      fingerprintFields: HEARTBEAT_FINGERPRINT_FIELDS,
      xlmSpent: "0",
      runLog,
    },
    prices: { ...prices, sources: i.priceSources ?? [], fingerprint: prices.XLM && prices.USDC ? fingerprint(prices) : null },
    mpp: {
      channelId: i.channel?.channelId ?? null,
      lastSeq: i.channel?.lastSeq ?? null,
      settledStroops: i.channel?.settledStroops ?? null,
      depositStroops: i.channel?.depositStroops ?? null,
      sessionSettlements: i.sessionSettlements,
      rateStroopsPerToken: "10000",
    },
    blocked: {
      sessionSpendBlocks: i.sessionSpendBlocks,
      sessionRedteamBlocks: i.sessionRedteamBlocks,
      heartbeatCapBlocks: capBlocks,
      total: i.sessionSpendBlocks + i.sessionRedteamBlocks + capBlocks,
    },
    webhooks: { signedEvents: i.webhookEvents },
    ttl: i.ttl ?? { status: "unavailable" },
    liveErrors: i.liveErrors,
    integrity: { algorithm: "SHA-256", canonicalization: CANONICALIZATION_NOTE, covers: "every member except sha256" },
  });
}

export type StatsPayload = ReturnType<typeof buildStatsPayload>;

/** In-memory, content-addressed frozen snapshots (newest kept, at most 50). */
export class SnapshotStore {
  private readonly items = new Map<string, { frozenAt: string; snapshot: StatsPayload }>();

  freeze(snapshot: StatsPayload): { sha256: string; frozenAt: string; snapshot: StatsPayload } {
    const existing = this.items.get(snapshot.sha256);
    if (existing) return { sha256: snapshot.sha256, ...existing };
    const entry = { frozenAt: new Date().toISOString(), snapshot };
    this.items.set(snapshot.sha256, entry);
    while (this.items.size > MAX_SNAPSHOTS) {
      const oldest = this.items.keys().next().value;
      if (oldest === undefined) break;
      this.items.delete(oldest);
    }
    return { sha256: snapshot.sha256, ...entry };
  }

  get(sha: string) {
    const entry = this.items.get(sha);
    return entry ? { sha256: sha, ...entry } : null;
  }

  get size(): number {
    return this.items.size;
  }
}
