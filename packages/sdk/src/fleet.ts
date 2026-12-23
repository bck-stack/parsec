import type { PqAlgorithm } from "./pq-payloads.js";
import { PQ_ALGORITHMS, PQ_KEY_COMMITMENT_BYTES, pqStorageFootprint } from "./policy.js";

/** Input bounds of the Fleet Exposure & Rent Savings Calculator. */
export const FLEET_CALCULATOR_LIMITS = {
  agents: { min: 1, max: 50, step: 1, default: 5 },
  treasuryUsd: { min: 1_000, max: 500_000, step: 1_000, default: 25_000 },
  perTxCapUsd: { min: 1, max: 500, step: 1, default: 50 },
  alg: { default: "ml-dsa-65" as PqAlgorithm },
} as const;

/** Approximate Stellar ledger close time used for latency estimates. */
export const LEDGER_CLOSE_SECONDS = 5;

export interface FleetExposureInput {
  /** AI agents in the fleet; each one runs from its own vault (1 to 50). */
  agents: number;
  /** Total treasury balance in USD (1,000 to 500,000). */
  treasuryUsd: number;
  /** Guardian-signed per-transaction USD cap (1 to 500). */
  perTxCapUsd: number;
  alg: PqAlgorithm;
  /** Live Reflector XLM/USD price, used to express the cap in XLM. */
  xlmPriceUsd?: number | null;
}

export interface FleetExposureResult {
  input: FleetExposureInput;
  loss: {
    /** Without an on-chain cap a leaked agent key can move the whole treasury in one call. */
    withoutParsecUsd: number;
    /** With Parsec one call can move at most the per-tx cap (`TreasuryError::PerTxCapExceeded`, #13). */
    withParsecUsd: number;
    /** Share of single-call exposure removed, floored to 0.1% so it is never overstated. */
    reductionPct: number;
    /** Every agent compromised at once, one call each, before the freeze lands. */
    allAgentsOneCallUsd: number;
    /** The per-tx cap in XLM at the live Reflector price (null without a price). */
    capInXlm: number | null;
  };
  freeze: {
    /** One upgrade or pause transaction per vault. */
    withoutParsecTxs: number;
    withoutParsecLedgers: number;
    withoutParsecSeconds: number;
    /** One CAP-85 ExternalRef repoint freezes every vault in the fleet. */
    withParsecTxs: 1;
    withParsecLedgers: 1;
    withParsecSeconds: number;
    txsSaved: number;
  };
  storage: {
    alg: PqAlgorithm;
    pkBytes: number;
    commitmentBytes: number;
    rawBytesTotal: number;
    commitmentBytesTotal: number;
    savedBytesTotal: number;
    savedPct: number;
  };
}

function assertRange(name: string, value: number, min: number, max: number): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(`${name} must be between ${min} and ${max} (got ${String(value)})`);
  }
}

/** Clamps a slider or text value into the calculator's bounds. */
export function clampFleetInput(name: "agents" | "treasuryUsd" | "perTxCapUsd", value: number): number {
  const lim = FLEET_CALCULATOR_LIMITS[name];
  if (!Number.isFinite(value)) return lim.default;
  const v = name === "agents" ? Math.round(value) : value;
  return Math.min(lim.max, Math.max(lim.min, v));
}

/**
 * Fleet exposure math grounded in the deployed contracts: the per-tx cap checked by
 * `agent_spend` before any transfer, the 1-ledger CAP-85 fleet lockdown, and the 36-byte
 * `PqKeyCommitment` stored instead of the raw ML-DSA public key.
 */
export function computeFleetExposure(input: FleetExposureInput): FleetExposureResult {
  const L = FLEET_CALCULATOR_LIMITS;
  assertRange("agents", input.agents, L.agents.min, L.agents.max);
  if (!Number.isInteger(input.agents)) throw new RangeError("agents must be a whole number");
  assertRange("treasuryUsd", input.treasuryUsd, L.treasuryUsd.min, L.treasuryUsd.max);
  assertRange("perTxCapUsd", input.perTxCapUsd, L.perTxCapUsd.min, L.perTxCapUsd.max);
  if (!PQ_ALGORITHMS.includes(input.alg)) throw new RangeError(`Unknown ML-DSA parameter set: ${String(input.alg)}`);

  const withoutParsecUsd = input.treasuryUsd;
  const withParsecUsd = Math.min(input.perTxCapUsd, input.treasuryUsd);
  const reductionPct = Math.floor(((withoutParsecUsd - withParsecUsd) / withoutParsecUsd) * 1000 + 1e-9) / 10;
  const price = input.xlmPriceUsd;
  const capInXlm = typeof price === "number" && Number.isFinite(price) && price > 0 ? withParsecUsd / price : null;

  const n = input.agents;
  const fp = pqStorageFootprint(input.alg);
  const rawBytesTotal = n * fp.pkBytes;
  const commitmentBytesTotal = n * PQ_KEY_COMMITMENT_BYTES;

  return {
    input,
    loss: {
      withoutParsecUsd,
      withParsecUsd,
      reductionPct,
      allAgentsOneCallUsd: Math.min(n * input.perTxCapUsd, input.treasuryUsd),
      capInXlm,
    },
    freeze: {
      withoutParsecTxs: n,
      withoutParsecLedgers: n,
      withoutParsecSeconds: n * LEDGER_CLOSE_SECONDS,
      withParsecTxs: 1,
      withParsecLedgers: 1,
      withParsecSeconds: LEDGER_CLOSE_SECONDS,
      txsSaved: n - 1,
    },
    storage: {
      alg: input.alg,
      pkBytes: fp.pkBytes,
      commitmentBytes: PQ_KEY_COMMITMENT_BYTES,
      rawBytesTotal,
      commitmentBytesTotal,
      savedBytesTotal: rawBytesTotal - commitmentBytesTotal,
      savedPct: fp.savedPct,
    },
  };
}
