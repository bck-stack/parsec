import { hash as sha256 } from "@stellar/stellar-sdk";
import { bytesToHex } from "./pq-payloads.js";

/**
 * Canonical JSON used for every Parsec SHA-256 fingerprint (heartbeat runs, `/api/stats`,
 * frozen snapshots). Object keys are sorted by UTF-16 code unit, there is no whitespace,
 * `undefined` object members are omitted, bigints become decimal strings, byte arrays become
 * lowercase hex, and non-finite numbers are rejected. Node and the browser produce identical
 * bytes for the same value, so a browser can re-derive the hash with `crypto.subtle`.
 */
export function canonicalJson(value: unknown): string {
  return encode(value, new Set());
}

function encode(value: unknown, seen: Set<object>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) {
        throw new Error(`canonicalJson: non-finite number ${String(value)} is not allowed`);
      }
      return JSON.stringify(value);
    case "bigint":
      return JSON.stringify(value.toString());
    case "undefined":
      return "null";
    case "function":
    case "symbol":
      throw new Error(`canonicalJson: ${typeof value} values are not allowed`);
    default:
      break;
  }
  if (value instanceof Uint8Array) return JSON.stringify(bytesToHex(value));
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  const obj = value as object;
  if (seen.has(obj)) throw new Error("canonicalJson: circular reference");
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      return `[${obj.map((item) => encode(item, seen)).join(",")}]`;
    }
    const entries = Object.entries(obj as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${encode(v, seen)}`).join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

/** Lowercase hex SHA-256 of a UTF-8 string or raw bytes. */
export function sha256Hex(data: string | Uint8Array): string {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  return bytesToHex(new Uint8Array(sha256(bytes)));
}

/** `sha256(canonicalJson(value))`. */
export function fingerprint(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

/** Name of the self-hash member of a `/api/stats` payload or frozen snapshot. */
export const STATS_HASH_FIELD = "sha256";

export const CANONICALIZATION_NOTE =
  "canonical JSON: keys sorted, no whitespace, undefined omitted, bigint as decimal string; SHA-256 over UTF-8";

/** Hash of a stats payload: every member except `sha256` itself. */
export function statsPayloadHash(payload: Record<string, unknown>): string {
  const { [STATS_HASH_FIELD]: _omit, ...rest } = payload;
  void _omit;
  return fingerprint(rest);
}

/** Adds the `sha256` member to a stats payload. */
export function sealStatsPayload<T extends Record<string, unknown>>(payload: T): T & { sha256: string } {
  return { ...payload, sha256: statsPayloadHash(payload) };
}

export function verifyStatsPayload(payload: Record<string, unknown>): { valid: boolean; expected: string; actual: string } {
  const expected = String(payload[STATS_HASH_FIELD] ?? "");
  const actual = statsPayloadHash(payload);
  return { valid: expected.length === 64 && expected === actual, expected, actual };
}

/* ------------------------------------------------------------------------------------------ */
/* Live guard heartbeat runs (scripts/run-live-heartbeat.mjs, POST /api/stats/check).          */
/* ------------------------------------------------------------------------------------------ */

export interface GuardQuote {
  priceUsd: number;
  priceE7: string;
  timestampMedian: string;
  sourcesUsed: number;
  spreadBps: number;
}

export interface GuardPolicySnapshot {
  agent: string;
  perTxUsdCapE7: string;
  dailyUsdCapE7: string;
  minIntervalSecs: string;
  expiresAt: string;
  allowlistCount: number;
  revoked: boolean;
}

export interface GuardSpendSimulation {
  amountXlm: number;
  allowed: boolean;
  usdE7: string | null;
  errorCode: string;
  errorName: string;
}

/** Raw read-only observations of one live guard check (no submission, 0 XLM). */
export interface LiveGuardObservation {
  source: "heartbeat-script" | "api-session";
  startedAt: string;
  finishedAt: string;
  elapsedMs: number;
  network: string;
  protocolVersion: number;
  latestLedger: number;
  prices: { XLM: GuardQuote; USDC: GuardQuote & { depegHealthy: boolean } };
  vaultAlpha: {
    contractId: string;
    policy: GuardPolicySnapshot | null;
    buckets: { cold_pq: string; tax_reserve: string; agent_hot: string; total_tracked: string } | null;
  };
  simulations: { allow2Xlm: GuardSpendSimulation; block20Xlm: GuardSpendSimulation };
  fleet: { fleetManagerId: string; mode: "NORMAL" | "LOCKDOWN"; lockdownActive: boolean; activeWasmHash: string; pqNonce: string };
  /**
   * Guardian commitment check: the live `get_guardian` of Vault Alpha and the fleet manager's
   * guardian versus the pinned deployment commitment. Absent on runs recorded before the check
   * existed; when present it adds an 8th check that fails on any guardian change.
   */
  guardian?: GuardianCommitmentObservation;
}

export interface GuardianCommitmentObservation {
  /**
   * Pinned vault custody guardian pk_hash (deployments/testnet.json `vaultGuardianPkHashHex`,
   * else `guardianPkHashHex`), or null if unknown.
   */
  expectedPkHashHex: string | null;
  /**
   * Pinned fleet lockdown guardian pk_hash (`fleetGuardianPkHashHex`). Absent on runs recorded
   * before the keys were separated, when one commitment covered both contracts.
   */
  expectedFleetPkHashHex?: string | null;
  vaultAlphaParamSet: number | null;
  vaultAlphaPkHashHex: string | null;
  fleetManagerPkHashHex: string | null;
  /** True only when each live commitment equals its pinned commitment. */
  matches: boolean;
}

export interface LiveGuardCheck {
  name: string;
  pass: boolean;
  detail: string;
}

export interface LiveGuardRun extends LiveGuardObservation {
  run: number;
  checks: LiveGuardCheck[];
  passed: number;
  total: number;
  verified: boolean;
  submitted: false;
  xlmSpent: "0";
  /** `sha256(canonicalJson(pick(run, HEARTBEAT_FINGERPRINT_FIELDS)))`. */
  fingerprint: string;
}

/** Live state covered by a run fingerprint: network, ledger, Reflector prices, policy, simulations, fleet. */
export const HEARTBEAT_FINGERPRINT_FIELDS = [
  "network",
  "protocolVersion",
  "latestLedger",
  "prices",
  "vaultAlpha",
  "simulations",
  "fleet",
  // Optional: omitted from canonical JSON when absent, so earlier runs keep their fingerprints.
  "guardian",
] as const;

export const HEARTBEAT_CHECK_NAMES = [
  "Soroban RPC on Protocol 30",
  "Reflector XLM/USD live via parsec-price-guard",
  "Reflector USDC/USD inside $0.98 to $1.02",
  "Vault Alpha AgentPolicy live (get_agent_policy)",
  "agent_spend 2 XLM allowed (simulation)",
  "agent_spend 20 XLM blocked #13 (simulation)",
  "Fleet NORMAL (get_fleet_status)",
] as const;

/** 8th check, evaluated only when the observation carries `guardian`. */
export const GUARDIAN_CHECK_NAME = "Guardian commitment unchanged (get_guardian)";

export const USDC_DEPEG_BAND = 0.02;

export function heartbeatFingerprintInput(run: Pick<LiveGuardObservation, (typeof HEARTBEAT_FINGERPRINT_FIELDS)[number]>) {
  const out: Record<string, unknown> = {};
  for (const field of HEARTBEAT_FINGERPRINT_FIELDS) out[field] = run[field];
  return out;
}

export function heartbeatFingerprint(run: Pick<LiveGuardObservation, (typeof HEARTBEAT_FINGERPRINT_FIELDS)[number]>): string {
  return fingerprint(heartbeatFingerprintInput(run));
}

/** Evaluates the 7 guard checks (8 with the guardian commitment check) for an observation. */
export function evaluateGuardChecks(obs: LiveGuardObservation): LiveGuardCheck[] {
  const { XLM, USDC } = obs.prices;
  const policy = obs.vaultAlpha.policy;
  const allow = obs.simulations.allow2Xlm;
  const block = obs.simulations.block20Xlm;
  const capUsd = policy ? Number(policy.perTxUsdCapE7) / 1e7 : null;
  const values = [
    [obs.protocolVersion === 30, `protocolVersion ${obs.protocolVersion}, ledger ${obs.latestLedger}`],
    [XLM.priceUsd > 0 && XLM.sourcesUsed > 0, `XLM $${XLM.priceUsd.toFixed(4)} (${XLM.sourcesUsed} source, ${XLM.spreadBps} bps)`],
    [Math.abs(USDC.priceUsd - 1) <= USDC_DEPEG_BAND, `USDC $${USDC.priceUsd.toFixed(4)}`],
    [
      policy !== null && !policy.revoked && BigInt(policy.perTxUsdCapE7) > 0n,
      policy ? `per-tx cap $${capUsd?.toFixed(2)}, daily $${(Number(policy.dailyUsdCapE7) / 1e7).toFixed(2)}, ${policy.allowlistCount} allowlisted` : "no policy",
    ],
    [allow.allowed, allow.allowed ? `ALLOWED usd_e7 ${allow.usdE7}` : `${allow.errorName} (${allow.errorCode})`],
    [!block.allowed && block.errorCode === "ContractError #13", block.allowed ? "ALLOWED (expected #13)" : `${block.errorName} (${block.errorCode})`],
    [!obs.fleet.lockdownActive, `mode ${obs.fleet.mode}, nonce ${obs.fleet.pqNonce}`],
  ] as const;
  const checks: LiveGuardCheck[] = values.map(([pass, detail], i) => ({ name: HEARTBEAT_CHECK_NAMES[i]!, pass, detail }));
  if (obs.guardian) {
    const g = obs.guardian;
    const short = (h: string | null) => (h ? `${h.slice(0, 12)}...` : "unreadable");
    checks.push({
      name: GUARDIAN_CHECK_NAME,
      pass: g.matches,
      detail: g.matches
        ? g.expectedFleetPkHashHex && g.expectedFleetPkHashHex !== g.expectedPkHashHex
          ? `vault guardian ${short(g.expectedPkHashHex)}, separate fleet guardian ${short(g.expectedFleetPkHashHex)} (ML-DSA-${g.vaultAlphaParamSet ?? "?"})`
          : `vault + fleet guardian pk_hash ${short(g.expectedPkHashHex)} (ML-DSA-${g.vaultAlphaParamSet ?? "?"})`
        : `GUARDIAN CHANGED: expected vault ${short(g.expectedPkHashHex)} / fleet ${short(g.expectedFleetPkHashHex ?? g.expectedPkHashHex)}, live vault ${short(g.vaultAlphaPkHashHex)}, fleet ${short(g.fleetManagerPkHashHex)}`,
    });
  }
  return checks;
}

/** Turns raw observations into a numbered, fingerprinted run. */
export function finalizeLiveGuardRun(obs: LiveGuardObservation, run: number): LiveGuardRun {
  const checks = evaluateGuardChecks(obs);
  const passed = checks.filter((c) => c.pass).length;
  return {
    run,
    ...obs,
    checks,
    passed,
    total: checks.length,
    verified: passed === checks.length,
    submitted: false,
    xlmSpent: "0",
    fingerprint: heartbeatFingerprint(obs),
  };
}

/** Recomputes a run fingerprint and checks its shape. */
export function verifyLiveGuardRun(run: LiveGuardRun): { valid: boolean; expected: string; actual: string } {
  const expected = String(run?.fingerprint ?? "");
  let actual = "";
  try {
    actual = heartbeatFingerprint(run);
  } catch {
    actual = "";
  }
  return { valid: /^[0-9a-f]{64}$/.test(expected) && expected === actual, expected, actual };
}

/** Schema of `deployments/live-runs.json`. */
export interface LiveRunsFile {
  schema: "parsec-live-runs/v1";
  description: string;
  network: string;
  rpcUrl: string;
  contracts: { vaultAlpha: string; priceGuard: string; fleetManager: string };
  fingerprint: { algorithm: "SHA-256"; canonicalization: string; fields: readonly string[] };
  generatedAt: string;
  runCount: number;
  verifiedCount: number;
  runs: LiveGuardRun[];
}
