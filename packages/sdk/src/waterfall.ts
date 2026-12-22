/** Basis points denominator used by `parsec_types::SplitRule` (100.00% = 10,000 bps). */
export const BPS_DENOMINATOR = 10_000;

/** Stroops per XLM (7 decimals). */
export const STROOPS_PER_XLM = 10_000_000n;

export interface SplitBps {
  coldBps: number;
  reserveBps: number;
  hotBps: number;
}

/** The fleet `DefaultSplit`: 70% ColdPq, 20% TaxReserve, 10% AgentHot. */
export const DEFAULT_SPLIT_BPS: SplitBps = { coldBps: 7000, reserveBps: 2000, hotBps: 1000 };

export interface PartitionedStroops {
  cold: bigint;
  reserve: bigint;
  hot: bigint;
}

function isValidSplit(split: SplitBps): boolean {
  const parts = [split.coldBps, split.reserveBps, split.hotBps];
  return (
    parts.every((p) => Number.isInteger(p) && p >= 0 && p <= BPS_DENOMINATOR) &&
    parts.reduce((a, b) => a + b, 0) === BPS_DENOMINATOR
  );
}

/**
 * Mirrors `parsec_types::SplitRule::partition` exactly: cold and reserve are floored,
 * and AgentHot receives the remainder so no rounding dust is ever lost.
 */
export function partitionStroops(amount: bigint, split: SplitBps = DEFAULT_SPLIT_BPS): PartitionedStroops {
  if (amount <= 0n) {
    throw new Error("Deposit amount must be greater than 0 stroops");
  }
  if (!isValidSplit(split)) {
    throw new Error("Split must be three whole bps values that sum to 10,000");
  }
  const denom = BigInt(BPS_DENOMINATOR);
  const cold = (amount * BigInt(split.coldBps)) / denom;
  const reserve = (amount * BigInt(split.reserveBps)) / denom;
  const hot = amount - cold - reserve;
  return { cold, reserve, hot };
}

/** Parses a decimal XLM amount with up to 7 decimals into stroops. */
export function xlmToStroops(xlm: string | number): bigint {
  const text = typeof xlm === "number" ? xlm.toFixed(7) : xlm.trim();
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(text);
  if (!m) {
    throw new Error(`Invalid XLM amount "${String(xlm)}" (use digits with up to 7 decimals)`);
  }
  return BigInt(m[1] ?? "0") * STROOPS_PER_XLM + BigInt((m[2] ?? "").padEnd(7, "0"));
}

/** Formats stroops as an exact 7-decimal XLM string (no floating point). */
export function stroopsToXlm(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / STROOPS_PER_XLM;
  const frac = (abs % STROOPS_PER_XLM).toString().padStart(7, "0");
  return `${negative ? "-" : ""}${whole.toString()}.${frac}`;
}

export type WaterfallBucket = "ColdPq" | "TaxReserve" | "AgentHot";

export interface WaterfallRow {
  bucket: WaterfallBucket;
  bps: number;
  stroops: bigint;
  xlm: string;
  /** USD value at the supplied XLM/USD price, or `null` when no live price is available. */
  usd: number | null;
}

export interface WaterfallPreview {
  totalStroops: bigint;
  totalXlm: string;
  totalUsd: number | null;
  rows: WaterfallRow[];
}

/** Builds the 70/20/10 (or custom) bucket preview for a deposit at a live XLM/USD price. */
export function previewWaterfall(
  amountXlm: string | number,
  xlmPriceUsd: number | null,
  split: SplitBps = DEFAULT_SPLIT_BPS
): WaterfallPreview {
  const total = xlmToStroops(amountXlm);
  const parts = partitionStroops(total, split);
  const price = xlmPriceUsd !== null && Number.isFinite(xlmPriceUsd) && xlmPriceUsd > 0 ? xlmPriceUsd : null;
  const usd = (stroops: bigint) => (price === null ? null : (Number(stroops) / 1e7) * price);
  const row = (bucket: WaterfallBucket, bps: number, stroops: bigint): WaterfallRow => ({
    bucket,
    bps,
    stroops,
    xlm: stroopsToXlm(stroops),
    usd: usd(stroops),
  });
  return {
    totalStroops: total,
    totalXlm: stroopsToXlm(total),
    totalUsd: usd(total),
    rows: [
      row("ColdPq", split.coldBps, parts.cold),
      row("TaxReserve", split.reserveBps, parts.reserve),
      row("AgentHot", split.hotBps, parts.hot),
    ],
  };
}
