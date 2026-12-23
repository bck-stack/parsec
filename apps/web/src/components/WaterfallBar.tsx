import { useEffect, useRef, useState } from "react";
import type { BucketSnapshot } from "../types.js";
import { formatInt, formatXlm } from "../format.js";

interface Segment {
  key: keyof Omit<BucketSnapshot, "total_tracked">;
  label: string;
  /** One-word label for the compact layout. */
  short: string;
  /** Full bucket name, shown as a tooltip. */
  title: string;
  rule: string;
  color: string;
  text: string;
}

const SEGMENTS: Segment[] = [
  { key: "cold_pq", label: "Cold PQ", short: "Cold", title: "Cold PQ vault (70%)", rule: "70%", color: "bg-[#F59E0B]", text: "text-[#F59E0B]" },
  // Wire field `tax_reserve`: the time-locked reserve bucket (`Bucket::TaxReserve` on-chain).
  { key: "tax_reserve", label: "Reserve", short: "Reserve", title: "Time-Locked Reserve (20%)", rule: "20%", color: "bg-slate-400", text: "text-slate-300" },
  { key: "agent_hot", label: "Agent Hot", short: "Agent", title: "Agent Hot wallet (10%)", rule: "10%", color: "bg-[#10B981]", text: "text-[#10B981]" },
];

interface WaterfallBarProps {
  buckets: BucketSnapshot | null;
  locked?: boolean;
  compact?: boolean;
}

/**
 * Stacked CAP-84 waterfall bar. Widths reflect the live on-chain bucket balances; the
 * 70/20/10 labels are the vault's DefaultSplit rule. When a deposit or settlement lands,
 * changed buckets flash with their exact stroop delta.
 */
export function WaterfallBar({ buckets, locked = false, compact = false }: WaterfallBarProps) {
  const prev = useRef<BucketSnapshot | null>(null);
  const [delta, setDelta] = useState<Partial<Record<Segment["key"], bigint>>>({});

  useEffect(() => {
    if (!buckets) return;
    const before = prev.current;
    prev.current = buckets;
    if (!before) return;
    const next: Partial<Record<Segment["key"], bigint>> = {};
    for (const s of SEGMENTS) {
      const d = BigInt(buckets[s.key]) - BigInt(before[s.key]);
      if (d !== 0n) next[s.key] = d;
    }
    if (Object.keys(next).length === 0) return;
    setDelta(next);
    const t = setTimeout(() => setDelta({}), 6000);
    return () => clearTimeout(t);
  }, [buckets]);

  if (!buckets) {
    return (
      <div className="rounded-lg border border-slate-800 bg-[#090C12] p-3 text-xs text-slate-400">
        Bucket balances unavailable.
      </div>
    );
  }

  const total = SEGMENTS.reduce((acc, s) => acc + Number(buckets[s.key]), 0);

  return (
    <div className="space-y-2">
      <div
        className={`flex h-2.5 w-full overflow-hidden rounded-full bg-slate-800 ${
          locked ? "opacity-60 grayscale" : ""
        }`}
        role="img"
        aria-label={`Cold ${formatXlm(buckets.cold_pq)} XLM, Time-Locked Reserve ${formatXlm(
          buckets.tax_reserve
        )} XLM, Hot ${formatXlm(buckets.agent_hot)} XLM`}
      >
        {total > 0 &&
          SEGMENTS.map((s) => (
            <div
              key={s.key}
              className={`${s.color} h-full transition-[width] duration-700 ease-out ${
                delta[s.key] !== undefined ? "waterfall-flash" : ""
              }`}
              style={{ width: `${(Number(buckets[s.key]) / total) * 100}%` }}
            />
          ))}
      </div>
      <div className={`grid grid-cols-3 gap-2 ${compact ? "text-[11px]" : "text-xs"}`}>
        {SEGMENTS.map((s) => {
          const d = delta[s.key];
          return (
            <div key={s.key} className="min-w-0">
              <div className="flex items-center gap-1 whitespace-nowrap text-slate-400" title={s.title}>
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${s.color}`} />
                <span>{compact ? s.short : s.label}</span>
                <span className="text-slate-400">{s.rule}</span>
              </div>
              <div className={`mono-tabular whitespace-nowrap font-medium ${s.text}`}>
                {formatXlm(buckets[s.key])} <span className="text-slate-400">XLM</span>
              </div>
              {!compact && (
                <div className="mono-tabular truncate text-[10px] text-slate-400">
                  {formatInt(buckets[s.key])} stroops
                </div>
              )}
              {d !== undefined && (
                <div
                  className={`mono-tabular text-[10px] font-semibold ${
                    d > 0n ? "text-[#10B981]" : "text-[#EF4444]"
                  }`}
                >
                  {d > 0n ? "+" : ""}
                  {formatInt(d)} stroops
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
